'use strict';
/*
 * التحقق من ربط الجلسة/توكن الأوامر بالوكالة (تطوير معزول، بدون أي حركة إنتاج).
 * الهدف: نتأكد إن مسار قراءة زي تقرير الفترة يقدر يعتمد على الربط الموجود بدل قاعدة جديدة.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/session-agency.test.js
 */
const http = require('http');
const crypto = require('crypto');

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
    { Id: 7, Username: 'ali', FullName: 'علي المحاسب', Role: 'accountant', IsActive: true, PasswordHash: pbkdf2('sirr-123'), ServerPermissions: 'AdvancedProfits' },
    { Id: 9, Username: 'mona', FullName: 'منى الكاشير', Role: 'cashier', IsActive: true, PasswordHash: pbkdf2('sirr-456'), ServerPermissions: '' },
    { Id: 1, Username: 'boss', FullName: 'المدير العام', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-000'), ServerPermissions: '' }
];

function seed() {
    __store.clear();
    __store.set(`keyidx:${A_KEY}`, 'owner-a');
__store.set(`terms_accepted:${A_KEY}`, '1'); // الشروط مقبولة قبل الاختبار
    __store.set(`agency:${A_KEY}`, { agency_name: 'وكالة أ', users: USERS_A });
    __store.set(`keyidx:${B_KEY}`, 'owner-b');
    __store.set(`agency:${B_KEY}`, { agency_name: 'وكالة ب', users: [] });
}

let server, base;
function call(method, p, body, headers) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const req = http.request(base + p, {
            method,
            headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}, data ? { 'Content-Length': Buffer.byteLength(data) } : {})
        }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, json: j, text: s }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

let pass = 0, fail = 0; const out = [];
function check(name, cond, detail) {
    if (cond) { pass++; out.push('PASS  ' + name); }
    else { fail++; out.push('FAIL  ' + name + (detail !== undefined ? '  <- ' + JSON.stringify(detail) : '')); }
}

(async () => {
    seed();
    server = http.createServer((req, res) => handler(req, res));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
    try {
        // 1) تسجيل دخول وكالة أ
        let r = await call('POST', '/api/web/user-login', { agency_key: A_KEY, username: 'ali', password: 'sirr-123' });
        const sess = r.json && r.json.token, ops = r.json && r.json.ops_token;
        check('login: رجع جلسة وتوكن أوامر', r.status === 200 && !!sess && !!ops, r.json);
        const parts = String(ops || '').split('.');
        const payload = JSON.parse(Buffer.from(parts[0] || '', 'base64url').toString('utf8'));
        check('توكن الأوامر مربوط بالوكالة والمستخدم', payload.t === 'ops' && payload.k === A_KEY && payload.u === 7, payload);

        // 2) توكن وكالة أ مع مفتاح وكالة ب: مرفوض
        r = await call('POST', '/api/web/ops', { agency_key: B_KEY, action_type: 'COLLECTION', data: { Customer: 'تاجر', Amount: 10 }, client_id: 'X-1' }, { 'X-Ops-Token': ops });
        check('توكن وكالة أ ما بيفتحش وكالة ب', r.status === 401 || r.status === 403, { status: r.status, json: r.json });

        // 3) توكن الجلسة ما يشتغلش كتوكن أوامر
        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'COLLECTION', data: { Customer: 'تاجر', Amount: 10 }, client_id: 'X-2' }, { 'X-Ops-Token': sess });
        check('توكن الجلسة مرفوض كتوكن أوامر', r.status === 401, { status: r.status, json: r.json });

        // 4) نفس الوكالة: مقبول (ضابط إيجابي) — بحساب مدير لأن نوع العملية ده بيطلب مدير
        let rb = await call('POST', '/api/web/user-login', { agency_key: A_KEY, username: 'boss', password: 'sirr-000' });
        const sessB = rb.json && rb.json.token, opsB = rb.json && rb.json.ops_token;
        check('login مدير: رجع جلسة وتوكن', rb.status === 200 && !!sessB && !!opsB, rb.json);
        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'COLLECTION', data: { Customer: 'تاجر', Amount: 10 }, client_id: 'X-3', token: sessB }, { 'X-Ops-Token': opsB });
        check('نفس الوكالة: الأمر اتقبل', r.status === 200 && r.json && r.json.accepted && r.json.accepted.length === 1, r.json);
        // محاسب عنده AdvancedProfits برضه ما يقدرش ينفّذ عملية مالية من غير صلاحيتها — الحد شغال
        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'COLLECTION', data: { Customer: 'تاجر', Amount: 10 }, client_id: 'X-5', token: sess }, { 'X-Ops-Token': ops });
        check('محاسب بلا صلاحية التحصيل مرفوض', r.status >= 400, { status: r.status, json: r.json });

        // 5) هل قناة الأوامر بتقبل أمر استعلام (RegisterQuery) زي تقرير الفترة؟
        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'NOT_A_REAL_ACTION', data: { from: '2026-12-01', to: '2026-12-31' }, client_id: 'X-4', token: sessB }, { 'X-Ops-Token': opsB });
        check('قناة الأوامر بترفض نوع مش معرَّف في جسر الويب (مفيش أمر مخترع)', r.status >= 400, { status: r.status, json: r.json });
        out.push('  .. رد نوع غير معرَّف: ' + JSON.stringify(r.json));
    } catch (e) {
        fail++; out.push('FAIL  استثناء: ' + (e && e.stack ? e.stack.split('\n')[0] : e));
    }
    server.close();
    console.log(out.join('\n'));
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})();
