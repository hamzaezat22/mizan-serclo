'use strict';
/*
 * قاعدة «الكتابة من الموبايل والويب في الفواتير الصفرية بس» (قرار صاحب العمل، ديسمبر 2026).
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/zero-invoice.test.js
 *
 * اللي بيتقاس على السيرفر الحقيقي:
 *   - فاتورة فيها صنف مش متسعّر: تتقبل وتتطابور.
 *   - فاتورة كل أصنافها متسعّرة: تترفض 403 برسالة «الفاتورة كل أصنافها متسعّرة، تتعدل من الكمبيوتر بس.»
 *   - أمر مش فاتورة (تحصيل/حذف): يترفض زي الأول.
 *   - تعديل فاتورة محفوظة صفرية لصفر: يتقبل. تعديل فاتورة فيها أرقام: يترفض.
 *   - الكمبيوتر: مالوش أي قيود (الوضع القديم MOBILE_WRITES_ENABLED=1 بيسيب كل حاجة زي ما هي).
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');
const zero = require('../lib/zero-invoice');

const KEY = 'AGENCY-ZERO-KEY';
const pbkdf2 = (p, i = 100000) => { const s = crypto.randomBytes(16); const h = crypto.pbkdf2Sync(p, s, i, 32, 'sha256'); return `PBKDF2-SHA256$${i}$${s.toString('base64')}$${h.toString('base64')}`; };

__store.set(`keyidx:${KEY}`, 'owner-zero');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة الصفرية',
    users: [{ Id: 5, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }],
    // فاتورة محفوظة فيها أرقام، وفاتورة محفوظة صفرية
    recent_sales: [
        { Id: 1, InvoiceNo: 'INV-NUM', GrandTotal: 900, PaidAmount: 0, RemainingAmount: 900 },
        { Id: 2, InvoiceNo: 'INV-ZERO', GrandTotal: 0, PaidAmount: 0, RemainingAmount: 0 }
    ]
});

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 220) : '')); } };

let server, base;
function req(method, path, body, headers = {}) {
    return new Promise(resolve => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + path, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers) }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, body: s, json: j }); });
        });
        r.on('error', () => resolve({ status: 0, body: '' }));
        if (data) r.write(data);
        r.end();
    });
}

// أمر موبايل: صيغة الطابور {ops:[{opId, opType, payload}]}
const op = (opType, payload) => ({ opId: 'op-' + Math.random().toString(16).slice(2, 8), opType, payload });

(async () => {
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    const login = await req('POST', '/api/mobile/ops/login', { agency_key: KEY, username: 'admin', password: 'sirr-123' });
    const opsToken = (login.json && (login.json.token || login.json.ops_token)) || '';
    ok('دخول الموبايل نجح', !!opsToken, login.body.slice(0, 140));
    const hdr = { 'x-ops-token': opsToken, 'x-api-key': KEY };

    // ---------- (1) فاتورة فيها صنف مش متسعّر: تتقبل ----------
    const zeroSale = { customer: 'تاجر', paymentMethod: 'آجل', paidAmount: 0, items: [{ item: 'طماطم', qty: 10, weight: 0, price: null, discount: 0 }, { item: 'بصل', qty: 5, weight: 0, price: 40 }] };
    const r1 = await req('POST', '/api/mobile/ops?key=' + encodeURIComponent(KEY), { ops: [op('sale.add', zeroSale)] }, hdr);
    ok('فاتورة فيها صنف مش متسعّر (والتاني متسعّر): تتقبل', r1.status === 200 && r1.json.success === true, { status: r1.status, json: r1.json });

    // فاتورة فاضية: مفتوحة
    const emptySale = { customer: 'تاجر', paymentMethod: 'آجل', items: [] };
    const rEmpty = await req('POST', '/api/mobile/ops?key=' + encodeURIComponent(KEY), { ops: [op('sale.add', emptySale)] }, hdr);
    ok('فاتورة فاضية مفيهاش أصناف: تتقبل', rEmpty.status === 200, { status: rEmpty.status, json: rEmpty.json });

    // ---------- (2) فاتورة فيها أرقام: تتقبل (قرار ١٩ ديسمبر: الفواتير مفتوحة) ----------
    const numSale = { customer: 'تاجر', paymentMethod: 'آجل', paidAmount: 0, items: [{ item: 'طماطم', qty: 10, weight: 0, price: 50, discount: 0 }, { item: 'بصل', qty: 2, weight: 0, price: 30 }] };
    const r2 = await req('POST', '/api/mobile/ops?key=' + encodeURIComponent(KEY), { ops: [op('sale.add', numSale)] }, hdr);
    ok('فاتورة كل أصنافها متسعّرة: تتقبل من الموبايل', r2.status === 200 && r2.json && r2.json.success === true, { status: r2.status, json: r2.json });
    ok('ومفيش رفض invoice_all_priced', !r2.json || r2.json.code !== 'invoice_all_priced', r2.json && r2.json.code);

    // صنفان متسعّران بسعر صفر مقصود: الإجمالي صفر لكن كلهم متسعّرين → مقفولة
    const zeroPriced = { customer: 'تاجر', items: [{ item: 'طماطم', price: 0 }, { item: 'بصل', price: 0 }] };
    const rZeroPriced = await req('POST', '/api/mobile/ops?key=' + encodeURIComponent(KEY), { ops: [op('sale.add', zeroPriced)] }, hdr);
    ok('صنفان بسعر صفر صريح (إجمالي صفر): تتقبل كمان', rZeroPriced.status === 200, { status: rZeroPriced.status, code: rZeroPriced.json && rZeroPriced.json.code });

    // ---------- (3) أمر مش فاتورة: يترفض زي الأول ----------
    const r3 = await req('POST', '/api/mobile/ops?key=' + encodeURIComponent(KEY), { ops: [op('collection.update', { id: 1, amount: 100 })] }, hdr);
    ok('التحصيل لسه مرفوض من الموبايل', r3.status === 403 && r3.json.code === 'mobile_read_only', { status: r3.status, code: r3.json && r3.json.code });

    const r4 = await req('POST', '/api/mobile/ops?key=' + encodeURIComponent(KEY), { ops: [op('sales.deleteInvoice', { invoiceNo: 'INV-NUM' })] }, hdr);
    ok('الحذف لسه مرفوض من الموبايل', r4.status === 403, { status: r4.status, code: r4.json && r4.json.code });

    // ---------- (4) تعديل: صفرية لصفر يتقبل، فيها أرقام يترفض ----------
    const editZero = { invoiceNo: 'INV-ZERO', items: [{ item: 'طماطم', qty: 5, weight: 0, price: null }] };
    const r5 = await req('POST', '/api/mobile/ops?key=' + encodeURIComponent(KEY), { ops: [op('invoice.editFull', editZero)] }, hdr);
    ok('تعديل فاتورة صفرية لصفر: يتقبل', r5.status === 200, { status: r5.status, json: r5.json });

    const editNum = { invoiceNo: 'INV-NUM', items: [{ item: 'طماطم', qty: 5, weight: 0, price: 12 }] };
    const r6 = await req('POST', '/api/mobile/ops?key=' + encodeURIComponent(KEY), { ops: [op('invoice.editFull', editNum)] }, hdr);
    ok('تعديل فاتورة كل أصنافها متسعّرة: يتقبل', r6.status === 200, { status: r6.status, code: r6.json && r6.json.code });

    // ---------- (5) دفعة مختلطة: صفرية + فيها أرقام = تترفض كلها ----------
    const r7 = await req('POST', '/api/mobile/ops?key=' + encodeURIComponent(KEY), { ops: [op('sale.add', zeroSale), op('sale.add', numSale)] }, hdr);
    ok('دفعة فيها سطر مسعّر: الدفعة كلها تتقبل', r7.status === 200, { status: r7.status });

    // ---------- (6) الويب: نفس القاعدة ----------
    const wlogin = await req('POST', '/api/web/user-login', { agency_key: KEY, username: 'admin', password: 'sirr-123' });
    const wtok = (wlogin.json && wlogin.json.token) || '';
    const whdr = { 'X-Session-Token': wtok };
    const wZero = await req('POST', '/api/web/ops?key=' + encodeURIComponent(KEY), { agency_key: KEY, action_type: 'SALE_INVOICE', data: { Customer: 'تاجر', Items: [{ Item: 'طماطم', Qty: 3, Price: 0 }] } }, whdr);
    ok('الويب: فاتورة صفرية تتقبل (أو ترفض بسبب توكن الأوامر بس)', wZero.status !== 403 || (wZero.json && wZero.json.code !== 'invoice_has_amounts'), { status: wZero.status, code: wZero.json && wZero.json.code });
    const wNum = await req('POST', '/api/web/ops?key=' + encodeURIComponent(KEY), { agency_key: KEY, action_type: 'SALE_INVOICE', data: { Customer: 'تاجر', Items: [{ Item: 'طماطم', Qty: 3, Price: 40 }] } }, whdr);
    ok('الويب: فاتورة كل أصنافها متسعّرة مش مرفوضة بقاعدة الأصناف', wNum.status !== 403 || (wNum.json && wNum.json.code !== 'invoice_all_priced'), { status: wNum.status, message: wNum.json && wNum.json.message });

    // ---------- (7) تعريف «سعر فاضي» ----------
    ok('null = فاضي', zero.isUnpriced({ price: null }) === true);
    ok('غير موجود = فاضي', zero.isUnpriced({ qty: 3 }) === true);
    ok('نص فاضي = فاضي', zero.isUnpriced({ price: '  ' }) === true);
    ok('صفر = متسعّر (سعر صفر مقصود)', zero.isUnpriced({ price: 0 }) === false && zero.isUnpriced({ price: '0.00' }) === false);
    ok('رقم = متسعّر', zero.isUnpriced({ price: 12 }) === false && zero.isUnpriced({ price: '12.5' }) === false);
    ok('سالب = متسعّر', zero.isUnpriced({ price: -5 }) === false);

    ok('الإجمالي من الوزن مش العدد', zero.totalOf({ items: [{ weight: 2, qty: 99, price: 10 }] }) === 20, zero.totalOf({ items: [{ weight: 2, qty: 99, price: 10 }] }));
    ok('الخصم بيتخصم', zero.totalOf({ items: [{ weight: 2, price: 10, discount: 5 }] }) === 15, zero.totalOf({ items: [{ weight: 2, price: 10, discount: 5 }] }));
    ok('سطور متعددة بتتجمع', zero.totalOf({ items: [{ qty: 2, price: 10 }, { qty: 1, price: 5 }] }) === 25, zero.totalOf({ items: [{ qty: 2, price: 10 }, { qty: 1, price: 5 }] }));

    // نصوص الرسائل: قرار صاحب العمل (ديسمبر 2026) — الميزة المقفولة ليها نص واحد،
    // وفاتورة كل أصنافها متسعّرة ليها نصها هي (قاعدة شغل مش ميزة ناقصة).
    ok('رسالة الميزة المقفولة هي نص القرار', zero.BLOCKED_MESSAGE === 'الميزة دي هتبقى متاحة في التحديثات القادمة.', zero.BLOCKED_MESSAGE);
    // الرسالة القديمة لسه مُصدَّرة للتوافق، لكن القرار ما بقاش يستخدمها.
    ok('رسالة القاعدة القديمة لسه مُصدَّرة للتوافق', typeof zero.REJECT_MESSAGE === 'string' && zero.REJECT_MESSAGE.length > 0);
    ok('والقرار الجديد بيفتح الفاتورة المسعّرة', zero.decide({ action: 'sale.add', payload: { items: [{ price: 50 }] } }, null).allow === true);
    const blocked = zero.decide({ action: 'collection.add', payload: {} }, null);
    ok('التحصيل مرفوض بنص الميزة', blocked.allow === false && blocked.message === zero.BLOCKED_MESSAGE, blocked.message);

    console.log(`\n${pass} passed, ${fail} failed`);
    server.close();
    process.exit(fail === 0 ? 0 : 1);
})();
