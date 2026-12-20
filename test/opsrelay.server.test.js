'use strict';
/*
 * اختبار قناة أوامر الهاتف على السيرفر الحقيقي (api/index.js) بدون Vercel وبدون Redis حقيقي.
 * التشغيل: NODE_PATH=test/stubs OPS_INFLIGHT_MS=1000 SESSION_SECRET=... node test/opsrelay.server.test.js
 */
const http = require('http');
const crypto = require('crypto');
const path = require('path');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.OPS_INFLIGHT_MS = process.env.OPS_INFLIGHT_MS || '1000';

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const A_KEY = 'AGENCY-A-KEY';
const B_KEY = 'AGENCY-B-KEY';

const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

const USERS_A = [
    { Id: 7, Username: 'ali', FullName: 'علي المحاسب', Role: 'accountant', IsActive: true, PasswordHash: pbkdf2('sirr-123') },
    { Id: 9, Username: 'mona', FullName: 'منى الكاشير', Role: 'cashier', IsActive: true, PasswordHash: pbkdf2('sirr-456') }
];

function seed() {
    __store.clear();
    __store.set(`keyidx:${A_KEY}`, 'owner-a');
__store.set(`terms_accepted:${A_KEY}`, '1'); // الشروط مقبولة قبل الاختبار
    __store.set(`agency:${A_KEY}`, { agency_name: 'وكالة أ', users: USERS_A });
    __store.set(`keyidx:${B_KEY}`, 'owner-b');
    __store.set(`agency:${B_KEY}`, { agency_name: 'وكالة ب', users: [] });
}

let server;
let base;

function call(method, p, body, headers) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const req = http.request(base + p, {
            method,
            headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}, data ? { 'Content-Length': Buffer.byteLength(data) } : {})
        }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(s); } catch { /* نص */ }
                resolve({ status: res.statusCode, json, text: s });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

