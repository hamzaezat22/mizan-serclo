'use strict';
/*
 * تقرير مقارنة الفترة عبر بوابة الويب — قراءة عند الطلب من الكمبيوتر (تطوير معزول، مفيش حركة إنتاج).
 * اللي بيتقاس: نفس توكن الأوامر الموجود (مش توكن أوسع ومش توكن الجلسة)، نفس صلاحية AdvancedProfits،
 * ربط الوكالة، ورفض عرض أي رقم لما الكمبيوتر ما يردّش.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/report-period.test.js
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
    { Id: 7, Username: 'ali', FullName: 'علي المحاسب', Role: 'accountant', IsActive: true, PasswordHash: pbkdf2('sirr-123'), ServerPermissions: 'AdvancedProfits' },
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

// الكمبيوتر بيرد: بنحط النتيجة في نفس مكان نتائج قناة الأوامر
function desktopAck(key, opId, status, data, message) {
    let m = __store.get(`opsq:res:${key}`);
    if (!(m instanceof Map)) { m = new Map(); __store.set(`opsq:res:${key}`, m); }
    m.set(opId, JSON.stringify({ opId, status, message: message || '', data: data === undefined ? null : data, at: new Date().toISOString() }));
}

async function login(username, password) {
    const r = await call('POST', '/api/web/user-login', { agency_key: A_KEY, username, password });
    return { sess: r.json && r.json.token, ops: r.json && r.json.ops_token, raw: r.json, status: r.status };
}

const ROWS = [{ metricName: 'إجمالي قيمة مبيعات البضاعة (جنيه)', current: 8500, previous: 9000, variance: -500, growthRate: -5.6 }];

(async () => {
    seed();
    server = http.createServer((req, res) => handler(req, res));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
    try {
        const admin = await login('boss', 'sirr-000');
        const ali = await login('ali', 'sirr-123');
        const mona = await login('mona', 'sirr-456');
        check('دخول المدير', !!admin.sess && !!admin.ops, admin.raw);

        // 1) المدير: الأمر بيتسجّل، والنتيجة بترجع من الكمبيوتر
        const opId1 = 'RPT-ADMIN-1';
        const p1 = call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_PERIOD', data: { from: '2026-12-01', to: '2026-12-31' }, client_id: opId1, token: admin.sess }, { 'X-Ops-Token': admin.ops });
        setTimeout(() => desktopAck(A_KEY, opId1, 'done', { source: 'desktop', authoritative: true, rows: ROWS }), 250);
        let r = await p1;
        check('المدير: تقرير من الكمبيوتر معلَّم authoritative', r.json && r.json.success === true && r.json.authoritative === true && r.json.source === 'desktop', r.json);
        check('المدير: الأمر هو reports.periodComparison.get', r.json && r.json.op_type === 'reports.periodComparison.get', r.json && r.json.op_type);
        check('المدير: القيم زي ما الكمبيوتر بعتها', r.json && r.json.data && r.json.data.rows && r.json.data.rows[0].current === 8500, r.json && r.json.data);
        const queued = JSON.parse((__store.get(`opsq:${A_KEY}`) || new Map()).get(opId1) || '{}');
        check('الأمر في طابور الأوامر نفسه (مفيش قناة جديدة)', queued.opType === 'reports.periodComparison.get' && queued.payload.from === '2026-12-01' && queued.payload.to === '2026-12-31', queued);

        // 2) محاسب عنده AdvancedProfits: مسموح
        const opId2 = 'RPT-ALI-1';
        const p2 = call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_PERIOD', data: { from: '2026-12-01', to: '2026-12-31' }, client_id: opId2, token: ali.sess }, { 'X-Ops-Token': ali.ops });
        setTimeout(() => desktopAck(A_KEY, opId2, 'done', { source: 'desktop', authoritative: true, rows: ROWS }), 250);
        r = await p2;
        check('محاسب عنده AdvancedProfits: مسموح', r.json && r.json.success === true && r.json.authoritative === true, r.json);

        // 3) كاشير بلا الصلاحية: مرفوض
        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_PERIOD', data: { from: '2026-12-01', to: '2026-12-31' }, client_id: 'RPT-MONA-1', token: mona.sess }, { 'X-Ops-Token': mona.ops });
        check('كاشير بلا AdvancedProfits: مرفوض 403', r.status === 403, { status: r.status, json: r.json });

        // 4) وكالة تانية: مرفوض
        r = await call('POST', '/api/web/ops', { agency_key: B_KEY, action_type: 'REPORT_PERIOD', data: { from: '2026-12-01', to: '2026-12-31' }, client_id: 'RPT-X-1', token: admin.sess }, { 'X-Ops-Token': admin.ops });
        check('توكن وكالة أ ما يقراش تقرير وكالة ب', r.status === 401 || r.status === 403, { status: r.status, json: r.json });

        // 5) تواريخ غلط: مرفوض قبل أي أمر
        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_PERIOD', data: { from: '2026-13-01', to: '2026-12-31' }, client_id: 'RPT-BAD-1', token: admin.sess }, { 'X-Ops-Token': admin.ops });
        check('تاريخ غير صالح: مرفوض', r.status === 400, { status: r.status, json: r.json });
        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_PERIOD', data: { from: '2026-12-31', to: '2026-12-01' }, client_id: 'RPT-BAD-2', token: admin.sess }, { 'X-Ops-Token': admin.ops });
        check('بداية بعد النهاية: مرفوض', r.status === 400, { status: r.status, json: r.json });

        // 6) الكمبيوتر غير متاح: مفيش أرقام، ورسالة صريحة
        r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_PERIOD', data: { from: '2026-12-01', to: '2026-12-31' }, client_id: 'RPT-OFF-1', token: admin.sess }, { 'X-Ops-Token': admin.ops });
        check('الكمبيوتر غير متاح: success=false و code=desktop_unavailable', r.json && r.json.success === false && r.json.code === 'desktop_unavailable', r.json);
        check('الكمبيوتر غير متاح: مفيش أي أرقام في الرد', r.json && r.json.data === undefined, r.json);
        check('الكمبيوتر غير متاح: الرسالة بتقول إن أرقام الويب جزئية', String(r.json && r.json.message).includes('جزئي'), r.json && r.json.message);

        // 7) الكمبيوتر رفض: مفيش أرقام برضه
        const opId7 = 'RPT-REJ-1';
        const p7 = call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'REPORT_PERIOD', data: { from: '2026-12-01', to: '2026-12-31' }, client_id: opId7, token: admin.sess }, { 'X-Ops-Token': admin.ops });
        setTimeout(() => desktopAck(A_KEY, opId7, 'rejected', null, '⛔ ليس لديك صلاحية: الأرباح والإقفال المالي'), 250);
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
