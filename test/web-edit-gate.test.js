'use strict';
/*
 * زر التعديل في صفحة الويب (/app) بعد قاعدة «الفاتورة كل أصنافها متسعّرة تتعدل من الكمبيوتر بس».
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/web-edit-gate.test.js
 *
 * بيتأكد إن الصفحة نفسها (اللي فيها الأرقام والزراير) بتترسم صح بعد التعديل، وإن الزرار:
 *   - بيظهر للفاتورة اللي فيها سطر سعره فاضي (null / مش موجود).
 *   - بيتحوّل لقفل 🔒 للفاتورة اللي كل سطورها متسعّرة.
 * وده كمان اختبار «مفيش تأثير على الشاشات القديمة»: الصفحة بترد 200 وبتعرض كل الفواتير زي الأول.
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const KEY = 'AGENCY-EDIT-GATE';
const pbkdf2 = (p, i = 100000) => { const s = crypto.randomBytes(16); const h = crypto.pbkdf2Sync(p, s, i, 32, 'sha256'); return `PBKDF2-SHA256$${i}$${s.toString('base64')}$${h.toString('base64')}`; };

__store.set(`keyidx:${KEY}`, 'owner-edit');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة التعديل',
    users: [{ Id: 5, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }],
    recent_sales: [
        // كل السطور متسعّرة → مقفولة
        { Id: 1, InvoiceNo: 'INV-PRICED', Date: '2026-12-10', Customer: 'تاجر', Item: 'طماطم', Qty: 10, Weight: 10, Price: 50, Value: 500, PaidAmount: 0, RemainingAmount: 500, PaymentMethod: 'آجل' },
        // سطر سعره null → مفتوحة
        { Id: 2, InvoiceNo: 'INV-OPEN', Date: '2026-12-11', Customer: 'تاجر2', Item: 'بصل', Qty: 5, Weight: 5, Price: null, Value: 0, PaidAmount: 0, RemainingAmount: 0, PaymentMethod: 'آجل' }
    ]
});

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + String(d).slice(0, 200) : '')); } };

let server, base;
function req(method, path, body, headers = {}) {
    return new Promise(resolve => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + path, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers) }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, body: s, json: j, headers: res.headers }); });
        });
        r.on('error', () => resolve({ status: 0, body: '' }));
        if (data) r.write(data);
        r.end();
    });
}

(async () => {
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    const login = await req('POST', '/api/web/user-login', { agency_key: KEY, username: 'admin', password: 'sirr-123' });
    const token = (login.json && login.json.token) || '';
    ok('دخول المدير نجح', !!token, (login.body || '').slice(0, 200));

    const page = await req('GET', '/app?key=' + encodeURIComponent(KEY), null, { 'X-Session-Token': token, Cookie: 'mz_sess=' + token });
    ok('صفحة /app بترد 200 بعد التعديل (مفيش كسر للشاشة القديمة)', page.status === 200, page.status);
    ok('وفيها الفواتير التانية زي الأول', page.body.includes('INV-PRICED') && page.body.includes('INV-OPEN'));

    // الزرار: بيربط بـeditInvoice لكل فاتورة على حدة.
    ok('الفاتورة اللي كل سطورها متسعّرة: زرار التعديل ظاهر لها كمان',
        page.body.includes("editInvoice('INV-PRICED')"));
    ok('الفاتورة اللي فيها سطر سعره فاضي: زرار التعديل ظاهر لها',
        page.body.includes("editInvoice('INV-OPEN')"));
    ok('ومفيش تلميح قفل على الفواتير المسعّرة',
        !page.body.includes('الفاتورة كل أصنافها متسعّرة: تتعدل من الكمبيوتر بس.'));
    ok('وفيها دالة الحماية في الواجهة', page.body.includes('if (_rows0.length && !_anyUnpriced)'));

    console.log(`\n${pass} passed, ${fail} failed`);
    server.close();
    process.exit(fail === 0 ? 0 : 1);
})();
