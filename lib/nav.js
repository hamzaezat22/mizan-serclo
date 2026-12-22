'use strict';
/*
 * قائمة أقسام المنظومة على الويب والموبايل — نسخة حرفية من قائمة الديسكتوب الجانبية.
 *
 * المصدر اللي اتنقلت منه: MizanDesktop_audited_v2/Views/MainWindow.xaml، العنصر
 * PnlSidebarButtons: ستة أقسام مرقّمة، وبنودها بالترتيب والأسماء والأيقونات نفسها،
 * ثم قسم «الدفاتر والقوائم المخصصة» اللي بيتولّد من قاعدة البيانات.
 *
 * القاعدة: أي بند في القائمة له نفس الاسم العربي ونفس الترتيب ونفس الأيقونة زي الديسكتوب.
 * لو بند على الديسكتوب مالوش شاشة ويب لسه، البند يفضل ظاهر بنفس الاسم ومعلَّم web:false
 * (بيفتح شاشة «قيد الإنشاء»)، ما بيتشالش من القائمة.
 *
 * الحقول:
 *   tab      معرّف الشاشة على الويب (نفس معرّفات تبويبات الصفحة)
 *   href     بديل: صفحة مستقلة خارج التطبيق (أرشيف الطباعة)
 *   icon     نفس أيقونة الديسكتوب
 *   label    نفس النص العربي بالحرف
 *   tag      نفس Tag الزر على الديسكتوب (للرجوع والتتبّع)
 *   perm     صلاحية المستخدم المطلوبة (SidebarPermissionByTag على الديسكتوب)
 *   lic      بند الترخيص المقابل (نفس الكتالوج المشحون مع السيرفر)
 *   web      false = الشاشة لسه مش مبنية على الويب (تظهر بلافتة قيد الإنشاء)
 */

