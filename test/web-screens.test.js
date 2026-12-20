'use strict';
/*
 * شاشات الويب العامة — المرحلة 1: قايمة/تفاصيل من نفس لقطة السحابة.
 * الاختبار بيقيس الـendpoint الحقيقي: صلاحيات، بيانات، فلاتر، ترتيب، وصفحات.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/web-screens.test.js
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const KEY = 'AGENCY-WEBSCREENS-KEY';
const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

__store.set(`keyidx:${KEY}`, 'owner-screens');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة شاشات',
    users: [{ Id: 5, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }],
    recent_sales: [
        { Id: 1, InvoiceNo: '1001', Date: '2026-12-10', Customer: 'تاجر', GrandTotal: 900, PaidAmount: 300, RemainingAmount: 600, PaymentMethod: 'آجل', CreatedBy: 'admin' },
        { Id: 2, InvoiceNo: '1002', Date: '2026-12-12', Customer: 'تاجر2', GrandTotal: 500, PaidAmount: 500, RemainingAmount: 0, PaymentMethod: 'نقدي', CreatedBy: 'admin' },
        { Id: 3, InvoiceNo: '1003', Date: '2026-11-01', Customer: 'تاجر', GrandTotal: 200, PaidAmount: 200, RemainingAmount: 0, PaymentMethod: 'نقدي', CreatedBy: 'admin' }
    ],
    customers: [{ Id: 1, Code: 'C0001', Name: 'تاجر', Phone: '0100', CreditLimit: 0, IsActive: true }],
    // فاتورة 2001 بسطرين صنف: كل سطر صف في نفس الجدول بنفس رقم الفاتورة
    purchases: [
        { Id: 11, InvoiceNo: 'P2001', Date: '2026-12-18', Supplier: 'مورد', GrandTotal: 700, PaidAmount: 0, CreatedBy: 'admin', Item: 'طماطم', Qty: 10, Price: 50, Value: 500 },
        { Id: 12, InvoiceNo: 'P2001', Date: '2026-12-18', Supplier: 'مورد', GrandTotal: 700, PaidAmount: 0, CreatedBy: 'admin', Item: 'خيار', Qty: 5, Price: 40, Value: 200 }
    ],
    collections: [{ Id: 1, ReceiptNo: 'R1', Date: '2026-12-11', Customer: 'تاجر', Amount: 100, PaymentMethod: 'نقدي', CreatedBy: 'admin' }]
});

// قسم مرجعي مقسّم جزءين (زي ما الكمبيوتر بيرفعه فعلاً)
const coa = [
    { Id: 1, AccountCode: '1110', AccountName: 'الخزينة', AccountType: 'أصول', IsActive: true },
    { Id: 2, AccountCode: '1120', AccountName: 'العملاء', AccountType: 'أصول', IsActive: true },
    { Id: 3, AccountCode: '4100', AccountName: 'المبيعات', AccountType: 'إيرادات', IsActive: true }
];
const coaText = JSON.stringify(coa);
const half = Math.ceil(coaText.length / 2);
__store.set(`ref:${KEY}:sec:ChartOfAccounts`, { version: 'v1', parts: 2 });
__store.set(`ref:${KEY}:ChartOfAccounts:0`, 'J' + coaText.slice(0, half));
__store.set(`ref:${KEY}:ChartOfAccounts:1`, 'J' + coaText.slice(half));

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d ? ' → ' + d : '')); } };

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
    ok('الدخول نجح وجاب توكن', !!token, login.body.slice(0, 120));

    const hdr = { 'X-Session-Token': token };
    const list = await req('GET', '/api/web/screen?key=' + encodeURIComponent(KEY) + '&screen=invoices', null, hdr);
    ok('شاشة الفواتير رجعت 200', list.status === 200, list.body.slice(0, 160));
    ok('فيها 3 فواتير', list.json && list.json.total === 3, list.json && String(list.json.total));
    ok('الأعمدة جاية من السجل', !!(list.json && list.json.screen && Array.isArray(list.json.screen.columns) && list.json.screen.columns.length >= 6));
    ok('الترتيب الافتراضي بالأحدث', !!(list.json && list.json.rows && list.json.rows[0] && list.json.rows[0].InvoiceNo === '1002'), list.json && list.json.rows && list.json.rows[0] && list.json.rows[0].InvoiceNo);

    const filtered = await req('GET', '/api/web/screen?key=' + encodeURIComponent(KEY) + '&screen=invoices&from=2026-12-01&to=2026-12-31', null, hdr);
    ok('فلتر المدى بيرجّع فواتير ديسمبر بس', filtered.json && filtered.json.total === 2, filtered.json && String(filtered.json.total));

    const search = await req('GET', '/api/web/screen?key=' + encodeURIComponent(KEY) + '&screen=invoices&q=تاجر2', null, hdr);
    ok('البحث بيرجّع فاتورة واحدة', search.json && search.json.total === 1, search.json && String(search.json.total));

    const page = await req('GET', '/api/web/screen?key=' + encodeURIComponent(KEY) + '&screen=invoices&limit=1&offset=1', null, hdr);
    ok('الصفحات شغالة (limit/offset)', page.json && page.json.count === 1 && page.json.total === 3, page.body.slice(0, 120));

    const unknown = await req('GET', '/api/web/screen?key=' + encodeURIComponent(KEY) + '&screen=nope', null, hdr);
    ok('شاشة غير معروفة بترجع 404', unknown.status === 404);

    const noSession = await req('GET', '/api/web/screen?key=' + encodeURIComponent(KEY) + '&screen=invoices');
    ok('من غير جلسة 401', noSession.status === 401);

    const customers = await req('GET', '/api/web/screen?key=' + encodeURIComponent(KEY) + '&screen=customers', null, hdr);
    ok('شاشة العملاء شغالة', customers.status === 200 && customers.json.total === 1);

    // أهم فحص أمني: شاشة المستخدمين ما تسرّبش هاش كلمة السر ولا أي حقل مش معلن في السجل
    const users = await req('GET', '/api/web/screen?key=' + encodeURIComponent(KEY) + '&screen=users', null, hdr);
    const userRow = (users.json && users.json.rows && users.json.rows[0]) || {};
    ok('شاشة المستخدمين ما بترجّعش هاش كلمة السر', !('PasswordHash' in userRow) && !('passwordhash' in userRow), Object.keys(userRow).join(','));
    ok('شاشة المستخدمين بترجّع الأعمدة المعلنة بس',
        Object.keys(userRow).every(k => ['Username', 'FullName', 'Role', 'IsActive'].includes(k)), Object.keys(userRow).join(','));

    const coaScreen = await req('GET', '/api/web/screen?key=' + encodeURIComponent(KEY) + '&screen=chart-of-accounts', null, hdr);
    ok('قسم مرجعي مقسّم أجزاء بيتقرأ صح', coaScreen.status === 200 && coaScreen.json.total === 3, coaScreen.body.slice(0, 160));
    ok('وترتيبه بالكود', !!(coaScreen.json && coaScreen.json.rows[0] && coaScreen.json.rows[0].AccountCode === '1110'));

    const adminOnly = await req('GET', '/api/web/screen?key=' + encodeURIComponent(KEY) + '&screen=settings', null, hdr);
    ok('شاشة الإعدادات متاحة للمدير', adminOnly.status === 200 || adminOnly.status === 501, String(adminOnly.status));

    // صفحة الويب نفسها (HTML) — اللي بيستخدمها الآيفون
    const htmlPage = await req('GET', '/screens?key=' + encodeURIComponent(KEY) + '&screen=invoices', null, hdr);
    ok('صفحة الشاشات بترجع 200', htmlPage.status === 200, String(htmlPage.status));
    ok('الصفحة فيها اسم الوكالة', htmlPage.body.includes('وكالة شاشات'));
    ok('الصفحة فيها صفوف فعلية', htmlPage.body.includes('1001') && htmlPage.body.includes('تاجر2'));
    ok('الصفحة فيها القايمة المنسدلة للشاشات', htmlPage.body.includes('<select name="screen"'));
    ok('الصفحة RTL', htmlPage.body.includes('dir="rtl"'));

    const pageDetail = await req('GET', '/screens?key=' + encodeURIComponent(KEY) + '&screen=invoices&id=1', null, hdr);
    ok('صفحة التفاصيل بتعرض حقول السجل', pageDetail.status === 200 && pageDetail.body.includes('رقم الفاتورة') && pageDetail.body.includes('1001'));
    ok('وفيها رجوع للقايمة', pageDetail.body.includes('رجوع'));
    ok('عنوان التفاصيل برقم الفاتورة مش برقم الصف', pageDetail.body.includes('1001') && !pageDetail.body.includes('فواتير البيع — 1<'));
    ok('منتقي التاريخ عربي مش mm/dd/yyyy', htmlPage.body.includes('سنة-شهر-يوم') && !htmlPage.body.includes('type="date"'));

    const pageNoSession = await req('GET', '/screens?key=' + encodeURIComponent(KEY) + '&screen=invoices');
    ok('صفحة الشاشات من غير جلسة بتحوّل لتسجيل الدخول', pageNoSession.status === 302, String(pageNoSession.status));

    // عارض المستند: فاتورة بسطرين لازم تبان رأس + سطور + إجمالي السطور
    const doc = await req('GET', '/screens?key=' + encodeURIComponent(KEY) + '&screen=purchases&id=11', null, hdr);
    ok('عارض المستند بيفتح', doc.status === 200, String(doc.status));
    ok('بيعرض سطور المستند', doc.body.includes('سطور المستند (2)'), 'مش لاقي عدد السطور');
    ok('السطرين ظاهرين', doc.body.includes('طماطم') && doc.body.includes('خيار'));
    ok('وإجمالي السطور 700', doc.body.includes('700.00'), 'مش لاقي الإجمالي');

    // التصدير CSV: نفس الأعمدة ونفس الصفوف المفلترة
    const csv = await req('GET', '/api/web/screen.csv?key=' + encodeURIComponent(KEY) + '&screen=invoices', null, hdr);
    ok('التصدير بيرجع CSV', csv.status === 200 && /text\/csv/.test(csv.headers['content-type'] || ''), String(csv.status));
    ok('وفيه رأس الأعمدة العربي', csv.body.includes('رقم الفاتورة'));
    ok('وفيه الصفوف', csv.body.includes('1001') && csv.body.includes('1002'));
    const csvFiltered = await req('GET', '/api/web/screen.csv?key=' + encodeURIComponent(KEY) + '&screen=invoices&q=' + encodeURIComponent('تاجر2'), null, hdr);
    ok('والتصدير بيحترم الفلتر', csvFiltered.body.includes('1002') && !csvFiltered.body.includes('1001'));
    const csvNoSession = await req('GET', '/api/web/screen.csv?key=' + encodeURIComponent(KEY) + '&screen=invoices');
    ok('التصدير من غير جلسة 401', csvNoSession.status === 401);

    // نسخة الطباعة/PDF
    const printPage = await req('GET', '/screens.print?key=' + encodeURIComponent(KEY) + '&screen=invoices', null, hdr);
    ok('نسخة الطباعة بترجع 200', printPage.status === 200, String(printPage.status));
    ok('وفيها تخطيط ورقة A4 أفقي', printPage.body.includes('A4 landscape'));
    ok('وفيها اسم الوكالة والصفوف', printPage.body.includes('وكالة شاشات') && printPage.body.includes('1001'));
    ok('وفيها إجمالي الأعمدة المالية', printPage.body.includes('إجمالي الإجمالي'));
    ok('وبتحترم الفلتر', (await req('GET', '/screens.print?key=' + encodeURIComponent(KEY) + '&screen=invoices&q=' + encodeURIComponent('تاجر2'), null, hdr)).body.includes('1002'));
    ok('الطباعة من غير جلسة 401', (await req('GET', '/screens.print?key=' + encodeURIComponent(KEY) + '&screen=invoices')).status === 401);

    // الفلاتر المتقدمة: طريقة الدفع
    const byPay = await req('GET', '/screens?key=' + encodeURIComponent(KEY) + '&screen=invoices&pay=' + encodeURIComponent('نقدي'), null, hdr);
    ok('فلتر طريقة الدفع بيشتغل', byPay.body.includes('1002') && !byPay.body.includes('1001'), 'الفلتر مش شغال');
    ok('وقايمة طرق الدفع ظاهرة', byPay.body.includes('كل طرق الدفع'));

    // الآيفون: مانيفست + ميتا «إضافة للشاشة الرئيسية»
    const man = await req('GET', '/manifest.webmanifest');
    ok('مانيفست التطبيق موجود', man.status === 200 && (man.json || {}).display === 'standalone', String(man.status));
    ok('المانيفست عربي RTL', (man.json || {}).dir === 'rtl');
    ok('الصفحة فيها ميتا آيفون', htmlPage.body.includes('apple-mobile-web-app-capable') && htmlPage.body.includes('/manifest.webmanifest'));
    ok('وفيها viewport-fit للشاشة الكاملة', htmlPage.body.includes('viewport-fit=cover'));
    ok('وفيها أيقونة آيفون', htmlPage.body.includes('apple-touch-icon') && htmlPage.body.includes('/icon-180.png'));
    ok('وفيها safe-area للنوتش', htmlPage.body.includes('env(safe-area-inset-top)'));
    const icon180 = await req('GET', '/icon-180.png');
    ok('مسار الأيقونة بيرجع PNG', icon180.status === 200 && String(icon180.headers['content-type'] || '').includes('image/png'), String(icon180.status) + ' ' + String(icon180.headers['content-type']));
    ok('والمانيفست فيه أيقونات', Array.isArray((man.json || {}).icons) && (man.json || {}).icons.length === 2);

    // التوأم السلبي: الكتابة من الويب لسه مرفوضة بعد إضافة الشاشات
    const write = await req('POST', '/api/web/ops?key=' + encodeURIComponent(KEY), { key: KEY, action: 'SALE_INVOICE', data: {} }, hdr);
    ok('الكتابة من الويب لسه مرفوضة 403', write.status === 403);

    console.log(`\n${pass} passed, ${fail} failed`);
    server.close();
    process.exit(fail === 0 ? 0 : 1);
})();
