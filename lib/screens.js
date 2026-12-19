'use strict';
/*
 * سجل الشاشات: مصدر واحد لكل كيان في السحابة، يخدم الويب والموبايل مع بعض.
 * كل مدخل بيقول: الكيان ده من فين (لقطة أو مرجعيات)، اسم الجدول، العنوان العربي،
 * أعمدة القايمة بالترتيب والنوع، حقول التفاصيل، الفلاتر، والصلاحية المطلوبة.
 *
 * قاعدة صاحب العمل: أي جدول في اللقطة لازم يكون له مدخل هنا أو مستبعد صريح في EXCLUDED.
 * الاختبار screens.test.js بيفشل لو فيه جدول منسي — مش بيسيبها للذاكرة.
 */

// أنواع الأعمدة: text | money | date | number | bool | ltr (أرقام لاتينية: أرقام فواتير وأكواد)
// narrow=true يعني عمود ثانوي: بيتشال على شاشة ضيقة (موبايل/آيفون) ويفضل في العرض الواسع.
const col = (field, label, type = 'text', narrow = false) => ({ field, label, type, narrow });

const SCREENS = [
    // ===== لقطة الوكالة (SNAPSHOT_ARRAY في sync.js) =====
    {
        key: 'invoices', source: 'snapshot', table: 'recent_sales', title: 'فواتير البيع',
        columns: [col('InvoiceNo', 'رقم الفاتورة', 'ltr'), col('Date', 'التاريخ', 'date'), col('Customer', 'العميل'),
            col('GrandTotal', 'الإجمالي', 'money'), col('PaidAmount', 'المدفوع', 'money'),
            col('RemainingAmount', 'المتبقي', 'money'), col('PaymentMethod', 'طريقة الدفع', 'text', true), col('CreatedBy', 'بواسطة', 'text', true)],
        filters: ['date', 'customer', 'paymentMethod'], sort: { field: 'Date', dir: 'desc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
        // الفاتورة في القاعدة مش صف واحد: كل سطر صنف صف في transactions بنفس رقم الفاتورة.
        // فعارض المستند بيجمعهم: رأس من أول صف + سطور كلها + إجمالي السطور.
        document: { keyField: 'InvoiceNo', lineColumns: [
            { field: 'Item', label: 'الصنف' }, { field: 'Qty', label: 'الكمية', type: 'number' },
            { field: 'Price', label: 'السعر', type: 'money' }, { field: 'Value', label: 'القيمة', type: 'money' }] },
    },
    {
        key: 'collections', source: 'snapshot', table: 'collections', title: 'التحصيلات',
        columns: [col('ReceiptNo', 'رقم السند', 'ltr'), col('Date', 'التاريخ', 'date'), col('Customer', 'العميل'),
            col('Amount', 'المبلغ', 'money'), col('PaymentMethod', 'طريقة الدفع', 'text', true), col('CreatedBy', 'بواسطة', 'text', true)],
        filters: ['date', 'customer', 'paymentMethod'], sort: { field: 'Date', dir: 'desc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
    },
    {
        key: 'expenses', source: 'snapshot', table: 'expenses', title: 'المصروفات',
        columns: [col('Date', 'التاريخ', 'date'), col('Category', 'البند'), col('Description', 'البيان'),
            col('Amount', 'المبلغ', 'money'), col('CreatedBy', 'بواسطة')],
        filters: ['date', 'category'], sort: { field: 'Date', dir: 'desc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
    },
    {
        key: 'purchases', source: 'snapshot', table: 'purchases', title: 'المشتريات',
        columns: [col('InvoiceNo', 'رقم الفاتورة', 'ltr'), col('Date', 'التاريخ', 'date'), col('Supplier', 'المورد'),
            col('GrandTotal', 'الإجمالي', 'money'), col('PaidAmount', 'المدفوع', 'money'), col('CreatedBy', 'بواسطة')],
        filters: ['date', 'supplier'], sort: { field: 'Date', dir: 'desc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
        document: { keyField: 'InvoiceNo', lineColumns: [
            { field: 'Item', label: 'الصنف' }, { field: 'Qty', label: 'الكمية', type: 'number' },
            { field: 'Price', label: 'السعر', type: 'money' }, { field: 'Value', label: 'القيمة', type: 'money' }] },
    },
    {
        key: 'crates', source: 'snapshot', table: 'crates', title: 'حركة الأقفاص',
        columns: [col('Date', 'التاريخ', 'date'), col('Customer', 'العميل'), col('CrateType', 'نوع القفص'),
            col('Quantity', 'العدد', 'number'), col('Price', 'السعر', 'money'), col('CreatedBy', 'بواسطة')],
        filters: ['date', 'customer'], sort: { field: 'Date', dir: 'desc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
    },
    {
        key: 'weighbridge', source: 'snapshot', table: 'weighbridge_tickets', title: 'ميزان البسكول',
        columns: [col('Date', 'التاريخ', 'date'), col('TicketNo', 'رقم التذكرة', 'ltr'), col('Plate', 'السيارة'),
            col('NetWeight', 'الصافي', 'number'), col('FeeAmount', 'الرسم', 'money')],
        filters: ['date'], sort: { field: 'Date', dir: 'desc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
    },
    {
        key: 'customers', source: 'snapshot', table: 'customers', title: 'العملاء',
        columns: [col('Code', 'الكود', 'ltr'), col('Name', 'الاسم'), col('Phone', 'التليفون', 'ltr'),
            col('CreditLimit', 'حد الائتمان', 'money'), col('IsActive', 'نشط', 'bool')],
        filters: ['search'], sort: { field: 'Name', dir: 'asc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
    },
    {
        key: 'suppliers', source: 'snapshot', table: 'suppliers', title: 'الموردون',
        columns: [col('Code', 'الكود', 'ltr'), col('Name', 'الاسم'), col('Phone', 'التليفون', 'ltr'), col('IsActive', 'نشط', 'bool')],
        filters: ['search'], sort: { field: 'Name', dir: 'asc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
    },
    {
        key: 'items', source: 'snapshot', table: 'items', title: 'الأصناف',
        columns: [col('Code', 'الكود', 'ltr'), col('Name', 'الاسم'), col('DefaultPrice', 'السعر الافتراضي', 'money'),
            col('Unit', 'الوحدة'), col('IsActive', 'نشط', 'bool')],
        filters: ['search'], sort: { field: 'Name', dir: 'asc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
    },
    {
        key: 'loads', source: 'snapshot', table: 'loads', title: 'الحمولات',
        columns: [col('Date', 'التاريخ', 'date'), col('Vehicle', 'السيارة'), col('Driver', 'السائق'),
            col('TotalCost', 'التكلفة', 'money'), col('Status', 'الحالة')],
        filters: ['date'], sort: { field: 'Date', dir: 'desc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
    },
    {
        key: 'crate_types', source: 'snapshot', table: 'crate_types', title: 'أنواع الأقفاص',
        columns: [col('Name', 'الاسم'), col('PurchasePrice', 'سعر الشراء', 'money'), col('IsActive', 'نشط', 'bool')],
        filters: ['search'], sort: { field: 'Name', dir: 'asc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
    },

    // ===== مرجعيات السحابة (REF_SECTIONS في sync.js) =====
    {
        key: 'users', source: 'ref', table: 'Users', title: 'المستخدمون',
        columns: [col('Username', 'اسم الدخول', 'ltr'), col('FullName', 'الاسم'), col('Role', 'الدور'), col('IsActive', 'نشط', 'bool')],
        filters: ['search'], sort: { field: 'FullName', dir: 'asc' }, roles: ['admin'],
    },
    {
        key: 'chart-of-accounts', source: 'ref', table: 'ChartOfAccounts', title: 'دليل الحسابات',
        columns: [col('AccountCode', 'الكود', 'ltr'), col('AccountName', 'اسم الحساب'), col('AccountType', 'النوع'), col('IsActive', 'نشط', 'bool')],
        filters: ['search'], sort: { field: 'AccountCode', dir: 'asc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
    },
    {
        key: 'journal-entries', source: 'ref', table: 'JournalEntries', title: 'القيود اليومية',
        columns: [col('EntryDate', 'التاريخ', 'date'), col('ReferenceNumber', 'المرجع', 'ltr'), col('Description', 'البيان'),
            col('CreatedBy', 'بواسطة')],
        filters: ['date'], sort: { field: 'EntryDate', dir: 'desc' }, roles: ['admin', 'manager', 'accountant'],
        detailFrom: 'JournalEntryLines', detailKey: 'EntryId',
    },
    {
        key: 'journal-lines', source: 'ref', table: 'JournalEntryLines', title: 'سطور القيود',
        columns: [col('EntryId', 'القيد', 'ltr'), col('AccountCode', 'الحساب', 'ltr'), col('DebitAmount', 'مدين', 'money'),
            col('CreditAmount', 'دائن', 'money'), col('Description', 'البيان')],
        filters: [], sort: { field: 'EntryId', dir: 'desc' }, roles: ['admin', 'manager', 'accountant'],
    },
    {
        key: 'closed-fiscal-years', source: 'ref', table: 'ClosedFiscalYears', title: 'السنوات المقفلة',
        columns: [col('Year', 'السنة', 'ltr')], filters: [], sort: { field: 'Year', dir: 'desc' },
        roles: ['admin', 'manager', 'accountant'],
    },
    {
        key: 'custom-screens', source: 'ref', table: 'CustomScreens', title: 'الدفاتر المخصصة',
        columns: [col('ScreenName', 'اسم الشاشة'), col('FormulaType', 'نوع المعادلة'), col('AffectCash', 'تأثر الخزينة', 'bool')],
        filters: ['search'], sort: { field: 'ScreenName', dir: 'asc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
    },
    {
        key: 'custom-screen-records', source: 'ref', table: 'CustomScreenRecords', title: 'حركات الدفاتر المخصصة',
        columns: [col('Date', 'التاريخ', 'date'), col('ScreenId', 'الشاشة', 'ltr'), col('PartyName', 'الطرف'),
            col('Description', 'البيان'), col('Amount', 'المبلغ', 'money'), col('CreatedBy', 'بواسطة')],
        filters: ['date'], sort: { field: 'Date', dir: 'desc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
    },
    {
        key: 'scale-devices', source: 'ref', table: 'ScaleDevices', title: 'قنوات الموازين',
        columns: [col('Name', 'الاسم'), col('Port', 'المنفذ', 'ltr'), col('IsActive', 'نشط', 'bool')],
        filters: ['search'], sort: { field: 'Name', dir: 'asc' }, roles: ['admin', 'manager'],
    },
    {
        key: 'open-shifts', source: 'ref', table: 'OpenShifts', title: 'الورديات المفتوحة',
        columns: [col('OpenTime', 'الفتح', 'date'), col('UserName', 'المستخدم'), col('OpeningBalance', 'رصيد البداية', 'money')],
        filters: [], sort: { field: 'OpenTime', dir: 'desc' }, roles: ['admin', 'manager', 'accountant'],
    },
    {
        key: 'settings', source: 'ref', table: 'Settings', title: 'الإعدادات',
        columns: [col('Key', 'المفتاح', 'ltr'), col('Value', 'القيمة')],
        filters: ['search'], sort: { field: 'Key', dir: 'asc' }, roles: ['admin'], sensitive: true,
    },
    {
        key: 'bank-accounts', source: 'ref', table: 'BankAccounts', title: 'الحسابات البنكية',
        columns: [col('BankName', 'البنك'), col('AccountNumber', 'رقم الحساب', 'ltr'), col('Balance', 'الرصيد', 'money')],
        filters: ['search'], sort: { field: 'BankName', dir: 'asc' }, roles: ['admin', 'manager', 'accountant'],
    },
    {
        key: 'checks', source: 'ref', table: 'Checks', title: 'الشيكات',
        columns: [col('CheckNo', 'رقم الشيك', 'ltr'), col('DueDate', 'تاريخ الاستحقاق', 'date'), col('Party', 'الطرف'),
            col('Amount', 'المبلغ', 'money'), col('Status', 'الحالة')],
        filters: ['date', 'status'], sort: { field: 'DueDate', dir: 'desc' }, roles: ['admin', 'manager', 'accountant'],
    },
    {
        key: 'cost-centers', source: 'ref', table: 'CostCenters', title: 'مراكز التكلفة',
        columns: [col('Name', 'الاسم'), col('IsActive', 'نشط', 'bool')],
        filters: ['search'], sort: { field: 'Name', dir: 'asc' }, roles: ['admin', 'manager', 'accountant', 'viewer'],
    },
];

/*
 * أقسام موجودة في السحابة ومستبعدة من الشاشات العامة — بسبب مكتوب، مش نسيان.
 * أي قسم جديد لازم يتحط هنا بسبب أو في SCREENS، وإلا الاختبار بيفشل.
 */
const EXCLUDED = [
    { table: 'DeviceKeys', source: 'ref', reason: 'بصمات مفاتيح الأجهزة — داخلية للسيرفر ولا تُخدَم لأي عميل (REF_UPLOAD_ONLY).' },
    { table: 'JournalEntryLines', source: 'ref', reason: 'مش مستبعدة — بتتعرض جوه تفاصيل القيد (detailFrom)، والقايمة المستقلة للتدقيق بس.' },
];

const byKey = new Map(SCREENS.map(s => [s.key, s]));
const byTable = new Map(SCREENS.map(s => [String(s.table).toLowerCase(), s]));

const getScreen = key => byKey.get(String(key || '')) || null;
const getScreenByTable = table => byTable.get(String(table || '').toLowerCase()) || null;
const covered = table => !!getScreenByTable(table) || EXCLUDED.some(e => String(e.table).toLowerCase() === String(table).toLowerCase());

module.exports = { SCREENS, EXCLUDED, getScreen, getScreenByTable, covered };