const SECTIONS = [
    {
        id: 'daily', title: '١) العمل اليومي', open: true,
        items: [
            { tab: 'tab-pos', icon: '🛒', label: 'نقطة البيع وسلة الفواتير', tag: 'POS', perm: 'POS', lic: 'POS', web: true },
            { tab: 'tab-col', icon: '🧾', label: 'سندات ومقبوضات التحصيل', tag: 'Collections', perm: 'Collections', lic: 'Collections', web: true },
            { tab: 'tab-pending', icon: '📄', label: 'الفواتير الآجلة غير المسددة', tag: 'PendingInvoices', perm: 'PendingInvoices', lic: 'PendingInvoices', web: true },
            { tab: 'tab-zeroprice', icon: '⚠️', label: 'الفواتير الصفرية بدون سعر', tag: 'ZeroPriceInvoices', perm: 'ZeroPriceInvoices', lic: 'ZeroPriceInvoices', web: true },
            { tab: 'tab-exp', icon: '💵', label: 'الخزينة والمصروفات والمشتريات', tag: 'Expenses', perm: 'Expenses', lic: 'Expenses', web: true },
        ],
    },
    {
        id: 'master', title: '٢) البيانات الأساسية', open: true,
        items: [
            { tab: 'tab-master', icon: '👥', label: 'البيانات الأساسية (عملاء/موردين/أصناف)', tag: 'MasterData', perm: 'MasterData', lic: 'MasterData', web: true },
            { tab: 'tab-opening', icon: '🏦', label: 'الأرصدة الافتتاحية للعملاء والموردين', tag: 'OpeningBalances', perm: 'MasterData', lic: 'MasterData', web: false },
            { tab: 'tab-debts', icon: '⚠️', label: 'المتأخرات وسقف الائتمان', tag: 'Overdue', perm: 'Overdue', lic: 'Overdue', web: true },
            { tab: 'tab-bank', icon: '🏦', label: 'البنوك والشيكات ومراكز التكلفة', tag: 'BankingAndChecks', perm: 'BankingAndChecks', lic: 'BankingAndChecks', web: true },
        ],
    },
    {
        id: 'vehicles', title: '٣) سيارات الأمانة', open: true,
        items: [
            { tab: 'tab-load', icon: '🚚', label: 'ساحة توريد وتصفية السيارات', tag: 'VehicleSupply', perm: 'VehicleSupply', lic: 'VehicleSupply', web: true },
            { tab: 'tab-loadprofit', icon: '📊', label: 'ربح كل حمولة', tag: 'LoadProfit', perm: 'VehicleSupply', lic: 'VehicleSupply', web: true },
            { tab: 'tab-wb', icon: '⚖️', label: 'ميزان بسكول السيارات', tag: 'Weighbridge', perm: 'Weighbridge', lic: 'Weighbridge', web: true },
        ],
    },
    {
        id: 'reports', title: '٤) التقارير', open: true,
        items: [
            { tab: 'tab-sales-reg', icon: '📑', label: 'المركز المالي وسجل المبيعات والتحصيل', tag: 'SalesRegister', perm: 'SalesRegister', lic: 'SalesRegister', web: true },
            { tab: 'tab-ledger', icon: '📊', label: 'القوائم المالية للمحاسب المالي', tag: 'GeneralLedger', perm: 'GeneralLedger', lic: 'GeneralLedger', web: true },
            { tab: 'tab-ifrs', icon: '📈', label: 'التقارير المالية المعتمدة IFRS', tag: 'IFRS', perm: 'IFRS', lic: 'IFRS', web: true },
            { tab: 'tab-settlements', icon: '🔄', label: 'التسويات المتقدمة والمقاصة وأعمار الديون', tag: 'SettlementsAndAging', perm: 'SettlementsAndAging', lic: 'SettlementsAndAging', web: true },
            { tab: 'tab-profit', icon: '📈', label: 'تحليل الأرباح والنمو والإقفال الدوري', tag: 'AdvancedProfits', perm: 'AdvancedProfits', lic: 'AdvancedProfits', web: true },
            { tab: 'tab-crate', icon: '📦', label: 'حركة الصناديق والرهن', tag: 'Crates', perm: 'Crates', lic: 'Crates', web: true },
        ],
    },
    {
        id: 'admin', title: '٥) الإدارة والرقابة', open: true,
        items: [
            { tab: 'tab-log', icon: '🛡️', label: 'سجل الرقابة وتتبع العمليات', tag: 'AuditLogs', lic: 'AuditLogs', web: true },
            { tab: 'tab-archive', icon: '🗄️', label: 'أرشيف العمليات والقيود المحذوفة', tag: 'Archive', perm: 'Archive', lic: 'Archive', web: true },
            { tab: 'tab-deleted', icon: '🗑️', label: 'سجل المحذوفات (استرجاع البيانات الأساسية)', tag: 'DeletedRecords', lic: 'DeletedRecords', web: true },
            { href: '/archive', icon: '🗂️', label: 'أرشيف الطباعة PDF (كل المطبوعات في ملف واحد)', tag: 'PrintArchive', lic: 'Feature_PrintArchive', web: true },
            { tab: 'tab-variance', icon: '⚖️', label: 'فروق الورديات المعلّقة (قرار المدير العام)', tag: 'ShiftVarianceDecide', perm: 'ShiftVarianceDecide', lic: 'ShiftVarianceDecide', web: true },
        ],
    },
    {
        id: 'settings', title: '٦) الإعدادات', open: false,
        items: [
            { tab: 'tab-settings', icon: '⚙️', label: 'الإعدادات العامة للمنظومة', tag: 'Settings', perm: 'Settings', lic: 'Settings', web: true },
        ],
    },
];

/* قسم الدفاتر المخصصة: على الديسكتوب Expander بيتولّد بنوده من جدول custom_screens. */
const CUSTOM_SECTION = {
    id: 'custom', title: '📑 الدفاتر والقوائم المخصصة',
    createTab: 'tab-settings', // على الويب: إنشاء الدفتر من شاشة الإعدادات (Settings → CustomScreens_Create)
    createLabel: '➕ إنشاء شاشة / دفتر مخصص بالمعادلات',
};

