'use strict';
/*
 * أرقام الويب المشتقّة (lib/webdata.js) — بتتقارن بأرقام الديسكتوب المحسوبة بنفس القواعد.
 * كل حالة هنا مأخوذة من استعلام في الكود على الكمبيوتر ومكتوب فوقها منين بالظبط.
 * التشغيل: node test/webdata.test.js
 */
const assert = require('assert');
const wd = require('../lib/webdata');

let pass = 0, fail = 0;
const ok = (what, cond, detail) => {
    if (cond) { pass++; console.log('PASS  ' + what); }
    else { fail++; console.log('FAIL  ' + what + (detail === undefined ? '' : ' → ' + JSON.stringify(detail))); }
};
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

/* ===== الأستاذ: نفس MainWindow.LoadDashboardMetricsAsync ===== */
// الحسابات: 1110 خزينة، 1111 خزينة فرعية، 1120 عملاء، 4120 عمولة، 5120 مصروف عمولة، 2200 ضريبة
const ACC = [
    [1, '1110', 'الخزينة الرئيسية', 'أصول', 1, 1],
    [2, '1111', 'خزينة فرعية', 'أصول', 1, 1],
    [3, '1120', 'العملاء', 'أصول', 1, 1],
    [4, '4120', 'عمولة الوكالة', 'إيرادات', 1, 1],
    [5, '5120', 'مصروف عمولة مدفوعة', 'مصروفات', 1, 1],
    [6, '2200', 'ضريبة القيمة المضافة', 'التزامات', 1, 1],
];
const ENT = [
    [10, '2026-12-21', 'TX-1', 'فاتورة بيع', 'admin'],
    [11, '2026-12-22', 'TX-2', 'فاتورة بيع', 'admin'],
    [12, '2026-12-22', 'TX-3-CANCELED', 'قيد ملغى', 'admin'],
    [13, '2026-12-22', 'YEAR-OPEN-2026', 'افتتاح سنة', 'admin'],
    [14, '2026-12-22', 'YEAR-CLOSE-2025', 'إقفال سنة', 'admin'],
];
const LIN = [
    // 21/12: بيع 1000 كاش: خزينة 1000 مدين / مبيعات 1000 دائن + عمولة 50
    [100, 10, 1, 1000, 0],
    [101, 10, 4, 0, 50],
    // 22/12: بيع آجل 500: عملاء 500 مدين + عمولة 25 + مصروف 10
    [102, 11, 3, 500, 0],
    [103, 11, 4, 0, 25],
    [104, 11, 5, 10, 0],
    // ملغى: لازم يتجاهل تماماً
    [105, 12, 1, 9999, 0],
    // افتتاح سنة: بيتجاهل في الخزنة والمديونيات
    [106, 13, 1, 7000, 0],
    [107, 13, 3, 3000, 0],
    // قيود الإقفال: بتتجاهل في أرباح اليوم، وبتتحسب في الخزنة زي استعلام اللوحة بالحرف
    // (الاستعلام بيستبعد CANCELED وYEAR-OPEN بس من رصيد الدرج؛ قيد الإقفال الحقيقي ما بيلمسش الخزنة)
    [108, 14, 4, 400, 0],
    [109, 14, 6, 0, 400],
];
const led = wd.computeLedger(ACC, ENT, LIN);
ok('الأستاذ: فيه بيانات', led.hasData);
ok('رصيد الدرج = مدين-دائن على 1110/1111/1112 بلا ملغى وبلا افتتاح سنة', near(led.cash, 1000), led.cash);
ok('ديون السوق = مدين-دائن على 1120% بنفس الاستبعاد', near(led.receivables, 500), led.receivables);
ok('أرباح اليوم 22/12 = عمولة 25 − مصروف 10', near(led.profitOn('2026-12-22'), 15), led.profitOn('2026-12-22'));
ok('أرباح يوم 21/12 = عمولة 50', near(led.profitOn('2026-12-21'), 50), led.profitOn('2026-12-21'));
ok('أرباح اليوم اللي مفيهوش قيود = 0', near(led.profitOn('2026-12-01'), 0));
ok('لا يوجد أستاذ = hasData=false', wd.computeLedger([], [], []).hasData === false);

