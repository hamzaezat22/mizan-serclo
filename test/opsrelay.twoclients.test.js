'use strict';
/*
 * جهازان على نفس الأمر: اختبار قناة الأوامر على السيرفر الحقيقي بعميلَي سحب (كمبيوترين) وهاتف واحد.
 * الغرض: إثبات أن الأمر الواحد ما بيتنفّذش مرتين لما جهازين يتسابقوا عليه:
 *   - السحابة بتسلّم الأمر لجهاز واحد بس داخل مهلة التسليم (in-flight lease).
 *   - «pending» مش نتيجة نهائية: علامة للهاتف، والأمر يفضل في الطابور ليتسلّم تاني بعد المهلة.
 *   - أول نتيجة نهائية (done/rejected) هي اللي تثبت، وأي نتيجة تانية لنفس الأمر ما بتضيفش نتيجة ثانية.
 *
 * التشغيل: NODE_PATH=test/stubs OPS_INFLIGHT_MS=200 SESSION_SECRET=... node test/opsrelay.twoclients.test.js
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.OPS_INFLIGHT_MS = process.env.OPS_INFLIGHT_MS || '200';

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const A_KEY = 'AGENCY-A-KEY';

const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

const USERS_A = [
    { Id: 7, Username: 'ali', FullName: 'علي المحاسب', Role: 'accountant', IsActive: true, PasswordHash: pbkdf2('sirr-123') }
];

let server;
let base;
let pass = 0;
let fail = 0;
const results = [];

function check(name, ok, detail) {
    if (ok) { pass++; results.push('PASS  ' + name); }
    else { fail++; results.push('FAIL  ' + name + ' — ' + JSON.stringify(detail)); }
}

function seed() {
    __store.clear();
    __store.set(`keyidx:${A_KEY}`, 'owner-a');
__store.set(`terms_accepted:${A_KEY}`, '1'); // الشروط مقبولة قبل الاختبار
    __store.set(`agency:${A_KEY}`, { agency_name: 'وكالة أ', users: USERS_A });
}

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

const sleep = ms => new Promise(r => setTimeout(r, ms));
const pull = async () => (await call('GET', '/api/mobile/ops/pull?limit=10', undefined, { 'x-api-key': A_KEY })).json;

async function main() {
    seed();
    server = http.createServer((req, res) => handler(req, res));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;

    const login = await call('POST', '/api/mobile/ops/login', { username: 'ali', password: 'sirr-123' }, { 'X-Agency-Key': A_KEY });
    const token = login.json && login.json.token;
    check('login: توكن للهاتف', login.status === 200 && !!token, login.json);

    const op = { opId: 'P3-RACE-0001', opType: 'check.collect', userId: 7, createdBy: 'علي', payload: { checkId: 5, bankAccountId: 2 } };

    let r = await call('POST', '/api/mobile/ops', { ops: [op] }, { 'X-Agency-Key': A_KEY, 'X-Ops-Token': token });
    check('push: الأمر اتقبل مرة واحدة', r.json && r.json.accepted.length === 1, r.json);

    // الجهاز الأول يسحب ويبدأ ينفّذ
    let a = await pull();
    check('جهاز 1: استلم الأمر', ((a && a.ops) || []).some(o => o.opId === op.opId), a);

    // الجهاز التاني ما بياخدش نفس الأمر داخل مهلة التسليم
    let b = await pull();
    check('جهاز 2: ما استلمش نفس الأمر في نفس اللحظة', ((b && b.ops) || []).length === 0, b);

    r = await call('GET', '/api/mobile/ops/status', undefined, { 'X-Agency-Key': A_KEY });
    check('status: الأمر محسوب كقيد التنفيذ (مسلّم لجهاز)', r.json && r.json.in_progress === 1, r.json);

    // الجهاز الأول بيقول «بينفّذ» (pending): علامة للهاتف، والأمر يفضل في الطابور
    r = await call('POST', '/api/mobile/ops/ack', {
        results: [{ opId: op.opId, status: 'pending', message: 'بيتنفّذ دلوقتي' }]
    }, { 'x-api-key': A_KEY });
    // stored بيعدّ النتائج النهائية فقط؛ العلامة المؤقتة ليها عدّادها (pending) ومش بتنتهي الأمر.
    check('ack pending: اتخزنت كعلامة لا ك نتيجة نهائية', r.json && r.json.stored === 0 && r.json.pending === 1, r.json);

    r = await call('GET', '/api/mobile/ops/results?ids=' + op.opId, undefined, { 'X-Agency-Key': A_KEY });
    check('الهاتف يشوف pending لا done', r.json && r.json.results[0] && r.json.results[0].status === 'pending', r.json);

    r = await call('GET', '/api/mobile/ops/status', undefined, { 'X-Agency-Key': A_KEY });
    check('status: الأمر لسه في الطابور بعد pending', r.json && r.json.pending === 1, r.json);

    // بعد مهلة التسليم، الأمر يرجع للطابور ويتسلّم لجهاز تاني (الجهاز الأول لو وقع ما يوقفش الأمر)
    await sleep(Number(process.env.OPS_INFLIGHT_MS) + 250);
    b = await pull();
    check('جهاز 2: استلم الأمر بعد مهلة التسليم', ((b && b.ops) || []).some(o => o.opId === op.opId), b);

    // الجهاز التاني نفّذ وأكد done
    r = await call('POST', '/api/mobile/ops/ack', {
        results: [{ opId: op.opId, status: 'done', message: 'تم التحصيل', data: { checkId: 5, amount: 1500 } }]
    }, { 'x-api-key': A_KEY });
    check('ack done: النتيجة النهائية اتخزنت', r.json && r.json.stored === 1, r.json);

    r = await call('GET', '/api/mobile/ops/results?ids=' + op.opId, undefined, { 'X-Agency-Key': A_KEY });
    check('الهاتف يشوف done', r.json && r.json.results[0] && r.json.results[0].status === 'done', r.json);

    // الجهاز الأول (اللي كان بينفّذ) يبعت نتيجته متأخرة: ما تضيفش نتيجة تانية ولا ترجع الأمر للطابور
    r = await call('POST', '/api/mobile/ops/ack', {
        results: [{ opId: op.opId, status: 'done', message: 'نسخة تانية من نفس النتيجة', data: { checkId: 5, amount: 1500 } }]
    }, { 'x-api-key': A_KEY });
    check('ack متأخر: الأمر اتعرف كمنتهٍ', r.json && (r.json.stored === 0 || r.json.unknown === 0), r.json);

    r = await call('GET', '/api/mobile/ops/results?ids=' + op.opId, undefined, { 'X-Agency-Key': A_KEY });
    const list = (r.json && r.json.results) || [];
    check('نتيجة واحدة فقط للأمر (لا ازدواج)', list.length === 1 && list[0].status === 'done', list);
    check('النتيجة المحفوظة هي الأولى (تم التحصيل)', list[0] && list[0].message === 'تم التحصيل', list[0]);

    r = await call('GET', '/api/mobile/ops/status', undefined, { 'X-Agency-Key': A_KEY });
    check('status: الطابور فضي بعد النتيجة', r.json && r.json.pending === 0, r.json);

    // الهاتف يعيد دفع نفس الأمر: ياخد النتيجة المخزنة بلا قبول جديد (مفيش تنفيذ تاني)
    r = await call('POST', '/api/mobile/ops', { ops: [op] }, { 'X-Agency-Key': A_KEY, 'X-Ops-Token': token });
    check('إعادة دفع نفس OpId: مفيش قبول جديد', r.json && r.json.accepted.length === 0, r.json);
    check('إعادة دفع نفس OpId: ترجع النتيجة المخزنة done', r.json && r.json.results.length === 1 && r.json.results[0].status === 'done', r.json);

    console.log(results.join('\n'));
    console.log(`\n${pass} passed, ${fail} failed`);
    server.close();
    process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); try { server.close(); } catch {} process.exit(1); });