let pass = 0;
let fail = 0;
const results = [];
function check(name, cond, detail) {
    if (cond) { pass++; results.push(`PASS  ${name}`); }
    else { fail++; results.push(`FAIL  ${name}${detail ? '  <- ' + JSON.stringify(detail) : ''}`); }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
    seed();
    server = http.createServer((req, res) => handler(req, res));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;

    // 1) تسجيل الدخول
    let r = await call('POST', '/api/mobile/ops/login', { username: 'ali', password: 'غلط' }, { 'X-Agency-Key': A_KEY });
    check('login: كلمة مرور غلط -> 401', r.status === 401, r.json);

    r = await call('POST', '/api/mobile/ops/login', { username: 'ali', password: 'sirr-123' }, { 'X-Agency-Key': B_KEY });
    check('login: مستخدم وكالة تانية -> 401', r.status === 401, r.json);

    r = await call('POST', '/api/mobile/ops/login', { username: 'ali', password: 'sirr-123' }, { 'X-Agency-Key': A_KEY });
    const tokenA = r.json && r.json.token;
    check('login: بيانات صحيحة -> توكن', r.status === 200 && !!tokenA, r.json);
    check('login: التوكن مربوط بالمستخدم 7', r.status === 200 && r.json.user.id === 7, r.json);

    r = await call('POST', '/api/mobile/ops/login', { username: 'ali', password: 'sirr-123' }, { 'X-Agency-Key': B_KEY });
    const tokenB = r.json && r.json.token;

    // 2) الدفع بلا توكن / بتوكن وكالة تانية
    const op1 = { opId: 'P3-TEST-0001', opType: 'check.collect', userId: 999, createdBy: 'علي', payload: { checkId: 5, bankAccountId: 2 } };

    r = await call('POST', '/api/mobile/ops', { ops: [op1] }, { 'X-Agency-Key': A_KEY });
    check('push: بلا توكن -> 401 ops_token_required', r.status === 401 && r.json.code === 'ops_token_required', r.json);

    r = await call('POST', '/api/mobile/ops', { ops: [op1] }, { 'X-Agency-Key': A_KEY, 'X-Ops-Token': tokenB || 'x.y' });
    check('push: توكن وكالة تانية -> 401', r.status === 401, r.json);

    r = await call('POST', '/api/mobile/ops', { ops: [op1] }, { 'X-Agency-Key': 'NOT-A-KEY', 'X-Ops-Token': tokenA });
    check('push: كود وكالة غير معروف -> 401', r.status === 401, r.json);

    // 3) دفع سليم
    r = await call('POST', '/api/mobile/ops', { ops: [op1] }, { 'X-Agency-Key': A_KEY, 'X-Ops-Token': tokenA });
    check('push: أول مرة -> accepted=1', r.status === 200 && r.json.accepted.length === 1 && r.json.results.length === 0, r.json);

    r = await call('POST', '/api/mobile/ops', { ops: [op1] }, { 'X-Agency-Key': A_KEY, 'X-Ops-Token': tokenA });
    check('push: نفس الأمر تاني -> duplicate بلا قبول جديد', r.status === 200 && r.json.accepted.length === 0 && r.json.duplicates.length === 1, r.json);

    // 4) السحب: المستخدم من التوكن مش من الجسم
    r = await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': A_KEY });
    const pulled = (r.json && r.json.ops) || [];
    check('pull: سحب الأمر مرة واحدة', pulled.length === 1 && pulled[0].opId === 'P3-TEST-0001', r.json);
    check('pull: userId من التوكن (7) مش من جسم الطلب (999)', pulled.length === 1 && pulled[0].userId === 7, pulled[0]);

    r = await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': B_KEY });
    check('pull: وكالة ب ما تشوفش أوامر وكالة أ', ((r.json && r.json.ops) || []).length === 0, r.json);

    r = await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': A_KEY });
    check('pull: الأمر المسلّم ما يتسلّمش تاني داخل المهلة', ((r.json && r.json.ops) || []).length === 0, r.json);

    // 5) التأكيد والنتيجة
    r = await call('POST', '/api/mobile/ops/ack', {
        results: [{ opId: 'P3-TEST-0001', status: 'done', message: 'تم تحصيل الشيك', data: { checkId: 5, amount: 1500 } }]
    }, { 'x-api-key': A_KEY });
    check('ack: النتيجة اتخزنت', r.status === 200 && r.json.stored === 1, r.json);

    r = await call('GET', '/api/mobile/ops/results?ids=P3-TEST-0001', undefined, { 'X-Agency-Key': A_KEY });
    check('results: الهاتف يشوف done', r.status === 200 && r.json.results[0] && r.json.results[0].status === 'done', r.json);
    check('results: desktop_online = true بعد سحب', r.json.desktop_online === true, r.json);

    r = await call('GET', '/api/mobile/ops/status', undefined, { 'X-Agency-Key': A_KEY });
    check('status: الطابور فضي', r.json.pending === 0, r.json);

    // 6) الهاتف اللي ما شافش الرد: يعيد دفع نفس الأمر -> ياخد النتيجة المخزنة بلا تنفيذ
    r = await call('POST', '/api/mobile/ops', { ops: [op1] }, { 'X-Agency-Key': A_KEY, 'X-Ops-Token': tokenA });
    check('reconnect: إعادة الدفع ترجع النتيجة المخزنة', r.json.accepted.length === 0 && r.json.results.length === 1 && r.json.results[0].status === 'done', r.json);

    r = await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': A_KEY });
    check('reconnect: لا يوجد أمر للتنفيذ تاني', ((r.json && r.json.ops) || []).length === 0, r.json);

    // 7) الكمبيوتر وقع بعد السحب وقبل التأكيد: الأمر يرجع للطابور ويتسلّم تاني
    const op2 = { opId: 'P3-TEST-0002', opType: 'bank.deposit', userId: 7, createdBy: 'علي', payload: { bankAccountId: 1, amount: 500 } };
    r = await call('POST', '/api/mobile/ops', { ops: [op2] }, { 'X-Agency-Key': A_KEY, 'X-Ops-Token': tokenA });
    check('crash: الأمر اتحفظ', r.json.accepted.length === 1, r.json);

    r = await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': A_KEY });
    check('crash: تسليم أول', ((r.json.ops) || []).length === 1, r.json);
    await sleep(1300);
    r = await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': A_KEY });
    check('crash: بعد المهلة الأمر رجع للطابور', ((r.json.ops) || []).length === 1 && r.json.ops[0].opId === 'P3-TEST-0002', r.json);

    r = await call('POST', '/api/mobile/ops/ack', { results: [{ opId: 'P3-TEST-0002', status: 'done', message: 'تم' }] }, { 'x-api-key': A_KEY });
    check('crash: التأكيد المتأخر اتقبل', r.json.stored === 1, r.json);

    r = await call('POST', '/api/mobile/ops/ack', { results: [{ opId: 'P3-NOT-EXIST', status: 'done' }] }, { 'x-api-key': A_KEY });
    check('ack: أمر غير معروف ما بيتخزنش', r.json.stored === 0 && r.json.unknown === 1, r.json);

    // 8) الرفض: يرجع rejected ولا يُعاد
    const op3 = { opId: 'P3-TEST-0003', opType: 'check.collect', userId: 7, createdBy: 'علي', payload: { checkId: 77, bankAccountId: 2 } };
    await call('POST', '/api/mobile/ops', { ops: [op3] }, { 'X-Agency-Key': A_KEY, 'X-Ops-Token': tokenA });
    r = await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': A_KEY });
    const got3 = ((r.json.ops) || []).some(o => o.opId === 'P3-TEST-0003');
    check('reject: الأمر اتسلّم', got3, r.json);
    r = await call('POST', '/api/mobile/ops/ack', { results: [{ opId: 'P3-TEST-0003', status: 'rejected', message: 'الشيك مش تحت التحصيل' }] }, { 'x-api-key': A_KEY });
    check('reject: الرفض اتخزن', r.json.stored === 1, r.json);
    await sleep(1300);
    r = await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': A_KEY });
    check('reject: ما اتعادش تاني', ((r.json.ops) || []).length === 0, r.json);
    r = await call('GET', '/api/mobile/ops/results?ids=P3-TEST-0003', undefined, { 'X-Agency-Key': A_KEY });
    check('reject: الهاتف يشوف rejected', r.json.results[0] && r.json.results[0].status === 'rejected', r.json);

    // 9) عدة أوامر في دفعة واحدة
    const batch = [1, 2, 3].map(i => ({ opId: 'P3-BATCH-' + i, opType: 'bank.deposit', userId: 7, payload: { amount: i } }));
    r = await call('POST', '/api/mobile/ops', { ops: batch }, { 'X-Agency-Key': A_KEY, 'X-Ops-Token': tokenA });
    check('batch: 3 أوامر اتقبلوا', r.json.accepted.length === 3, r.json);
    r = await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': A_KEY });
    check('batch: التسليم بالترتيب', ((r.json.ops) || []).map(o => o.opId).join(',') === 'P3-BATCH-1,P3-BATCH-2,P3-BATCH-3', r.json);

    // 10) توكن الأوامر ما ينفعش يكون جلسة ويب
    const secret = process.env.SESSION_SECRET;
    const body = Buffer.from(JSON.stringify({ t: 'ops', k: A_KEY, u: 7, p: true, exp: Date.now() + 3600000 })).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    r = await call('GET', '/api/web/activity?key=' + encodeURIComponent(A_KEY), undefined, { 'x-session-token': body + '.' + sig });
    check('token: توكن أوامر ما يفتحش جلسة ويب', r.status === 403, r.status);

    // 11) توكن الجهاز: النوع الثالث، للسحب والتأكيد من الكمبيوتر
    const DEV_SECRET = 'device-secret-0123456789-abcdefghij';
    r = await call('POST', '/api/mobile/ops/device-login', { device_id: 'PC-1', device_secret: DEV_SECRET }, { 'X-Agency-Key': A_KEY });
    const devToken = (r.json && r.json.device_token) || '';
    check('device: تسجيل الجهاز بيرجّع توكن', r.status === 200 && !!devToken, r.json);
    check('device: التوكن نوعه dev ومربوط بالجهاز وبلا سر', (() => {
        try {
            const p = JSON.parse(Buffer.from(devToken.split('.')[0], 'base64url').toString('utf8'));
            return p.t === 'dev' && p.d === 'PC-1' && p.k === A_KEY && JSON.stringify(p).indexOf(DEV_SECRET) === -1;
        } catch { return false; }
    })(), devToken);

    r = await call('POST', '/api/mobile/ops/device-login', { device_id: 'PC-1', device_secret: 'wrong-secret-0123456789-abcdefghij' }, { 'X-Agency-Key': A_KEY });
    check('device: سر غلط لنفس الجهاز مرفوض', r.status === 401, r.json);

    r = await call('POST', '/api/mobile/ops/device-login', { device_id: 'PC-1', device_secret: 'short' }, { 'X-Agency-Key': A_KEY });
    check('device: سر قصير مرفوض', r.status === 400, r.json);

    r = await call('POST', '/api/mobile/ops/device-login', { device_id: 'PC-B', device_secret: DEV_SECRET }, { 'X-Agency-Key': B_KEY });
    const devTokenB = (r.json && r.json.device_token) || '';

    // الوضع الصارم: كود الوكالة وحده ما يكفيش، والتوكنات ما تتبادلش
    process.env.OPS_DEVICE_STRICT = '1';
    r = await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': A_KEY });
    check('strict: السحب بالكود وحده مرفوض', r.status === 401 && r.json.code === 'device_token_required', r.json);
    r = await call('POST', '/api/mobile/ops/ack', { results: [] }, { 'x-api-key': A_KEY });
    check('strict: التأكيد بالكود وحده مرفوض', r.status === 401 && r.json.code === 'device_token_required', r.json);
    r = await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': A_KEY, 'x-ops-device-token': tokenA });
    check('strict: توكن الهاتف ما يسحبش كجهاز', r.status === 401, r.status);
    r = await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': A_KEY, 'x-ops-device-token': devTokenB });
    check('strict: توكن جهاز وكالة تانية مرفوض', r.status === 401, r.status);
    r = await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': A_KEY, 'x-ops-device-token': devToken });
    check('strict: توكن الجهاز بيسحب', r.status === 200, r.status);
    r = await call('POST', '/api/mobile/ops', { ops: [op1] }, { 'X-Agency-Key': A_KEY, 'X-Ops-Token': devToken });
    check('strict: توكن الجهاز ما يدفعش أوامر', r.status === 401 && r.json.code === 'ops_token_required', r.json);

    const opDev = { opId: 'P3-DEV-0001', opType: 'bank.deposit', userId: 7, payload: { amount: 1 } };
    await call('POST', '/api/mobile/ops', { ops: [opDev] }, { 'X-Agency-Key': A_KEY, 'X-Ops-Token': tokenA });
    r = await call('POST', '/api/mobile/ops/ack', { results: [{ opId: 'P3-DEV-0001', status: 'done', message: 'تم' }] }, { 'x-api-key': A_KEY, 'x-ops-device-token': devToken });
    check('strict: التأكيد بتوكن الجهاز مقبول', r.status === 200 && r.json.stored === 1, r.json);

    delete process.env.OPS_DEVICE_STRICT;
    r = await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': A_KEY });
    check('compat: بعد إطفاء الوضع الصارم الكود وحده يرجع مقبول', r.status === 200, r.status);

    console.log(results.join('\n'));
    console.log(`\n${pass} passed, ${fail} failed`);
    server.close();
    process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); try { server.close(); } catch {} process.exit(1); });