/* ===== أرصدة العملاء: نفس v_customer_balances_live ===== */
const CUSTOMERS = [
    { Id: 1, Name: 'تاجر أ', OpeningBalance: 200, OpeningBalanceType: 'عليه (مدين)' },
    { Id: 2, Name: 'تاجر ب', OpeningBalance: 300, OpeningBalanceType: 'له (دائن)' },
    { Id: 3, Name: 'عميل نقدي', OpeningBalance: 0, OpeningBalanceType: 'عليه (مدين)' },
];
const SALES = [
    // تاجر أ: فاتورة 1000 + ضريبة 140، مدفوع 400، متبقي 740
    { Id: 1, InvoiceNo: 'S1', Date: '2026-12-20', Customer: 'تاجر أ', Item: 'طماطم', Value: 1000, TaxAmount: 140, PaidAmount: 400, RemainingAmount: 740 },
    // نفس الفاتورة سطر تاني: 500 + 70 ضريبة، مدفوع 0، متبقي 570
    { Id: 2, InvoiceNo: 'S1', Date: '2026-12-20', Customer: 'تاجر أ', Item: 'خيار', Value: 500, TaxAmount: 70, PaidAmount: 0, RemainingAmount: 570 },
    // مرتجع (قيمة سالبة) للتاجر أ
    { Id: 3, InvoiceNo: 'S1R', Date: '2026-12-21', Customer: 'تاجر أ', Item: 'طماطم', Value: -100, TaxAmount: -14, PaidAmount: 0, RemainingAmount: 0, IsReturn: true },
    // العميل النقدي: بيتجاهل في الأرصدة والفواتير الآجلة
    { Id: 4, InvoiceNo: 'S2', Date: '2026-12-21', Customer: 'عميل نقدي', Item: 'طماطم', Value: 300, PaidAmount: 0, RemainingAmount: 300 },
    // تاجر ب: فاتورة 400 كاش
    { Id: 5, InvoiceNo: 'S3', Date: '2026-12-22', Customer: 'تاجر ب', Item: 'خيار', Value: 400, TaxAmount: 0, PaidAmount: 400, RemainingAmount: 0 },
];
const COLS = [
    { Id: 1, ReceiptNo: 'R1', Date: '2026-12-21', Customer: 'تاجر أ', Amount: 500 },
    { Id: 2, ReceiptNo: 'R2', Date: '2026-12-21', Customer: 'عميل نقدي', Amount: 300 },
];
const bal = wd.customerBalances({ customers: CUSTOMERS, sales: SALES, collections: COLS, closedYears: [], logicalDate: '2026-12-22' });
const a = bal.byName.get('تاجر أ');
// 200 افتتاحي + (1000+140+500+70−100−14) مبيعات − (400 مدفوع + 500 تحصيلات) = 896
ok('تاجر أ: الافتتاحي بإشارته + المبيعات بالضريبة − المدفوع والتحصيل', near(a.balance, 896), a);
ok('تاجر أ: إجمالي المبيعات بالضريبة = 1596', near(a.sales, 1596), a.sales);
ok('تاجر أ: المدفوع مع الفواتير = 400', near(a.paid, 400), a.paid);
ok('تاجر أ: التحصيلات = 500', near(a.collections, 500), a.collections);
const b = bal.byName.get('تاجر ب');
ok('تاجر ب: افتتاحي «له (دائن)» بإشارة سالبة + 400 − 400 = −300', near(b.balance, -300), b);
ok('العميل النقدي مش في الأرصدة', bal.byName.has('عميل نقدي') === false);

// بعد إقفال سنة 2025: الحركات قبل 2025-12-31 ما تتحسبش
const closed = wd.customerBalances({
    customers: CUSTOMERS,
    sales: SALES,
    collections: COLS,
    closedYears: [2025],
    logicalDate: '2026-12-22',
});
ok('إقفال سنة 2025: الرصيد بيبدأ من بعد 2025-12-31', near(closed.byName.get('تاجر أ').balance, 896), closed.byName.get('تاجر أ'));

