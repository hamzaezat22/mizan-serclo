'use strict';
/*
 * ملخص اليومية عبر بوابة الويب — قراءة عند الطلب من الكمبيوتر بنفس صلاحية Reports_DaySummary.
 * مفيش حساب في الويب، ومفيش أرقام لما الكمبيوتر ما يردّش أو يرفض.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/day-summary.test.js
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
    { Id: 6, Username: 'samir', FullName: 'سمير ملخص اليوم', Role: 'accountant', IsActive: true, PasswordHash: pbkdf2('sirr-888'), ServerPermissions: 'Reports_DaySummary' },
    { Id: 9, Username: 'mona', FullName: 'منى الكاشير', Role: 'cashier', IsActive: true, PasswordHash: pbkdf2('sirr-456'), ServerPermissions: '' }
];

function seed() {
    __store.clear();
    __store.set(`keyidx:${A_KEY}`, 'owner-a');
__store.set(`terms_accepted:${A_KEY}`, '1'); // الشروط مقبولة قبل الاختبار
    __store.set(`agency:${A_KEY}`, {
        agency_name: 'وكالة أ', users: USERS_A,
        metrics: { drawer_cash: 12500, today_sales: 4300, net_profit: 918273 },
        settings: {}, recentSales: [{ InvoiceNo: 'S-1', Date: '2026-12-16', Customer: 'تاجر', Item: 'طماطم', Value: 918274 }],
        expenses: [], collections: []
    });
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
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, json: j, text: s, headers: res.headers }); });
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
    const cookie = (r.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    return { sess: r.json && r.json.token, ops: r.json && r.json.ops_token, raw: r.json, status: r.status, cookie };
}

const DAY = { source: 'desktop', authoritative: true, logicalDate: '2026-12-16', sales: 4300, drawerCash: 12500, openShifts: 1, openCars: 2, marketCrates: 45 };

(async () => {
    seed();
    server = http.createServer((req, res) => handler(req, res));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
    try {
        const admin = await login('boss', 'sirr-000');
        const samir = await login('samir', 'sirr-888');
        const mona = await login('mona', 'sirr-456');
        check('دخول المدير', !!admin.sess && !!admin.ops, admin.raw);

        const opId1 = 'DAY-ADMIN-1';
        const p1 = call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'DAY_SUMMARY', data: {}, client_id: opId1, token: admin.sess }, { 'X-Ops-Token': admin.ops });
        setTimeout(() => desktopAck(A_KEY, opId1, 'done', DAY), 250);
        let r = await p1;
        check('المدير: ملخص من الكمبيوتر معلَّم authoritative', r.json && r.json.success === true && r.json.authoritative === true, r.json);
        check('المدير: الأمر هو reports.daySummary.get', r.json && r.json.op_type === 'reports.daySummary.get', r.json && r.json.op_type);
        check('المدير: الأرقام زي ما الكمبيوتر بعتها', r.json && r.json.data && r.json.data.sales === 4300 && r.json.data.marketCrates === 45, r.json && r.json.data);

        const opId2 = 'DAY-SAMIR-1';
        const p2 = call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'DAY_SUMMARY', data: {}, client_id: opId2, token: samir.sess }, { 'X-Ops-Token': samir.ops });
        setTimeout(() => desktopAck(A_KEY, opId2, 'done', DAY), 250);
        r = await p2;
        check('صاحب Reports_DaySummary: مسموح', r.json && r.json.success === true && r.json.authoritative === true, r.json);

        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'DAY_SUMMARY', data: {}, client_id: 'DAY-MONA-1', token: mona.sess }, { 'X-Ops-Token': mona.ops });
        check('كاشير بلا Reports_DaySummary: مرفوض 403', r.status === 403, { status: r.status, json: r.json });

        r = await call('POST', '/api/web/ops', { agency_key: B_KEY, action_type: 'DAY_SUMMARY', data: {}, client_id: 'DAY-X-1', token: admin.sess }, { 'X-Ops-Token': admin.ops });
        check('توكن وكالة أ ما يقراش ملخص وكالة ب', r.status === 401 || r.status === 403, { status: r.status, json: r.json });

        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'DAY_SUMMARY', data: {}, client_id: 'DAY-OFF-1', token: admin.sess }, { 'X-Ops-Token': admin.ops });
        check('الكمبيوتر غير متاح: success=false و code=desktop_unavailable', r.json && r.json.success === false && r.json.code === 'desktop_unavailable', r.json);
        check('الكمبيوتر غير متاح: مفيش أي أرقام', r.json && r.json.data === undefined, r.json);

        // 6) الوصول للكارته: صاحب «ملخص اليوم» فقط لازم يشوف الكارت وما يشوفش أي رقم ربح
        const pageSamir = await call('GET', '/app?key=' + encodeURIComponent(A_KEY), undefined, { Cookie: samir.cookie });
        check('صفحة صاحب «ملخص اليوم» فيها كارت الملخص', pageSamir.text.includes('dayPanel') && pageSamir.text.includes('ملخص اليومية'), pageSamir.status);
        check('صفحة صاحب «ملخص اليوم» فيها شاشة tab-day', pageSamir.text.includes('id="tab-day"'));
        check('ما فيهاش رقم صافي الربح في HTML', !pageSamir.text.includes('918273'));
        check('ما فيهاش قيمة فاتورة في HTML', !pageSamir.text.includes('918274'));
        check('تبويب الأرباح مش موجود خالص في HTML لصاحب «ملخص اليوم»', !pageSamir.text.includes('id="tab-profit"'));
        check('كشف الفترة (مسار مباشر) مرفوض لصاحب «ملخص اليوم» فقط', (await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_PERIOD', data: { from: '2026-12-01', to: '2026-12-31' }, client_id: 'DAY-PER-1', token: samir.sess }, { 'X-Ops-Token': samir.ops })).status === 403);
        check('كشف الحساب (مسار مباشر) مرفوض لصاحب «ملخص اليوم» فقط', (await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_STATEMENT_UNIFIED', data: { name: 'أحمد' }, client_id: 'DAY-STM-1', token: samir.sess }, { 'X-Ops-Token': samir.ops })).status === 403);
        const pageAdmin = await call('GET', '/app?key=' + encodeURIComponent(A_KEY), undefined, { Cookie: admin.cookie });
        check('صفحة المدير فيها الأرباح والملخص مع بعض', pageAdmin.text.includes('id="tab-profit"') && pageAdmin.text.includes('dayPanel'));

        const opId7 = 'DAY-REJ-1';
        const p7 = call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'DAY_SUMMARY', data: {}, client_id: opId7, token: admin.sess }, { 'X-Ops-Token': admin.ops });
        setTimeout(() => desktopAck(A_KEY, opId7, 'rejected', null, '⛔ إرسال ملخص اليومية متاح لمن يملك صلاحية «ملخص اليوم» فقط.'), 250);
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
