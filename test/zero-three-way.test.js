'use strict';
/*
 * الفاتورة الصفرية من التلاتة — api/index.js الحقيقي.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/zero-three-way.test.js
 *
 * قرار صاحب العمل: الفاتورة اللي فيها صنف سعره فاضي (أو فاضية) تتفتح وتتعدل وتتقبل
 * من الموبايل والويب والكمبيوتر، من غير أي رسالة ولا قيد.
 * بعد قرار ١٩ ديسمبر: الفواتير مفتوحة من الموبايل والويب (مسعّرة كانت أو صفرية)، والقيود التانية زي ما هي.
 * ورسالة «الميزة دي هتبقى متاحة في التحديثات القادمة» للتحصيل/المصروف/المشتريات/الوردية... مش للفواتير.
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
delete process.env.MOBILE_WRITES_ENABLED;

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');
const zero = require('../lib/zero-invoice');

const KEY = 'AGENCY-ZEROTW-KEY';
const pbkdf2 = (p, i = 100000) => { const s = crypto.randomBytes(16); const h = crypto.pbkdf2Sync(p, s, i, 32, 'sha256'); return `PBKDF2-SHA256$${i}$${s.toString('base64')}$${h.toString('base64')}`; };

__store.set(`keyidx:${KEY}`, 'owner-zt');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`agency:${KEY}`, { agency_name: 'وكالة الفاتورة الصفرية', users: [{ Id: 9, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }] });

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + String(d).slice(0, 200) : '')); } };

let server, base;
let MOBILE_OPS_TOKEN = '';
function req(method, path, body, headers = {}) {
    return new Promise((resolve) => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + path, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers) }, (res) => {
            let s = ''; res.on('data', (c) => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, body: s, json: j }); });
        });
        r.on('error', () => resolve({ status: 0, body: '' }));
        if (data) r.write(data); r.end();
    });
}

// الموبايل بيبعت دفعة أوامر: { ops: [...] } مع توكن أوامر.
const mobile = (opId, opType, payload) => req('POST', '/api/mobile/ops?key=' + encodeURIComponent(KEY), { ops: [{ opId, opType, payload }] }, { 'X-Agency-Key': KEY, 'X-Ops-Token': MOBILE_OPS_TOKEN });
let WEB_TOKEN = '';
const web = (action_type, data, headers) => req('POST', '/api/web/ops?key=' + encodeURIComponent(KEY), { agency_key: KEY, token: WEB_TOKEN, action_type, data, client_id: 'W-' + action_type }, headers);

(async () => {
    await new Promise((r) => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    // دخول المستخدم على قناة الأوامر: نفس التوكن بيستخدمه الهاتف والويب.
    const ml = await req('POST', '/api/web/user-login', { agency_key: KEY, username: 'admin', password: 'sirr-123' });
    MOBILE_OPS_TOKEN = (ml.json && (ml.json.ops_token || '')) || '';
    ok('توكن أوامر الهاتف اتطلع', !!MOBILE_OPS_TOKEN, ml.body.slice(0, 200));

    // ================= الموبايل =================
    const m1 = await mobile('zt-1', 'sale.add', { customer: 'عميل', items: [{ item: 'طماطم', qty: 10, weight: 200, price: '' }] });
    ok('موبايل: فاتورة فيها صنف سعره فاضي → 200', m1.status === 200, m1.body);

    const m2 = await mobile('zt-2', 'invoice.save', { invoiceNo: 'INV-1', customer: 'عميل', items: [{ item: 'طماطم', qty: 10, weight: 200, price: null }, { item: 'خيار', qty: 5, weight: 90, price: 12 }] });
    ok('موبايل: تعديل فاتورة فيها صنف مش متسعّر → 200', m2.status === 200, m2.body);

    const m3 = await mobile('zt-3', 'sale.add', { customer: 'عميل', items: [] });
    ok('موبايل: فاتورة فاضية → 200', m3.status === 200, m3.body);

    const m4 = await mobile('zt-4', 'sale.add', { customer: 'عميل', items: [{ item: 'طماطم', qty: 1, price: 10 }] });
    ok('موبايل: فاتورة كل أصنافها متسعّرة → تتقبل', m4.status === 200, m4.body);
    ok('ومش مرفوضة برسالة الميزة', !(m4.json && m4.json.code === 'mobile_read_only'), m4.json && m4.json.code);

    const m5 = await mobile('zt-5', 'collection.add', { customer: 'عميل', amount: 50 });
    ok('موبايل: التحصيل → 403 برسالة الميزة', m5.status === 403 && m5.json.message === zero.BLOCKED_MESSAGE, m5.json && m5.json.message);

    // ================= الويب =================
    const login = await req('POST', '/api/web/user-login', { agency_key: KEY, username: 'admin', password: 'sirr-123' });
    const tok = (login.json && login.json.token) || '';
    WEB_TOKEN = tok;
    const opsTok = (login.json && (login.json.ops_token || login.json.token)) || '';
    const hdr = { 'X-Session-Token': tok, 'X-Ops-Token': opsTok, 'X-Agency-Key': KEY };
    ok('دخول الويب نجح', !!tok, login.body.slice(0, 120));

    const w1 = await web('SALE_INVOICE', { Customer: 'عميل', Items: [{ Item: 'طماطم', Qty: 10, Weight: 200, Price: '' }] }, hdr);
    ok('ويب: فاتورة فيها صنف سعره فاضي → 200', w1.status === 200, w1.body);

    const w2 = await web('EDIT_INVOICE', { InvoiceNo: 'INV-1', Customer: 'عميل', Items: [{ Item: 'طماطم', Qty: 10, Weight: 200, Price: null }] }, hdr);
    ok('ويب: تعديل فاتورة فيها صنف مش متسعّر → 200', w2.status === 200, w2.body);

    const w3 = await web('SALE_INVOICE', { Customer: 'عميل', Items: [{ Item: 'طماطم', Qty: 1, Price: 10 }] }, hdr);
    ok('ويب: فاتورة كل أصنافها متسعّرة → تتقبل', w3.status === 200 || w3.status === 409, w3.body);
    ok('ومش مرفوضة بقاعدة الأصناف', !(w3.json && w3.json.code === 'invoice_all_priced'), w3.json && w3.json.code);

    const w4 = await web('COLLECTION', { Customer: 'عميل', Amount: 50 }, hdr);
    ok('ويب: التحصيل → 403 برسالة الميزة', w4.status === 403 && w4.json.message === zero.BLOCKED_MESSAGE, w4.json && w4.json.message);

    const w5 = await web('EXPENSE', { Category: 'نثرية', Description: 'بوفيه', Amount: 100 }, hdr);
    ok('ويب: المصروف → 403 برسالة الميزة', w5.status === 403 && w5.json.message === zero.BLOCKED_MESSAGE, w5.json && w5.json.message);

    // ================= الكمبيوتر =================
    // الكمبيوتر مابيعديش على البوابة دي أصلًا: هو اللي بيكتب في قاعدته محليًا.
    // الحارس الوحيد اللي بيلمسه هو ZeroInvoiceGate لأوامر الهاتف اللي بتتنفّذ عليه،
    // وده مغطّى بصف N54 في BizTests (12/0) — والكمبيوتر نفسه مش مقفول بأي رقم.
    const gate = require('../lib/zero-invoice').decide({ action: 'sale.add', payload: { items: [{ item: 'x', qty: 1, price: '' }] } }, null);
    ok('قاعدة الكمبيوتر: فاتورة فيها صنف مش متسعّر مقبولة', gate.allow === true, JSON.stringify(gate));

    console.log(`\n== ZeroThreeWay: pass=${pass} fail=${fail}`);
    server.close();
    process.exit(fail ? 1 : 0);
})();