/* ===== أقسام الأرشيف والتسويات (بناء 1.0.0.50) =====
 * نفس معادلة v_customer_balances_live بعد ما الكمبيوتر بقى يرفع archived_sales /
 * archived_collections / settlements. الأرقام محسوبة بالورقة قبل ما تتكتب هنا.
 */
const ARCH_SALES = [
    // فاتورة مؤرشفة: 200 + ضريبة 28، مدفوعة بالكامل 228 → صافي أثرها صفر، لكن بتتحسب بالصيغة
    { Id: 501, InvoiceNo: 'A1', Customer: 'تاجر أ', Date: '2026-05-01', Value: 200, TaxAmount: 28, PaidAmount: 228, RemainingAmount: 0, IsReturn: false, IsCanceled: false },
    // صف مؤرشف ملغى: 999 كانت هتزوّد الرصيد لو ما استبعدناهوش
    { Id: 502, InvoiceNo: 'A2', Customer: 'تاجر أ', Date: '2026-05-02', Value: 999, TaxAmount: 0, PaidAmount: 0, RemainingAmount: 999, IsCanceled: true },
];
const ARCH_COLS = [
    // سند قبض مؤرشف 500 (دائن خالص): كان بيخلي العميل مديون بأكتر من الحقيقة
    { Id: 88, ReceiptNo: '512', Customer: 'تاجر أ', Date: '2026-05-03', Amount: 500, IsCanceled: false },
    // سند مؤرشف ملغى: ما بيتخصمش
    { Id: 89, ReceiptNo: '513', Customer: 'تاجر أ', Date: '2026-05-04', Amount: 700, IsCanceled: true },
];
const SETTLE = [
    // مقاصة على تاجر أ: بتقلل مديونيته 100
    { Id: 12, SettlementNo: 'ST-1', Date: '2026-06-01', CustomerName: 'تاجر أ', SupplierName: 'مورد الخضار', SettlementType: 'contra', Amount: 100 },
    // إشعار مدين على تاجر ب: بيزوّد 50
    { Id: 13, SettlementNo: 'ST-2', Date: '2026-06-02', CustomerName: 'تاجر ب', SupplierName: 'مورد الخضار', SettlementType: 'debit_note', Amount: 50 },
];

const arch = wd.customerBalances({
    customers: CUSTOMERS,
    sales: SALES,
    collections: COLS,
    closedYears: [],
    logicalDate: '2026-12-22',
    archivedSales: ARCH_SALES,
    archivedCollections: ARCH_COLS,
    settlements: SETTLE,
});
// تاجر أ: 896 + (200+28 − 228) − 500 (سند مؤرشف) − 100 (مقاصة) = 296
ok('سند قبض مؤرشف بيقلل الرصيد والصف الملغى ما بيتحسبش', near(arch.byName.get('تاجر أ').balance, 296), arch.byName.get('تاجر أ'));
ok('الفاتورة المؤرشفة: الصافي (قيمة+ضريبة − مدفوع) = صفر', near(arch.byName.get('تاجر أ').archivedSales - arch.byName.get('تاجر أ').archivedPaid, 0), arch.byName.get('تاجر أ'));
ok('السند المؤرشف غير الملغى = 500 والسند الملغى مش محسوب', near(arch.byName.get('تاجر أ').archivedCollections, 500), arch.byName.get('تاجر أ').archivedCollections);
ok('المقاصة بتخصم 100 من رصيد العميل', near(arch.byName.get('تاجر أ').settlements, -100), arch.byName.get('تاجر أ').settlements);
// تاجر ب: −300 + 50 (إشعار مدين) = −250
ok('الإشعار المدين بيزوّد مديونية العميل', near(arch.byName.get('تاجر ب').balance, -250), arch.byName.get('تاجر ب'));
ok('من غير الأرشيف الرصيد القديم زي ما هو (توافق)', near(bal.byName.get('تاجر أ').balance, 896));