/* شريط الأدوات العلوي على الديسكتوب (MainWindow.xaml: MainHeaderToolbar). */
const TOOLBAR = [
    { action: 'drawer', icon: '☰', label: 'قائمة الأقسام والدفاتر' },
    { tab: 'tab-pos', icon: '', label: 'فاتورة (F1)', key: 'F1', lic: 'POS' },
    { tab: 'tab-exp', icon: '', label: 'تغذية (F8)', key: 'F8', lic: 'Treasury_CashInjection' },
    { tab: 'tab-alerts', icon: '🔔', label: 'الإشعارات', badge: 'alerts', lic: 'Notifications' },
    { tab: 'tab-day', icon: '💬', label: 'تقرير واتساب', lic: 'Reports_DaySummary' },
];

/* قائمة «⚡ عمليات الوردية» زي ما هي على الديسكتوب. */
const SHIFT_MENU = [
    { tab: 'tab-shift', icon: '🔄', label: 'تبديل مستخدم / وردية', lic: 'Shift_OpenClose' },
    { tab: 'tab-shift', icon: '🏁', label: 'تقفيل الوردية الحالية', lic: 'Shift_OpenClose' },
    { action: 'freeze', icon: '🔒', label: 'تجميد وإغلاق اليومية', lic: 'Day_Freeze' },
    { action: 'catchup', icon: '⏭️', label: 'ترحيل اليومية إلى اليوم', lic: 'Day_Reopen' },
    { action: 'logout', icon: '🚪', label: 'تسجيل الخروج' },
];

/* شاشات الديسكتوب اللي بتتفتح من جوه شاشة تانية (مش من القائمة الجانبية).
   الويب بيفتحها بنفس الطريق: زرار جوه الشاشة الأم. القايمة دي بتوثّق الطريق
   وبنتحقق منها في الاختبار إن كل تبويب على الويب له مدخل. */
const NESTED = {
    'tab-statement': { parent: 'tab-master', label: '📑 كشف حساب موحد (عميل/مورد)' },
    'tab-stock': { parent: 'tab-load', label: '📦 جرد بضاعة الأرضية' },
    'tab-settle': { parent: 'tab-load', label: '🚛 تصفية سيارات الأمانة' },
    'tab-pur': { parent: 'tab-exp', label: '📥 فواتير المشتريات' },
    'tab-treasury': { parent: 'tab-dash', label: '💰 عرض حركة الخزينة' },
    'tab-payments': { parent: 'tab-treasury', label: '🧾 المدفوعات' },
    'tab-shifthist': { parent: 'tab-shift', label: '🗂️ أرشيف الورديات' },
    'tab-dashprofits': { parent: 'tab-settings', label: '📈 أرباح لوحة المعلومات' },
    'tab-key': { parent: 'tab-settings', label: '🔑 كود الوكالة والاقتران' },
    'tab-shop': { parent: 'tab-settings', label: '🧾 ضريبة القيمة المضافة' },
    'tab-eta': { parent: 'tab-settings', label: '🧾 الفاتورة الإلكترونية' },
    'tab-printer': { parent: 'tab-settings', label: '🖨️ إعدادات الطابعات' },
    'tab-postingrules': { parent: 'tab-settings', label: '🧩 قواعد الترحيل' },
    'tab-ai': { parent: 'tab-settings', label: '🤖 استوديو الذكاء الاصطناعي' },
    'tab-customscreens': { parent: 'tab-settings', label: '📑 الدفاتر والقوائم المخصصة' },
};

const allItems = () => SECTIONS.reduce((acc, s) => acc.concat(s.items.map(it => Object.assign({ section: s.id }, it))), []);

const itemForTab = (tab) => allItems().find(it => it.tab === tab) || null;

const itemForTag = (tag) => allItems().find(it => it.tag === tag) || null;

/** مفاتيح الترخيص اللي بتقفل شاشات القائمة (بنود الصفحات، مش الأزرار). */
const pageLicences = () => Array.from(new Set(allItems().map(it => it.lic).filter(Boolean)));

/** كل التبويبات اللي ليها مدخل: من القائمة أو من جوه شاشة أم. */
const reachableTabs = () => {
    const fromNav = allItems().map(it => it.tab).filter(Boolean);
    return Array.from(new Set(fromNav.concat(Object.keys(NESTED))));
};

module.exports = { SECTIONS, CUSTOM_SECTION, TOOLBAR, SHIFT_MENU, NESTED, allItems, itemForTab, itemForTag, pageLicences, reachableTabs };
