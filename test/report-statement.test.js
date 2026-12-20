'use strict';
/*
 * كشف الحساب عبر بوابة الويب — قراءة عند الطلب من الكمبيوتر (تطوير معزول، مفيش نشر).
 * اللي بيتقاس: نفس قناة الأوامر، نفس بوابة الصلاحية اللي على الكمبيوتر (MasterData)،
 * نفس ربط الوكالة، ومفيش أي أرقام لما الكمبيوتر ما يردّش أو يرفض.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/report-statement.test.js
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.OPS_INFLIGHT_MS = process.env.OPS_INFLIGHT_MS || '1000';
process.env.REPORT_WAIT_MS = process.env.REPORT_WAIT_MS || '900';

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
    { Id: 1, Username: 'boss', FullName: 'المدير العام', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-000'), ServerPermissions: '' },
    { Id: 5, Username: 'nour', FullName: 'نور البيانات الأساسية', Role: 'accountant', IsActive: true, PasswordHash: pbkdf2('sirr-777'), ServerPermissions: 'MasterData' },
    { Id: 9, Username: 'mona', FullName: 'منى الكاشير', Role: 'cashier', IsActive: true, PasswordHash: pbkdf2('sirr-456'), ServerPermissions: '' }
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

function desktopAck(key, opId, status, data, message) {
    let m = __store.get(`opsq:res:${key}`);
    if (!(m instanceof Map)) { m = new Map(); __store.set(`opsq:res:${key}`, m); }
    m.set(opId, JSON.stringify({ opId, status, message: message || '', data: data === undefined ? null : data, at: new Date().toISOString() }));
}

async function login(username, password) {
    const r = await call('POST', '/api/web/user-login', { agency_key: A_KEY, username, password });
    return { sess: r.json && r.json.token, ops: r.json && r.json.ops_token, raw: r.json, status: r.status };
}

const UNIFIED = { rows: [{ Party: 'أحمد', Debit: 500, Credit: 0, Balance: 500 }], totalDebit: 500, totalCredit: 0, balance: 500 };
const CUSTOMER = { customer: { Name: 'أحمد', Phone: '0100' }, sales: [{ InvoiceNo: 'S-1', Value: 500 }], collections: [] };

(async () => {
    seed();
    server = http.createServer((req, res) => handler(req, res));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
    try {
        const admin = await login('boss', 'sirr-000');
        const nour = await login('nour', 'sirr-777');
        const mona = await login('mona', 'sirr-456');
        check('دخول المدير', !!admin.sess && !!admin.ops, admin.raw);

        const opId1 = 'STMT-ADMIN-1';
        const p1 = call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_STATEMENT_UNIFIED', data: { name: '  أحمد  ', from: '2026-12-01', to: '2026-12-31' }, client_id: opId1, token: admin.sess }, { 'X-Ops-Token': admin.ops });
        setTimeout(() => desktopAck(A_KEY, opId1, 'done', Object.assign({ source: 'desktop', authoritative: true }, UNIFIED)), 250);
        let r = await p1;
        check('المدير: كشف موحد معلَّم authoritative', r.json && r.json.success === true && r.json.authoritative === true, r.json);
        check('المدير: الأمر هو master.statement.unified', r.json && r.json.op_type === 'master.statement.unified', r.json && r.json.op_type);
        check('المدير: الأرقام زي ما الكمبيوتر بعتها', r.json && r.json.data && r.json.data.balance === 500, r.json && r.json.data);
        const queued = JSON.parse((__store.get(`opsq:${A_KEY}`) || new Map()).get(opId1) || '{}');
        check('الاسم اتقص من غير مسافات والفترة اتبعتت', queued.opType === 'master.statement.unified' && queued.payload.name === 'أحمد' && queued.payload.from === '2026-12-01' && queued.payload.to === '2026-12-31', queued);

        const opId2 = 'STMT-NOUR-1';
        const p2 = call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_STATEMENT_CUSTOMER', data: { name: 'أحمد' }, client_id: opId2, token: nour.sess }, { 'X-Ops-Token': nour.ops });
        setTimeout(() => desktopAck(A_KEY, opId2, 'done', Object.assign({ source: 'desktop', authoritative: true }, CUSTOMER)), 250);
        r = await p2;
        check('صاحب MasterData: كشف عميل مسموح', r.json && r.json.success === true && r.json.op_type === 'master.statement.customer', r.json);

        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_STATEMENT_UNIFIED', data: { name: 'أحمد' }, client_id: 'STMT-MONA-1', token: mona.sess }, { 'X-Ops-Token': mona.ops });
        check('كاشير بلا MasterData: مرفوض 403', r.status === 403, { status: r.status, json: r.json });

        r = await call('POST', '/api/web/ops', { agency_key: B_KEY, action_type: 'REPORT_STATEMENT_UNIFIED', data: { name: 'أحمد' }, client_id: 'STMT-X-1', token: admin.sess }, { 'X-Ops-Token': admin.ops });
        check('توكن وكالة أ ما يقراش كشف وكالة ب', r.status === 401 || r.status === 403, { status: r.status, json: r.json });

        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_STATEMENT_UNIFIED', data: { name: '   ' }, client_id: 'STMT-BAD-1', token: admin.sess }, { 'X-Ops-Token': admin.ops });
        check('اسم فاضي: مرفوض 400', r.status === 400, { status: r.status, json: r.json });
        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_STATEMENT_UNIFIED', data: { name: 'أحمد', from: '2026-12-31', to: '2026-12-01' }, client_id: 'STMT-BAD-2', token: admin.sess }, { 'X-Ops-Token': admin.ops });
        check('بداية بعد النهاية: مرفوض 400', r.status === 400, { status: r.status, json: r.json });
        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_STATEMENT_CUSTOMER', data: { name: '' }, client_id: 'STMT-BAD-3', token: admin.sess }, { 'X-Ops-Token': admin.ops });
        check('كشف عميل بلا اسم: مرفوض 400', r.status === 400, { status: r.status, json: r.json });

        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_STATEMENT_UNIFIED', data: { name: 'أحمد' }, client_id: 'STMT-OFF-1', token: admin.sess }, { 'X-Ops-Token': admin.ops });
        check('الكمبيوتر غير متاح: success=false و code=desktop_unavailable', r.json && r.json.success === false && r.json.code === 'desktop_unavailable', r.json);
        check('الكمبيوتر غير متاح: مفيش أي أرقام', r.json && r.json.data === undefined, r.json);

        const opId7 = 'STMT-REJ-1';
        const p7 = call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_STATEMENT_CUSTOMER', data: { name: 'أحمد' }, client_id: opId7, token: admin.sess }, { 'X-Ops-Token': admin.ops });
        setTimeout(() => desktopAck(A_KEY, opId7, 'rejected', null, '⛔ يرجى تحديد العميل أولاً.'), 250);
        r = await p7;
        check('رفض الكمبيوتر: code=report_rejected', r.json && r.json.success === false && r.json.code === 'report_rejected', r.json);
        check('رفض الكمبيوتر: مفيش أرقام', r.json && r.json.data === undefined, r.json);
    } catch (e) {
        fail++; out.push('FAIL  استثناء: ' + (e && e.stack ? e.stack.split('\n')[0] : e));
    }
    server.close();
    console.log(out.join('\n'));
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})();