// التسوية قبل تاريخ الإقفال بتتدور في الرصيد الافتتاحي: ما تتخصمش تاني
const archCut = wd.customerBalances({
    customers: CUSTOMERS,
    sales: SALES,
    collections: COLS,
    closedYears: [],
    logicalDate: '2026-12-22',
    archivedSales: ARCH_SALES,
    archivedCollections: ARCH_COLS,
    settlements: SETTLE,
    cutoffDate: '2026-07-01',
});
ok('تسوية أقدم من balance_cutoff_date مش بتتحسب', near(archCut.byName.get('تاجر أ').balance, 396), archCut.byName.get('تاجر أ'));
ok('balance_cutoff_date من اللقطة بيغلب آخر سنة مقفولة', wd.balanceCutoff('2025-12-31', [2024], '2026-12-22') === '2025-12-31');
ok('مفيش cutoff في اللقطة: آخر سنة مقفولة', wd.balanceCutoff(null, [2025], '2026-12-22') === '2025-12-31');

// اتجاه مستحق المورد معكوس عمداً: credit_note − و contra/debit_note +
ok('اتجاه المورد: إشعار دائن −100', near(wd.supplierSettlementNet([{ SupplierName: 'مورد الخضار', SettlementType: 'credit_note', Amount: 100 }], 'مورد الخضار'), -100));
ok('اتجاه المورد: مقاصة +100 وإشعار مدين +50', near(wd.supplierSettlementNet(SETTLE, 'مورد الخضار'), 150));

/* ===== الفواتير الآجلة: GetPendingInvoices + تجميع الشاشة ===== */
const pend = wd.pendingInvoices(SALES);
ok('فاتورة آجلة واحدة بالسطرين متجمعة في صف واحد', pend.length === 1, pend.map(p => p.invoiceNo));
ok('المتبقي = 740 + 570', near(pend[0].remaining, 1310), pend[0]);
ok('الإجمالي = 1000+140+500+70', near(pend[0].total, 1710), pend[0].total);
ok('العميل النقدي مش فاتورة آجلة', pend.every(p => p.customer !== 'عميل نقدي'));
ok('الأصناف متجمعة', pend[0].itemsSummary === 'طماطم • خيار', pend[0].itemsSummary);

// حد 0.01 زي الكمبيوتر: نصف قرش ما يبقاش فاتورة آجلة
const tiny = wd.pendingInvoices([{ Id: 9, InvoiceNo: 'X', Date: '2026-12-22', Customer: 'تاجر', Value: 10, PaidAmount: 10, RemainingAmount: 0.005 }]);
ok('المتبقي أقل من قرش = مش آجلة', tiny.length === 0);

/* ===== السيارات المفتوحة: GetDaySummary ===== */
const stock = [
    { LoadKey: 'L1', QtyRemaining: 5, WeightRemaining: 0 },
    { LoadKey: 'L1', QtyRemaining: 0, WeightRemaining: 12 },   // نفس الحمولة
    { LoadKey: 'L2', QtyRemaining: 0, WeightRemaining: 0.005 }, // أقل من الحد
    { LoadKey: 'L3', QtyRemaining: 0, WeightRemaining: 3 },
];
ok('عدد السيارات المفتوحة = حمولات مختلفة فيها بضاعة', wd.openCarsCount(stock) === 2, wd.openCarsCount(stock));

/* ===== مبيعات اليوم ===== */
const day = wd.daySales(SALES, '2026-12-20');
ok('مبيعات 20/12 الصافي = 1500', near(day.net, 1500), day);
ok('إجمالي 20/12 = 1500 والمرتجعات 0', near(day.gross, 1500) && near(day.returns, 0), day);
ok('عدد فواتير 20/12 = 1 (سطرين لنفس الفاتورة)', day.invoices === 1, day.invoices);
const day21 = wd.daySales(SALES, '2026-12-21');
ok('يوم فيه مرتجع: الإجمالي 300 والمرتجعات 100 والصافي 200', near(day21.gross, 300) && near(day21.returns, 100) && near(day21.net, 200), day21);

