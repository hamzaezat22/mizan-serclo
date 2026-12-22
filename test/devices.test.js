'use strict';
/*
 * سجل الأجهزة المقترنة على السحابة: الهاتف يعلن نفسه، والكمبيوتر يقرا قايمة وكالته.
 * الغرض: إثبات إن الهاتف اللي بيقترن من برّه الشبكة المحلية بقى بيتسجل على السحابة وبيرجع
 * في قايمة وكالته هو بس، من غير أي سر (لا سر جهاز ولا بصمة مفتاح).
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/devices.test.js
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
// أوامر الهاتف في الإنتاج بتتقبل (بوابة «الفواتير الصفرية» بتقفل الباقي)، والاختبار ده بيجرّب
// رفض الجهاز المفصول قبل الطابور، فبيفتح الكتابة.
process.env.MOBILE_WRITES_ENABLED = '1';

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const A_KEY = 'AGENCY-A-KEY';
const B_KEY = 'AGENCY-B-KEY';

let server;
let base;
let pass = 0;
let fail = 0;
const results = [];

function check(name, ok, detail) {
    if (ok) { pass++; results.push('PASS  ' + name); }
    else { fail++; results.push('FAIL  ' + name + ' — ' + JSON.stringify(detail)); }
}

const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

const USERS_A = [
    { Id: 7, Username: 'ali', FullName: 'علي المحاسب', Role: 'accountant', IsActive: true, PasswordHash: pbkdf2('sirr-123') }
];

function seed() {
    __store.clear();
    __store.set(`keyidx:${A_KEY}`, 'owner-a');
    __store.set(`keyidx:${B_KEY}`, 'owner-b');
    __store.set(`agency:${A_KEY}`, { agency_name: 'وكالة أ', users: USERS_A });
    __store.set(`agency:${B_KEY}`, { agency_name: 'وكالة ب', users: [] });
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

const announce = (key, body) => call('POST', '/api/mobile/devices/announce', body, { 'X-Agency-Key': key });
const listOf = key => call('GET', '/api/mobile/devices', undefined, { 'X-Agency-Key': key });

async function main() {
    seed();
    server = http.createServer((req, res) => handler(req, res));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;

    // 1) وكالة بلا أجهزة: قايمة فاضية بنجاح، مش خطأ — الشاشة تعرف تقول «لسه مفيش أجهزة»
    let r = await listOf(A_KEY);
    check('قايمة وكالة بلا أجهزة: نجاح وعدد صفر',
        r.status === 200 && r.json && r.json.success === true && r.json.count === 0 && Array.isArray(r.json.devices), r.json);

    // 2) الهاتف يعلن نفسه
    r = await announce(A_KEY, { device_id: 'DEV-PHONE-1', device_name: 'هاتف أحمد', platform: 'Android 13', user_name: 'أحمد' });
    check('إعلان جهاز: اتسجل', r.status === 200 && r.json && r.json.success === true && r.json.device.id === 'DEV-PHONE-1', r.json);
    check('الإعلان ما بيرجعش أي سر',
        r.json && r.json.device && !('hash' in r.json.device) && !('secret' in r.json.device), r.json && r.json.device);

    r = await listOf(A_KEY);
    const devs = (r.json && r.json.devices) || [];
    check('القايمة فيها الجهاز بعد الإعلان', r.json && r.json.count === 1 && devs[0].id === 'DEV-PHONE-1', r.json);
    check('الاسم والمنصة والمستخدم وصلوا', devs[0] && devs[0].name === 'هاتف أحمد' && devs[0].platform === 'Android 13' && devs[0].user === 'أحمد', devs[0]);
    check('آخر ظهور مكتوب', !!(devs[0] && devs[0].last_seen), devs[0]);
    check('وقت السيرفر رجع مع القايمة (لحساب «متصل الآن»)', !!(r.json && r.json.server_time), r.json);

    // 3) إعلان تاني لنفس الجهاز: صف واحد بس، والاسم القديم مش بيتمسح لما الإعلان ييجي بلا اسم
    await announce(A_KEY, { device_id: 'DEV-PHONE-1', platform: 'Android 14' });
    r = await listOf(A_KEY);
    const afterSecond = (r.json && r.json.devices) || [];
    check('إعلان متكرر: صف واحد', afterSecond.length === 1, afterSecond);
    check('إعلان متكرر: الاسم محفوظ والمنصة اتحدّثت',
        afterSecond[0] && afterSecond[0].name === 'هاتف أحمد' && afterSecond[0].platform === 'Android 14', afterSecond[0]);

    // 4) جهاز تاني + ترتيب بالأحدث ظهوراً
    await announce(A_KEY, { device_id: 'DEV-PHONE-2', device_name: 'هاتف سامي', platform: 'Android 12' });
    r = await listOf(A_KEY);
    const two = (r.json && r.json.devices) || [];
    check('جهازين في القايمة', two.length === 2, two);
    check('الأحدث ظهوراً في الأول', two[0] && two[0].id === 'DEV-PHONE-2', two.map(d => d.id));

    // 5) العزل بين الوكالات: وكالة ب ما تشوفش أجهزة وكالة أ
    r = await listOf(B_KEY);
    check('وكالة تانية: القايمة فاضية', r.json && r.json.count === 0, r.json);

    // 6) الحارس: بلا كود وكالة مرفوض، وكود غير معروف مرفوض
    r = await call('GET', '/api/mobile/devices');
    check('بلا كود وكالة: 400', r.status === 400, r.json);
    r = await call('GET', '/api/mobile/devices', undefined, { 'X-Agency-Key': 'UNKNOWN-KEY' });
    check('كود وكالة غير معروف: 401', r.status === 401, r.json);
    r = await announce(A_KEY, { device_name: 'بلا معرّف' });
    check('إعلان بلا معرّف جهاز: 400', r.status === 400, r.json);

    // 7) معرّف طويل بيتقصّر (ما يكسرش السجل)
    r = await announce(A_KEY, { device_id: 'X'.repeat(200), device_name: 'طويل' });
    check('معرّف أطول من الحد بيتقصّر لـ64', r.status === 200 && r.json.device.id.length === 64, r.json && r.json.device && r.json.device.id.length);

    // ===== الحالة: فصل / تعطيل / إعادة اقتران =====
    // توكن جهاز الكمبيوتر (النوع الثالث) هو اللي بيغيّر الحالة، مش كود الوكالة.
    const desktop = await call('POST', '/api/mobile/ops/device-login',
        { device_id: 'DESKTOP-1', device_secret: 'x'.repeat(40) }, { 'X-Agency-Key': A_KEY });
    const desktopToken = desktop.json && desktop.json.device_token;
    check('تسجيل جهاز الكمبيوتر: توكن', desktop.status === 200 && !!desktopToken, desktop.json);

    r = await call('POST', '/api/mobile/devices/state', { device_id: 'DEV-PHONE-1', state: 'revoked' }, { 'X-Agency-Key': A_KEY });
    check('تغيير الحالة بكود الوكالة وحده مرفوض', r.status === 401 && r.json && r.json.code === 'device_token_required', r.json);

    r = await call('POST', '/api/mobile/devices/state', { device_id: 'DEV-PHONE-1', state: 'revoked' },
        { 'X-Agency-Key': A_KEY, 'x-ops-device-token': desktopToken });
    check('فصل الجهاز: اتحفظ', r.status === 200 && r.json.device.state === 'revoked', r.json);

    r = await listOf(A_KEY);
    const revokedRow = ((r.json && r.json.devices) || []).find(d => d.id === 'DEV-PHONE-1');
    check('القايمة بتعرض الحالة «مفصول»', !!revokedRow && revokedRow.state === 'revoked', revokedRow);

    r = await call('POST', '/api/mobile/devices/state', { device_id: 'DEV-PHONE-1', state: 'bogus' },
        { 'X-Agency-Key': A_KEY, 'x-ops-device-token': desktopToken });
    check('حالة غير معروفة: 400', r.status === 400, r.json);

    // الجهاز المفصول ما يقدرش يبعت عمليات للوكالة
    const login = await call('POST', '/api/mobile/ops/login', { username: 'ali', password: 'sirr-123' }, { 'X-Agency-Key': A_KEY });
    const opsToken = login.json && login.json.token;
    check('دخول المستخدم: توكن أوامر', login.status === 200 && !!opsToken, login.json);

    const op = { opId: 'DEV-OP-0001', opType: 'invoice.save', userId: 7, createdBy: 'علي', payload: {} };
    r = await call('POST', '/api/mobile/ops', { ops: [op] }, { 'X-Agency-Key': A_KEY, 'X-Ops-Token': opsToken, 'X-Device-Id': 'DEV-PHONE-1' });
    check('جهاز مفصول: أوامره مرفوضة', r.status === 403 && r.json && r.json.code === 'device_revoked', r.json);

    // تعطيل المزامنة: مقترن بس مش بيزامن
    r = await call('POST', '/api/mobile/devices/state', { device_id: 'DEV-PHONE-1', state: 'disabled' },
        { 'X-Agency-Key': A_KEY, 'x-ops-device-token': desktopToken });
    check('تعطيل المزامنة: اتحفظ', r.status === 200 && r.json.device.state === 'disabled', r.json);

    r = await call('POST', '/api/mobile/ops', { ops: [op] }, { 'X-Agency-Key': A_KEY, 'X-Ops-Token': opsToken, 'X-Device-Id': 'DEV-PHONE-1' });
    check('جهاز معطّل: أوامره مرفوضة', r.status === 403 && r.json && r.json.code === 'device_sync_disabled', r.json);

    // إعادة الاقتران: الأوامر ترجع تشتغل
    r = await call('POST', '/api/mobile/devices/state', { device_id: 'DEV-PHONE-1', state: 'paired' },
        { 'X-Agency-Key': A_KEY, 'x-ops-device-token': desktopToken });
    check('إعادة الاقتران: اتحفظ', r.status === 200 && r.json.device.state === 'paired', r.json);

    r = await call('POST', '/api/mobile/ops', { ops: [op] }, { 'X-Agency-Key': A_KEY, 'X-Ops-Token': opsToken, 'X-Device-Id': 'DEV-PHONE-1' });
    check('جهاز مقترن: الأوامر مقبولة', r.status === 200 && r.json && r.json.accepted.length === 1, r.json);

    // جهاز مش مسجّل عندنا: ما بيتقفلش (توافق مع APK قديم / جهاز لسه ما أعلنش)
    r = await call('POST', '/api/mobile/ops', { ops: [Object.assign({}, op, { opId: 'DEV-OP-0002' })] },
        { 'X-Agency-Key': A_KEY, 'X-Ops-Token': opsToken, 'X-Device-Id': 'UNKNOWN-DEVICE' });
    check('جهاز غير مسجّل: ما بيتقفلش', r.status === 200 && r.json && r.json.accepted.length === 1, r.json);

    // توكن جهاز وكالة تانية ما يغيّرش حالة أجهزة وكالة أ
    const otherDesktop = await call('POST', '/api/mobile/ops/device-login',
        { device_id: 'DESKTOP-B', device_secret: 'y'.repeat(40) }, { 'X-Agency-Key': B_KEY });
    const otherToken = otherDesktop.json && otherDesktop.json.device_token;
    r = await call('POST', '/api/mobile/devices/state', { device_id: 'DEV-PHONE-1', state: 'revoked' },
        { 'X-Agency-Key': A_KEY, 'x-ops-device-token': otherToken });
    check('توكن وكالة تانية: مرفوض', r.status === 401, r.json);

    console.log(results.join('\n'));
    console.log(`\n${pass} passed, ${fail} failed`);
    server.close();
    process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); try { server.close(); } catch { /* ignore */ } process.exit(1); });
