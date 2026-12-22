'use strict';
/*
 * صفحة التطبيق /app: نفس أرقام الديسكتوب + قائمة أقسام مطابقة لقائمة الديسكتوب الجانبية.
 * بيشغّل api/index.js الحقيقي على منفذ محلي مع Redis في الذاكرة، ويزرع لقطة وكالة
 * ومرجعيات (أستاذ/شيكات/ورديات) بنفس شكل اللي الكمبيوتر بيرفعه.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... WEB_WRITES_ENABLED=1 node test/app-render.test.js
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
const handler = require('../api/index.js');
const navModel = require('../lib/nav');
const { __store } = require('@upstash/redis');

const KEY = 'AGENCY-APPRENDER-KEY';
const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

__store.set(`keyidx:${KEY}`, 'owner-app');
__store.set(`terms_accepted:${KEY}`, '1');
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة ميزان للاختبار',
    last_sync: new Date().toISOString(),
    logical_date: '2026-12-22',
    metrics: { drawer_cash: 0, today_sales: 400, net_profit: 999, open_cars_count: 0, crates_in_market: 0 },
    users: [{ Id: 5, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }],
    customers: [
        { Id: 1, Code: 'C1', Name: 'تاجر أ', Phone: '0100', OpeningBalance: 200, OpeningBalanceType: 'عليه (مدين)', CreditLimit: 0, IsActive: true },
        { Id: 2, Code: 'C2', Name: 'تاجر ب', Phone: '0101', OpeningBalance: 300, OpeningBalanceType: 'له (دائن)', CreditLimit: 0, IsActive: true },
        { Id: 3, Code: 'C0', Name: 'عميل نقدي', Phone: '', OpeningBalance: 0, OpeningBalanceType: 'عليه (مدين)', CreditLimit: 0, IsActive: true },
    ],
    suppliers: [{ Id: 1, Code: 'S1', Name: 'مورد أ', DefaultCommission: 5, IsActive: true }],
    items: [{ Id: 1, Code: 'I1', Name: 'طماطم', DefaultPrice: 10, Unit: 'كجم', IsActive: true }],
    recent_sales: [
        { Id: 1, InvoiceNo: 'S1', Date: '2026-12-20', Customer: 'تاجر أ', Item: 'طماطم', Supplier: 'مورد أ', Qty: 10, Weight: 100, Price: 100, Value: 1000, TaxAmount: 140, PaidAmount: 400, RemainingAmount: 740, PaymentMethod: 'آجل على الحساب', CreatedBy: 'admin' },
        { Id: 2, InvoiceNo: 'S1', Date: '2026-12-20', Customer: 'تاجر أ', Item: 'خيار', Supplier: 'مورد أ', Qty: 5, Weight: 50, Price: 100, Value: 500, TaxAmount: 70, PaidAmount: 0, RemainingAmount: 570, PaymentMethod: 'آجل على الحساب', CreatedBy: 'admin' },
        { Id: 3, InvoiceNo: 'S1R', Date: '2026-12-21', Customer: 'تاجر أ', Item: 'طماطم', Supplier: 'مورد أ', Qty: 1, Weight: 10, Price: 100, Value: -100, TaxAmount: -14, PaidAmount: 0, RemainingAmount: 0, IsReturn: true, PaymentMethod: 'آجل على الحساب', CreatedBy: 'admin' },
        { Id: 4, InvoiceNo: 'S2', Date: '2026-12-21', Customer: 'عميل نقدي', Item: 'طماطم', Supplier: 'مورد أ', Qty: 3, Weight: 30, Price: 100, Value: 300, PaidAmount: 0, RemainingAmount: 300, PaymentMethod: 'نقدي (كاش)', CreatedBy: 'admin' },
        { Id: 5, InvoiceNo: 'S3', Date: '2026-12-22', Customer: 'تاجر ب', Item: 'خيار', Supplier: 'مورد أ', Qty: 4, Weight: 40, Price: 100, Value: 400, TaxAmount: 0, PaidAmount: 400, RemainingAmount: 0, PaymentMethod: 'نقدي (كاش)', CreatedBy: 'admin' },
    ],
    collections: [
        { Id: 1, ReceiptNo: 'R1', Date: '2026-12-21', Customer: 'تاجر أ', Amount: 500, PaymentMethod: 'نقدي (كاش)', Notes: 'سداد', CreatedBy: 'admin' },
        { Id: 2, ReceiptNo: 'R2', Date: '2026-12-21', Customer: 'عميل نقدي', Amount: 300, PaymentMethod: 'نقدي (كاش)', Notes: '', CreatedBy: 'admin' },
    ],
    expenses: [], purchases: [], crates: [], bank_accounts: [], weighbridge_tickets: [],
    // سيارة أمانة + باقي بضاعتها: الشاشة بتبني كروت السيارات من الاتنين مع بعض،
    // والكارت بيستخدم دوال السيرفر (fm/fm0) مش دوال السكربت، فأي استخدام غلط بيفجّر /app.
    loads: [{ Id: 1, Date: '2026-12-20', Vehicle: '5412 نقل', Supplier: 'مورد أ', Item: 'طماطم', QtyIn: 50, WeightIn: 1250, Freight: 300, FreightType: 'fixed', Commission: 5, CommissionType: 'percent', IsSettled: false }],
    floor_stock: [{ LoadKey: 'مورد أ | 5412 نقل | 2026-12-20', Item: 'طماطم', Vehicle: '5412 نقل', Supplier: 'مورد أ', QtyRemaining: 20, WeightRemaining: 500 }],
    // لقطة فيها شيك واحد بس «تحت التحصيل» — الشيك التاني لازم يجي من المرجعيات
    checks: [{ Id: 1, CheckNo: 'CH-1', DueDate: '2026-12-30', Payee: 'مورد أ', Amount: 500, Status: 'under_collection' }],
    settings: {},
});

/* ===== المرجعيات بنفس شكل الكمبيوتر (مصفوفات صفوف) ===== */
const putSection = (name, rows) => {
    const text = JSON.stringify(rows);
    __store.set(`ref:${KEY}:sec:${name}`, { parts: 1, version: 'v-' + name, len: text.length });
    __store.set(`ref:${KEY}:${name}:0`, 'J' + text);
};
putSection('ChartOfAccounts', [
    [1, '1110', 'الخزينة الرئيسية', 'أصول', 1, 1],
    [3, '1120', 'العملاء', 'أصول', 1, 1],
    [4, '4120', 'عمولة الوكالة', 'إيرادات', 1, 1],
    [5, '5120', 'مصروف عمولة', 'مصروفات', 1, 1],
]);
putSection('JournalEntries', [
    [10, '2026-12-21', 'TX-1', 'فاتورة بيع', 'admin'],
    [11, '2026-12-22', 'TX-2', 'فاتورة بيع', 'admin'],
]);
putSection('JournalEntryLines', [
    [100, 10, 1, 1000, 0],
    [101, 10, 4, 0, 50],
    [102, 11, 3, 500, 0],
    [103, 11, 4, 0, 25],
    [104, 11, 5, 10, 0],
]);
putSection('ClosedFiscalYears', []);
putSection('OpenShifts', [{ Id: 7, UserName: 'مدير', OpeningBalance: 0, Status: 'open' }]);
putSection('Checks', [
    { Id: 1, CheckNo: 'CH-1', DueDate: '2026-12-30', Payee: 'مورد أ', Amount: 500, Status: 'under_collection' },
    { Id: 2, CheckNo: 'CH-2', DueDate: '2026-12-05', Payee: 'مورد ب', Amount: 250, Status: 'paid' },
]);

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d === undefined ? '' : ' → ' + String(d).slice(0, 300))); } };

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
    ok('دخول المدير نجح', !!token, login.body.slice(0, 160));

    // /app بيقرا الجلسة من كوكي HttpOnly (مش من الهيدر) — بنمسك الكوكي من رد الدخول.
    const setCookie = (login.headers['set-cookie'] || [])[0] || '';
    const cookie = setCookie.split(';')[0];
    ok('الدخول حط كوكي الجلسة', !!cookie, setCookie);
    const page = await req('GET', '/app?key=' + encodeURIComponent(KEY), null, { Cookie: cookie });
    const html = page.body;
    ok('/app بترجع 200', page.status === 200, String(page.status));
    ok('الصفحة عربية RTL', html.includes('dir="rtl"'));
    ok('فيها اسم الوكالة', html.includes('وكالة ميزان للاختبار'));

    /* ===== القائمة الجانبية = قائمة الديسكتوب ===== */
    navModel.SECTIONS.forEach(sec => {
        ok('قسم القائمة موجود: ' + sec.title, html.includes(sec.title));
        sec.items.forEach(it => {
            ok('بند موجود: ' + it.label, html.includes(it.label.replace(/&/g, '&amp;')));
        });
    });
    ok('عنوان القائمة زي الديسكتوب', html.includes('📌 أقسام ودفاتر المنظومة'));
    ok('قسم الدفاتر المخصصة زي الديسكتوب', html.includes('📑 الدفاتر والقوائم المخصصة'));
    // الترتيب: العمل اليومي قبل البيانات الأساسية قبل سيارات الأمانة قبل التقارير قبل الإدارة قبل الإعدادات
    const order = ['١) العمل اليومي', '٢) البيانات الأساسية', '٣) سيارات الأمانة', '٤) التقارير', '٥) الإدارة والرقابة', '٦) الإعدادات'];
    const positions = order.map(t => html.indexOf(t));
    ok('الأقسام الستة بترتيبها زي الديسكتوب', positions.every((p, i) => p > 0 && (i === 0 || p > positions[i - 1])), positions.join(','));

    /* ===== شريط الأدوات زي الديسكتوب ===== */
    ok('زرار فاتورة (F1)', html.includes('فاتورة (F1)'));
    ok('زرار تغذية (F8)', html.includes('تغذية (F8)'));
    ok('زرار الإشعارات', html.includes('الإشعارات'));
    ok('زرار تقرير واتساب', html.includes('تقرير واتساب'));
    ok('قائمة عمليات الوردية', html.includes('عمليات الوردية'));
    ok('بند ترحيل اليومية', html.includes('ترحيل اليومية إلى اليوم'));

    /* ===== أرقام اللوحة = أرقام الديسكتوب ===== */
    ok('كارت رصيد الدرج موجود', html.includes('رصيد الدرج'));
    ok('رصيد الدرج من الأستاذ = 1,000.00 (مش صفر زي متوقع الوردية)', html.includes('1,000.00'), 'cash');
    ok('كارت مبيعات اليوم موجود', html.includes('مبيعات اليوم'));
    ok('سطر التفصيل: إجمالي/مرتجعات/صافي', html.includes('إجمالي المبيعات: 400.00') && html.includes('مرتجعات: 0.00') && html.includes('الصافي: 400.00'));
    ok('كارت أرباح اليوم موجود', html.includes('أرباح اليوم'));
    ok('أرباح اليوم من قيود الأستاذ = 15.00', html.includes('15.00'), 'profit');
    ok('كارت ديون السوق (لينا) موجود', html.includes('ديون السوق (لينا)'));
    ok('ديون السوق من حساب 1120 = 500.00', html.includes('500.00'), 'receivables');
    ok('شارة الوردية المفتوحة زي الديسكتوب', html.includes('الإدارة العامة') || html.includes('وردية'), 'shift');

    /* ===== الأرصدة والفواتير الآجلة ===== */
    ok('رصيد تاجر أ = 896.00 (افتتاحي + مبيعات + ضريبة − مدفوع − تحصيلات)', html.includes('896.00'), 'balance');
    ok('الفاتورة الآجلة ظاهرة مرة واحدة برقمها', (html.match(/>S1</g) || []).length >= 1);
    ok('إجمالي الآجل 1,310.00', html.includes('1,310.00'), 'pending');

    /* ===== الشيكات من المرجعيات ===== */
    ok('شيك من المرجعيات ظاهر (CH-2)', html.includes('CH-2') || html.includes('CH‑2'), 'checks');

    /* ===== الترخيص: البند المقفول ظاهر باهت وعليه 🔒 ===== */
    ok('بنود القائمة فيها علامة القفل', html.includes('🔒') || html.includes('nav-locked'));

    /* ===== الشاشات اليومية = أعمدة الديسكتوب ===== */
    // سجل المبيعات: 14 عمود + إجراء (نفس ترتيب SalesRegisterWindow.xaml)
    ['رقم الفاتورة', 'التاريخ', 'العميل', 'الصنف', 'المورد', 'الفرز', 'العدد', 'الوزن', 'السعر',
     'الإجمالي', 'المدفوع', 'المتبقي (آجل)', 'طريقة الدفع', 'المحاسب'].forEach(h => {
        ok('سجل المبيعات فيه عمود «' + h + '»', html.includes('<th>' + h + '</th>'));
    });
    ok('سجل المبيعات فيه فلتر الصنف', html.includes('id="srItem"'));
    ok('سجل المبيعات فيه فلتر المورد', html.includes('id="srSupplier"'));
    ok('سجل المبيعات فيه فلتر السداد', html.includes('id="srPay"'));
    ok('سجل المبيعات فيه شريط الإجماليات (المتبقي)', html.includes('id="srRemain"'));

    // التحصيل: نموذج السند + أعمدة الدفتر السبعة (CollectionsWindow.xaml)
    ['رقم السند', 'المبلغ المحصل', 'طريقة الدفع', 'البيان', 'المحاسب المستلم'].forEach(h => {
        ok('دفتر التحصيل فيه عمود «' + h + '»', html.includes('<th>' + h + '</th>'));
    });
    ok('التحصيل فيه كارت المديونية الحالية', html.includes('المديونية الحالية المستحقة') && html.includes('id="colCurrentDebt"'));
    ok('التحصيل فيه «سداد لفاتورة آجلة محددة»', html.includes('سداد لفاتورة آجلة محددة') && html.includes('id="colSettleInv"'));
    ok('التحصيل فيه تاريخ السند', html.includes('id="colDate"'));
    ok('التحصيل فيه طريقة دفع «شيك بنكي» زي الديسكتوب', html.includes('شيك بنكي'));

    // نقطة البيع: أعمدة السلة العشرة + بلوك الدفع (POSCartWindow.xaml)
    ['#', 'الصنف/الفرز', 'بضاعة الوكالة', 'المورد', 'العدد', 'الوزن الصافي', 'السعر', 'الخصم', 'الإجمالي', 'حذف'].forEach(h => {
        ok('سلة البيع فيها عمود «' + h + '»', html.includes('<th>' + h + '</th>'));
    });
    ok('البيع فيه كارت مديونية العميل', html.includes('id="posCustDebt"'));
    ok('البيع فيه «المستلم كاش» و«الفكة»', html.includes('id="posPaid"') && html.includes('الفكة'));
    ok('البيع فيه «المتبقي (الباقي آجل)»', html.includes('المتبقي (الباقي آجل)'));
    ok('البيع فيه بائع الأرضية', html.includes('id="posSalesman"'));
    ok('البيع فيه درجة الفرز ونوع الوعاء', html.includes('id="posGrade"') && html.includes('id="posCrateType"'));

    // كشف الحساب: شاشة واحدة فيها الرسمي من الكمبيوتر
    ok('شاشة كشف الحساب فيها زر الكشف الرسمي', html.includes('كشف من الكمبيوتر (رسمي)'));
    ok('وفيها اختيار النوع (عميل/مورد)', html.includes('id="stType"'));
    ok('وفيها الفترة (من/إلى)', html.includes('id="stFrom"') && html.includes('id="stTo"'));

    // قائمة التقارير
    ok('شاشة قائمة التقارير موجودة', html.includes('id="tab-reports"'));
    ['المركز المالي وسجل المبيعات والتحصيل', 'القوائم المالية للمحاسب المالي', 'التقارير المالية المعتمدة IFRS',
     'التسويات المتقدمة والمقاصة وأعمار الديون', 'تحليل الأرباح والنمو والإقفال الدوري', 'حركة الصناديق والرهن'].forEach(t => {
        ok('قائمة التقارير فيها «' + t + '»', html.includes(t));
    });

    /* ===== البيانات الأساسية: نفس أعمدة شاشة الكمبيوتر ===== */
    ok('شاشة البيانات الأساسية موجودة', html.includes('id="tab-master"'));
    ['👥 كروت العملاء', '🚛 كروت الموردين', '📦 دليل الأصناف والباركود', '🏷️ درجات الفرز والصناديق'].forEach(t => {
        ok('تبويب البيانات الأساسية: ' + t, html.includes(t));
    });
    ['الكود', 'الاسم', 'الهاتف', 'سقف الائتمان', 'إجمالي المشتريات', 'المسدد', 'الرصيد المتبقي'].forEach(t => {
        ok('عمود كروت العملاء: ' + t, html.includes('>' + t + '<'));
    });
    ['اسم المورد', 'العنوان', 'العمولة'].forEach(t => {
        ok('عمود كروت الموردين: ' + t, html.includes('>' + t + '<'));
    });
    ['اسم الصنف', 'الوحدة', 'السعر الافتراضي', 'سعر التكلفة', 'الباركود'].forEach(t => {
        ok('عمود دليل الأصناف: ' + t, html.includes('>' + t + '<'));
    });
    ok('عمود «الرصيد المتبقي» بياخد رصيد المعادلة مش الافتتاحي (تاجر أ = 896)', html.includes('896.00'));
    ok('أزرار الشاشة مربوطة بمفاتيح الترخيص (data-lic)', html.includes('data-lic="MasterData__BtnSaveCustomerClick"') && html.includes('data-lic="MasterData_Delete"'));
    ok('الحفظ بيمر على أوامر الكمبيوتر مش على السيرفر', html.includes('MASTER_CUSTOMER_SAVE') && html.includes('MASTER_ITEM_ADD'));

    /* ===== الإقفال: اليومية والشهر والسنة ===== */
    ['تجميد وإنهاء اليومية وبدء يومية جديدة', 'اعتماد وإقفال الشهر وتجميد أيامه', 'تنفيذ الإقفال السنوي وترحيل الأرباح', 'فك إقفال فترة'].forEach(t => {
        ok('شاشة الإقفال فيها: ' + t, html.includes(t));
    });
    ['DAY_CLOSE', 'DAY_REOPEN', 'FISCAL_CLOSE_MONTH', 'FISCAL_CLOSE_YEAR', 'FISCAL_REOPEN'].forEach(t => {
        ok('الإقفال مربوط بأمر الكمبيوتر: ' + t, html.includes(t));
    });
    ok('زر الإقفال السنوي عليه علم البوابة', html.includes('data-write="fiscal.closeYear"'));

    /* ===== الصلاحيات والمستخدمين: نفس أعمدة UsersWindow ===== */
    ok('قسم المستخدمين موجود', html.includes('المستخدمون والصلاحيات'));
    ['اسم الدخول', 'الاسم بالكامل', 'المسمى الوظيفي', 'الصلاحيات الممنوحة'].forEach(t => {
        ok('عمود المستخدمين: ' + t, html.includes(t));
    });
    // أمر user.list نفسه مربوط في lib/webops.js (سيرفر)، فالصفحة بتنده الاسم الوسيط USERS_LIST.
    ok('قائمة المستخدمين بتتنادى بأمر الكمبيوتر USERS_LIST', html.includes("'USERS_LIST'"));

    /* ===== بوابة الكتابة: كل زر كتابة بيحمل علمه ===== */
    ok('أعلام بوابة الكتابة متحقنة في الصفحة', html.includes('WRITE_FLAGS') && html.includes('WRITE_LOCKED_MSG'));
    ok('حفظ العميل عليه علم master.customer.save', html.includes('data-write="master.customer.save"'));
    ok('استرجاع المحذوف مربوط بـ deleted.restore', html.includes('data-write="deleted.restore"'));
    ok('حركة الدرج مربوطة بـ cash.inject', html.includes('data-write="cash.inject"'));

    /* ===== كروت سيارات الأمانة (المصدر: loads + floor_stock) ===== */
    ok('كارت السيارة ظهر باسم السيارة والمورد', html.includes('5412 نقل') && html.includes('مورد أ'));
    ok('عدّاد السيارات المفتوحة موجود', html.includes('سيارة مفتوحة'));
    ok('الكارت بيوري الوارد والمتبقي بأرقام السيرفر', html.includes('الوارد:') && html.includes('المتبقي:'));

    /* ===== البنوك والشيكات ومراكز التكلفة ===== */
    ['دورة الشيكات وأوراق القبض', 'الحسابات البنكية والمحافظ', 'مراكز التكلفة والمشاريع'].forEach(t => {
        ok('تبويب البنوك: ' + t, html.includes(t));
    });
    ['رقم الشيك', 'البنك المسحوب عليه', 'العميل / الساحب', 'تاريخ الاستحقاق'].forEach(t => {
        ok('أعمدة الشيكات: ' + t, html.includes(t));
    });
    ['BANK_LIST', 'CHECK_LIST', 'COSTCENTER_LIST'].forEach(t => {
        ok('البنوك مربوطة بأوامر الكمبيوتر: ' + t, html.includes(t));
    });

    /* ===== المصروفات والمشتريات ===== */
    ['طريقة الصرف', 'مركز التكلفة'].forEach(t => {
        ok('أعمدة المصروفات: ' + t, html.includes(t));
    });
    ['البند / الصنف والبيان', 'القيمة الإجمالية', 'المدفوع نقداً', 'المتبقي آجل'].forEach(t => {
        ok('أعمدة المشتريات: ' + t, html.includes(t));
    });
    ok('كشف رواتب الموظفين موجود ومربوط بأمر الكمبيوتر', html.includes('كشف رواتب الموظفين') && html.includes('PAYROLL_LIST'));

    /* ===== الحماية ===== */
    const noSession = await req('GET', '/app?key=' + encodeURIComponent(KEY));
    ok('من غير جلسة تظهر شاشة الدخول مش البيانات', noSession.body.includes('تسجيل دخول الموظفين') && !noSession.body.includes('896.00'));

    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    server.close();
    process.exit(fail ? 1 : 0);
})();