/* ===== قراءة أقسام المرجعيات من Redis ===== */
(async () => {
    const chunks = [];
    const text = JSON.stringify(ACC);
    const size = Math.ceil(text.length / 3);
    for (let i = 0; i < 3; i++) chunks.push(text.slice(i * size, (i + 1) * size));
    const store = new Map();
    const redis = {
        get: async k => (store.has(k) ? store.get(k) : null),
        set: async (k, v) => { store.set(k, v); return 'OK'; },
    };
    store.set('ref:K:sec:ChartOfAccounts', { parts: 3, version: 'v1' });
    chunks.forEach((c, i) => store.set(`ref:K:ChartOfAccounts:${i}`, 'J' + c));
    const parsed = await wd.readSection(redis, 'K', 'ChartOfAccounts');
    ok('قراءة قسم مقسّم 3 أجزاء وترجيع الصفوف', Array.isArray(parsed) && parsed.length === ACC.length, parsed && parsed.length);

    const fig = await wd.ledgerFigures(redis, 'K');
    ok('أرقام الأستاذ من Redis: مفيش سطور قيود = hasData=false', fig.hasData === false);

    store.set('ref:K:sec:JournalEntries', { parts: 1, version: 'v1' });
    store.set('ref:K:JournalEntries:0', 'J' + JSON.stringify(ENT));
    store.set('ref:K:sec:JournalEntryLines', { parts: 1, version: 'v1' });
    store.set('ref:K:JournalEntryLines:0', 'J' + JSON.stringify(LIN));
    const fig2 = await wd.ledgerFigures(redis, 'K');
    ok('الأستاذ الكامل من Redis: الخزنة 1000', near(fig2.cash, 1000), fig2.cash);
    ok('الأستاذ الكامل من Redis: أرباح اليوم 15', near(fig2.profitOn('2026-12-22'), 15));
    const cached = await wd.ledgerFigures(redis, 'K');
    ok('القراءة التانية من الكاش بترجع نفس الأرقام', near(cached.cash, 1000) && near(cached.profitOn('2026-12-22'), 15));

    /* ===== بروتوكول المقاطع: Version / Chunk / Complete ===== */
    const store2 = new Map();
    const redis2 = {
        get: async k => (store2.has(k) ? store2.get(k) : null),
        set: async (k, v) => { store2.set(k, v); return 'OK'; },
    };
    const c1 = await wd.resolveSection(redis2, 'K2', 'archived_sales', [{ Id: 1 }, { Id: 2 }], { Version: 'v2', Chunk: 1, Complete: false, TotalRows: 3 });
    ok('مقطع أول غير مكتمل: بيعرض اللي وصل وبيقول إنه ناقص', c1.rows.length === 2 && c1.complete === false, c1);
    const c2 = await wd.resolveSection(redis2, 'K2', 'archived_sales', [{ Id: 1 }, { Id: 2 }, { Id: 3 }], { Version: 'v2', Chunk: 2, Complete: true, TotalRows: 3 });
    ok('المقطع الأخير Complete: المخزون بيتبدّل بالمجموعة المجمّعة', c2.complete === true && c2.rows.length === 3, c2.rows.length);
    const c3 = await wd.resolveSection(redis2, 'K2', 'archived_sales', [{ Id: 9 }], { Version: 'v3', Chunk: 1, Complete: false, TotalRows: 5 });
    ok('نسخة جديدة ناقصة: بيستخدم آخر مجموعة كاملة بدل الناقصة', c3.rows.length === 3 && c3.usedLastComplete === true && !c3.rows.some(r => r.Id === 9), c3);
    const c4 = await wd.resolveSection(redis2, 'K2', 'archived_sales', [{ Id: 7 }], null);
    ok('قسم من غير _meta (اتبعث كامل): استبدال مباشر', c4.rows.length === 1 && c4.complete === true, c4);

    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail ? 1 : 0);
})();
