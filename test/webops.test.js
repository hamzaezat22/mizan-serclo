'use strict';
/*
 * اختبار جسر بوابة الويب على قناة الأوامر (ops) على السيرفر الحقيقي (api/index.js) بدون Vercel وبدون Redis حقيقي.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/webops.test.js
 *
 * اللي بيتقاس هنا:
 *  1) ترجمة أزرار الويب إلى أسماء أوامر موجودة فقط (lib/webops) — مفيش أمر مخترع.
 *  2) توكن أوامر الويب: نفس نوع توكن الهاتف (t='ops')، مربوط بالمستخدم والوكالة.
 *  3) الكتابة في نفس طابور الهاتف (opsq) — ولا سطر في orders_queue القديم.
 *  4) نفس الصلاحيات (جلسة + توكن لنفس المستخدم) ونفس منع التكرار (OpId = client_id).
 *  5) المسار القديم /api/web/create-action بقى يمر من نفس الجسر، مش طابور تاني.
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.OPS_INFLIGHT_MS = process.env.OPS_INFLIGHT_MS || '1000';

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');
const webops = require('../lib/webops');

const A_KEY = 'AGENCY-A-KEY';
const B_KEY = 'AGENCY-B-KEY';

const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

// أسماء الأوامر المسجَّلة فعلاً في Parity3_OpHandler (الملفات Parity3_OpHandler.*.cs).
// القايمة دي بتقفل الباب على أي أمر مخترع في جسر الويب.
const DESKTOP_OPS = new Set([
    'sale.add', 'sales.deleteInvoice', 'purchase.add', 'collection.add', 'collection.delete',
    'expense.save', 'expense.delete', 'crate.add', 'weighbridge.add', 'vehicle.add',
    'vehicle.payFreight', 'invoice.editFull', 'consignment.payDue',
    'master.customer.save', 'master.supplier.save',
    // الوردية: shift.open و shift.close مسجّلين كأوامر، و shift.summary مسجّل كاستعلام (RegisterQuery)
    'shift.open', 'shift.close', 'shift.summary',
    // ضريبة القيمة المضافة: shop.vat.set أمر حفظ، و shop.vat.get استعلام (RegisterQuery)
    'shop.vat.set', 'shop.vat.get',
    // كشوف الحساب وقوايم الأطراف: استعلامات مسجَّلة في Parity3_OpHandler.MasterData.cs
    // (master.statement.unified:108، master.statement.customer:115، master.customer.list:22، master.supplier.list:77)
    'master.statement.unified', 'master.statement.customer', 'master.customer.list', 'master.supplier.list',
    // شاشات الويب الجديدة: استعلامات مسجَّلة في Parity3_OpHandler.WebView3.cs
    'settlements.aging.list', 'settings.summary.get', 'ai.status.get', 'dashboard.profits.get',
    'notifications.list', 'postingRules.list', 'employees.list', 'banking.accounts.list',
    'zeroPrice.editLine',
    // شاشات الويب للعرض: استعلامات مسجَّلة في Parity3_OpHandler.WebView.cs
    'reports.trialBalance.get', 'reports.ifrs.get', 'deleted.list',
    'reports.zeroPrice.list', 'reports.shiftHistory.list', 'shift.variance.list', 'archive.list', 'settings.eta.get',
    // ملخص اليومية: استعلام مسجَّل في Parity3_OpHandler.DaySummary.cs
    'reports.daySummary.get',
    // ربح السيارات: استعلام مسجَّل في Parity3_OpHandler.LoadProfit.cs
    'vehicle.loadProfit.list',
    // ===== شاشات البيانات الأساسية والأمانة والإقفال والمستخدمين والأرشيف =====
    // كل أمر هنا اتقرأ من ملف التسجيل على الكمبيوتر بنفس السطر المكتوب جانبه:
    'master.item.save',        // Parity3_OpHandler.MasterData.cs:313
    'master.toggleActive',     // Parity3_OpHandler.MasterData.cs:380
    'master.delete',           // Parity3_OpHandler.MasterData.cs:413
    'master.grade.add',        // Parity3_OpHandler.MasterData.cs:456
    'master.grade.delete',     // Parity3_OpHandler.MasterData.cs:463
    'master.crate.save',       // Parity3_OpHandler.MasterData.cs:472
    'master.crate.delete',     // Parity3_OpHandler.MasterData.cs:489
    'master.import',           // Parity3_OpHandler.MasterData.cs:498
    'master.grade.list',       // Parity3_OpHandler.MasterData.cs:104 (RegisterQuery)
    'master.crate.list',       // Parity3_OpHandler.MasterData.cs:106 (RegisterQuery)
    'master.importTemplate',   // Parity3_OpHandler.GapRound2.cs:35 (RegisterQuery)
    'vehicle.delete',          // Parity3_OpHandler.Parity1.cs:393
    'cash.inject',             // Parity3_OpHandler.Batch11.cs:91
    'deleted.restore',         // البوابة فتحته؛ التسجيل على الكمبيوتر في نسخة النشر (الموبايل بيستخدمه)
    'fiscal.years',            // Parity3_OpHandler.Closing.cs:41 (RegisterQuery)
    'fiscal.closeMonth',       // Parity3_OpHandler.Closing.cs:78
    'fiscal.closeYear',        // Parity3_OpHandler.Closing.cs:86
    'fiscal.reopen',           // Parity3_OpHandler.Closing.cs:117
    'day.close',               // Parity3_OpHandler.Group2.cs:302
    'day.reopen',              // Parity3_OpHandler.Group2.cs:259
    'user.list',               // Parity3_OpHandler.Parity5.cs:410 (RegisterQuery)
    'user.save',               // Parity3_OpHandler.Parity5.cs:433
    'user.setActive',          // Parity3_OpHandler.Parity5.cs:517
    'user.delete',             // Parity3_OpHandler.Parity5.cs:528
    'archive.restoreInvoice',  // Parity3_OpHandler.Group2.cs:204
    'archive.restoreLoad',     // Parity3_OpHandler.Group2.cs:209
    'archive.restoreCollection', // Parity3_OpHandler.Group2.cs:214
    'archive.restoreExpense',  // Parity3_OpHandler.Group2.cs:219
    'backup.runArchive',       // Parity3_OpHandler.Group2.cs:247
    'bank.list',               // Parity3_OpHandler.Banking.cs:15 (RegisterQuery)
    'check.list',              // Parity3_OpHandler.Banking.cs:31 (RegisterQuery)
    'costCenter.list',         // Parity3_OpHandler.Banking.cs:50 (RegisterQuery)
    'bank.add',                // Parity3_OpHandler.Banking.cs:52
    'costCenter.add',          // Parity3_OpHandler.Banking.cs:167
    'employee.list'            // Parity3_OpHandler.Parity5.cs:230 (RegisterQuery)
]);

const USERS_A = [
    { Id: 7, Username: 'ali', FullName: 'علي المحاسب', Role: 'accountant', IsActive: true, PasswordHash: pbkdf2('sirr-123'), ServerPermissions: 'POS_SaveInvoice,Collections_Add,Expenses_Add,Purchases_Add,Master_Customers_Edit,Master_Suppliers_Add,Vehicles_Add,Vehicles_Settle' },
    { Id: 9, Username: 'mona', FullName: 'منى الكاشير', Role: 'cashier', IsActive: true, PasswordHash: pbkdf2('sirr-456'), ServerPermissions: '' },
    { Id: 11, Username: 'shifto', FullName: 'سامي الوردية', Role: 'cashier', IsActive: true, PasswordHash: pbkdf2('sirr-789'), ServerPermissions: 'Shift_OpenClose' }
];

function seed() {
    __store.clear();
    __store.set(`keyidx:${A_KEY}`, 'owner-a');
__store.set(`terms_accepted:${A_KEY}`, '1'); // الشروط مقبولة قبل الاختبار
    __store.set(`agency:${A_KEY}`, { agency_name: 'وكالة أ', users: USERS_A });
    __store.set(`keyidx:${B_KEY}`, 'owner-b');
    __store.set(`agency:${B_KEY}`, { agency_name: 'وكالة ب', users: [] });
}

let server;
let base;

function call(method, p, body, headers) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const req = http.request(base + p, {
            method,
            headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}, data ? { 'Content-Length': Buffer.byteLength(data) } : {})
        }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(s); } catch { /* نص */ }
                resolve({ status: res.statusCode, json, text: s });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

let pass = 0;
let fail = 0;
const out = [];
function check(name, cond, detail) {
    if (cond) { pass++; out.push(`PASS  ${name}`); }
    else { fail++; out.push(`FAIL  ${name}${detail !== undefined ? '  <- ' + JSON.stringify(detail) : ''}`); }
}

const opsHash = key => __store.get(`opsq:${key}`);
const opsList = key => __store.get(`opsq:order:${key}`) || [];

function unitTests() {
    let m = webops.mapAction('SALE_INVOICE', {
        Customer: 'تاجر', PaymentMethod: 'نقدي (كاش)', PaidAmount: 100,
        Items: [{ Item: 'طماطم', Supplier: 'مورد', Qty: 5, Weight: 100, Price: 10, Discount: 0, Value: 1000 }]
    });
    check('map SALE_INVOICE -> sale.add', m.opType === 'sale.add', m);
    check('map SALE_INVOICE: العميل والمدفوع', m.payload.customer === 'تاجر' && m.payload.paidAmount === 100, m.payload);
    check('map SALE_INVOICE: السطر بلا حقول ويب زايدة', m.payload.items.length === 1 && m.payload.items[0].item === 'طماطم' && m.payload.items[0].value === undefined, m.payload.items);

    m = webops.mapAction('SALE_INVOICE', { Items: [{ Item: 'طماطم', Weight: 1, Price: 1 }] });
    check('map SALE_INVOICE بلا عميل -> رفض', !!m.error, m);

    m = webops.mapAction('LOAD_SUPPLY', { Supplier: 'مورد', Vehicle: 'س1', Freight: 200, Commission: 10, Items: [{ Item: 'طماطم', QtyIn: 10, WeightIn: 200 }] });
    check('map LOAD_SUPPLY -> vehicle.add', m.opType === 'vehicle.add', m);
    check('map LOAD_SUPPLY: QtyIn -> qty', m.payload.items[0].qty === 10 && m.payload.items[0].weight === 200, m.payload.items);
    check('map LOAD_SUPPLY: النولون ما بيتصرفش من الخزينة (payFreightNow=false)', m.payload.payFreightNow === false, m.payload);

    m = webops.mapAction('COLLECTION', { Customer: 'تاجر', Amount: 300, PaymentMethod: 'نقدي (كاش)' });
    check('map COLLECTION -> collection.add', m.opType === 'collection.add' && m.payload.amount === 300, m);

    m = webops.mapAction('COLLECTION', { Customer: 'تاجر', Amount: 0 });
    check('map COLLECTION بمبلغ صفر -> رفض', !!m.error, m);

    m = webops.mapAction('EXPENSE', { Category: 'نثريات', Description: 'شاي', Amount: 50 });
    check('map EXPENSE -> expense.save', m.opType === 'expense.save' && m.payload.amount === 50, m);

    m = webops.mapAction('PURCHASE', { Supplier: 'مورد', Item: 'طماطم', Qty: 5, Price: 0, Value: 500, PaidAmount: 500 });
    check('map PURCHASE بلا سعر وحدة -> رفض (الأمر بيحسب الإجمالي على الكمبيوتر)', !!m.error, m);

    m = webops.mapAction('PURCHASE', { Supplier: 'مورد', Item: 'طماطم', Qty: 5, Price: 100, PaidAmount: 500 });
    check('map PURCHASE -> purchase.add', m.opType === 'purchase.add' && m.payload.price === 100 && m.payload.qty === 5, m);

    m = webops.mapAction('CRATE_RETURN', { Customer: 'تاجر', Qty: 3, Price: 70, IsCashCollected: true });
    check('map CRATE_RETURN -> crate.add استرجاع', m.opType === 'crate.add' && m.payload.kind === 'استرجاع' && m.payload.cashSettled === true, m);

    m = webops.mapAction('CRATE_DELIVERY', { Customer: 'تاجر', Qty: 3, Price: 70 });
    check('map CRATE_DELIVERY -> crate.add تسليم', m.opType === 'crate.add' && m.payload.kind === 'تسليم' && m.payload.cashSettled === false, m);

    m = webops.mapAction('WEIGHBRIDGE_TICKET', { Vehicle: 'س1', Supplier: 'مورد', Item: 'طماطم', GrossWeight: 100, TareWeight: 40 });
    check('map WEIGHBRIDGE_TICKET -> weighbridge.add', m.opType === 'weighbridge.add' && m.payload.grossWeight === 100, m);

    m = webops.mapAction('WEIGHBRIDGE_TICKET', { Vehicle: 'س1', Supplier: 'مورد', Item: 'طماطم', GrossWeight: 40, TareWeight: 40 });
    check('map WEIGHBRIDGE_TICKET بوزن قائم <= فارغ -> رفض', !!m.error, m);

    m = webops.mapAction('EDIT_INVOICE', {
        InvoiceNo: '1001', Customer: 'تاجر', PaymentMethod: 'نقدي (كاش)', PaidAmount: 900,
        Items: [{ Item: 'طماطم', Qty: 10, Weight: 0, Price: 100, Discount: 100, Value: 900 }]
    });
    check('map EDIT_INVOICE -> invoice.editFull', m.opType === 'invoice.editFull', m);
    check('map EDIT_INVOICE: وزن صفر -> الأساس العدد زي الشاشة', m.payload.items[0].isByCrate === false && m.payload.items[0].grossWeight === 0, m.payload.items[0]);
    check('map EDIT_INVOICE: بلا تاريخ جديد (الأمر بيحفظ على التاريخ الأصلي)', m.payload.date === undefined, m.payload);

    // فاتورة مبيعة بالصندوق (الوزن موجود لكن القيمة = عدد × سعر): لو الاستنتاج غلط،
    // الكمبيوتر هيحسب بالوزن ويطلع مبلغ مختلف عن اللي الشاشة عرضته.
    m = webops.mapAction('EDIT_INVOICE', {
        InvoiceNo: '1003', Customer: 'تاجر',
        Items: [{ Item: 'طماطم', Qty: 5, Weight: 100, Price: 10, Discount: 0, Value: 50 }]
    });
    check('map EDIT_INVOICE: مبيعة بالصندوق -> isByCrate = true', m.payload.items[0].isByCrate === true, m.payload.items[0]);

    m = webops.mapAction('EDIT_INVOICE', {
        InvoiceNo: '1002', Customer: 'تاجر',
        Items: [{ Item: 'طماطم', Qty: 10, Weight: 100, Price: 10, Discount: 0, Value: 1000 }]
    });
    check('map EDIT_INVOICE: وزن > 0 -> محسوب بالوزن', m.payload.items[0].isByCrate === false, m.payload.items[0]);

    m = webops.mapAction('SETTLE_VEHICLE', { LoadKey: 'مورد | س1 | 2026-12-05', NetDue: 500, confirmDeficit: false });
    check('map SETTLE_VEHICLE -> consignment.payDue', m.opType === 'consignment.payDue' && m.payload.loadKey === 'مورد | س1 | 2026-12-05', m);
    check('map SETTLE_VEHICLE: أرقام الشاشة مش بتتبعت (الكمبيوتر بيحسب)', m.payload.netDue === undefined && m.payload.net === undefined, m.payload);

    m = webops.mapAction('ADD_CUSTOMER', { Name: 'عميل جديد', Phone: '0100', CreditLimit: 5000 });
    check('map ADD_CUSTOMER -> master.customer.save', m.opType === 'master.customer.save' && m.payload.creditLimit === 5000, m);

    m = webops.mapAction('ADD_SUPPLIER', { Name: 'مورد جديد', DefaultCommission: 7 });
    check('map ADD_SUPPLIER -> master.supplier.save', m.opType === 'master.supplier.save' && m.payload.commission === 7, m);
    check('map ADD_SUPPLIER: التأكيد مش مضبوط من غير المستخدم', m.payload.commissionConfirmed === false, m.payload);

    m = webops.mapAction('DELETE_INVOICE', { InvoiceNo: '1001', deletePassword: '1234' });
    check('map DELETE_INVOICE -> sales.deleteInvoice بكلمة سر الحذف', m.opType === 'sales.deleteInvoice' && m.payload.deletePassword === '1234', m);

    m = webops.mapAction('DELETE_COLLECTION', { ReceiptNo: 'REC-1' });
    check('map DELETE_COLLECTION بلا معرّف الكمبيوتر -> رفض صريح', !!m.error, m);

    m = webops.mapAction('DELETE_EXPENSE', { Id: 12, deletePassword: 'x' });
    check('map DELETE_EXPENSE -> expense.delete', m.opType === 'expense.delete' && m.payload.id === 12, m);

    m = webops.mapAction('SHIFT_OPEN', { OpeningCash: 500 });
    check('map SHIFT_OPEN -> shift.open', m.opType === 'shift.open' && m.payload.openingCash === 500, m);
    check('map SHIFT_OPEN: الدرج الافتراضي', m.payload.drawerName === 'الدرج الرئيسي', m.payload);

    m = webops.mapAction('SHIFT_OPEN', { OpeningCash: 250, DrawerName: 'درج 2' });
    check('map SHIFT_OPEN: اسم الدرج بيتبعت', m.payload.drawerName === 'درج 2', m.payload);

    m = webops.mapAction('SHIFT_SUMMARY', {});
    check('map SHIFT_SUMMARY -> shift.summary', m.opType === 'shift.summary' && m.payload.drawerName === 'الدرج الرئيسي', m);

    m = webops.mapAction('SHIFT_CLOSE', { DrawerName: 'درج 2', ActualCash: 1234.5, Notes: 'تم', DeficitOption: 'employee' });
    check('map SHIFT_CLOSE -> shift.close', m.opType === 'shift.close' && m.payload.actualCash === 1234.5, m);
    check('map SHIFT_CLOSE: العجز على الكاشير زي ما اختار المستخدم', m.payload.deficitOption === 'employee' && m.payload.drawerName === 'درج 2', m.payload);

    m = webops.mapAction('SHIFT_CLOSE', { ActualCash: 10 });
    check('map SHIFT_CLOSE: افتراضي معالجة العجز = مصروف (زي الديسكتوب)', m.payload.deficitOption === 'expense', m.payload);

    m = webops.mapAction('SHIFT_CLOSE', { DrawerName: 'درج 2' });
    check('map SHIFT_CLOSE بلا نقدية فعلية -> رفض (مش صفر صامت)', !!m.error, m);

    m = webops.mapAction('SOMETHING_ELSE', {});
    check('map زر غير معروف -> رفض', !!m.error, m);

    let allKnown = true;
    const bad = [];
    for (const a of webops.ACTIONS) {
        const sample = webops.mapAction(a, {});
        // الأخطاء مسموحة (بيانات ناقصة)، لكن أي opType راجع لازم يكون أمر مسجَّل فعلاً
        if (sample.opType && !DESKTOP_OPS.has(sample.opType)) { allKnown = false; bad.push(a + '->' + sample.opType); }
    }
    check('كل أزرار الويب بترجم لأوامر مسجَّلة على الكمبيوتر', allKnown, bad);
}

async function serverTests() {
    // 1) تسجيل الدخول: توكن أوامر + جلسة
    let r = await call('POST', '/api/web/user-login', { agency_key: A_KEY, username: 'ali', password: 'sirr-123' });
    const sessionA = r.json && r.json.token;
    const opsA = r.json && r.json.ops_token;
    check('login: نجح ورجع جلسة', r.status === 200 && !!sessionA, r.json);
    check('login: رجع توكن أوامر', !!opsA, r.json && Object.keys(r.json));
    check('login: رقم المستخدم المزامن صح', r.json && r.json.ops_user_id === 7, r.json && r.json.ops_user_id);

    const parts = String(opsA || '').split('.');
    const opsBody = JSON.parse(Buffer.from(parts[0] || '', 'base64url').toString('utf8'));
    check("login: التوكن نوعه ops ومربوط بالوكالة", opsBody.t === 'ops' && opsBody.k === A_KEY && opsBody.u === 7, opsBody);

    r = await call('POST', '/api/web/user-login', { agency_key: A_KEY, username: 'mona', password: 'sirr-456' });
    const sessionMona = r.json && r.json.token;
    const opsMona = r.json && r.json.ops_token;

    // 2) توكن جلسة الويب ما ينفعش يبقى توكن أوامر
    r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'COLLECTION', data: { Customer: 'تاجر', Amount: 10 }, token: sessionA, client_id: 'W-1' }, { 'X-Ops-Token': sessionA });
    check('web/ops: توكن الجلسة ما يفتحش قناة الأوامر -> 401', r.status === 401 && r.json.code === 'ops_token_required', r.json);

    // 3) بلا توكن أوامر
    r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'COLLECTION', data: { Customer: 'تاجر', Amount: 10 }, token: sessionA, client_id: 'W-2' });
    check('web/ops: بلا توكن أوامر -> 401', r.status === 401 && r.json.code === 'ops_token_required', r.json);

    // 4) توكن أوامر بلا جلسة
    r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'COLLECTION', data: { Customer: 'تاجر', Amount: 10 }, client_id: 'W-3' }, { 'X-Ops-Token': opsA });
    check('web/ops: بلا جلسة -> 401', r.status === 401 && r.json.code === 'session_required', r.json);

    // 5) جلسة موظف + توكن أوامر موظف تاني
    r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'COLLECTION', data: { Customer: 'تاجر', Amount: 10 }, token: sessionA, client_id: 'W-4' }, { 'X-Ops-Token': opsMona });
    check('web/ops: توكن مستخدم تاني مع جلسة تانية -> 401', r.status === 401, r.json);

    // 6) صلاحية: منى بلا صلاحيات ما تحفظش فاتورة
    r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'SALE_INVOICE', data: { Customer: 'تاجر', PaidAmount: 0, Items: [{ Item: 'طماطم', Qty: 1, Weight: 10, Price: 10 }] }, token: sessionMona, client_id: 'W-5' }, { 'X-Ops-Token': opsMona });
    check('web/ops: موظف بلا صلاحية -> 403', r.status === 403, r.json);

    // 6أ) فتح وردية: نفس صلاحية الديسكتوب (Shift_OpenClose)، والأمر بيتبعت باسم shift.open
    r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'SHIFT_OPEN', data: { OpeningCash: 500 }, token: sessionA, client_id: 'W-SHIFT-DENY' }, { 'X-Ops-Token': opsA });
    check('web/ops: فتح وردية بلا صلاحية Shift_OpenClose -> 403', r.status === 403, r.json);

    r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'SHIFT_CLOSE', data: { DrawerName: 'الدرج الرئيسي', ActualCash: 100 }, token: sessionA, client_id: 'W-SHIFT-CLOSE-DENY' }, { 'X-Ops-Token': opsA });
    check('web/ops: تقفيل وردية بلا صلاحية Shift_OpenClose -> 403', r.status === 403, r.json);
    check('web/ops: محاولة التقفيل المرفوضة ما اتكتبتش', !opsHash(A_KEY) || opsHash(A_KEY).get('W-SHIFT-CLOSE-DENY') === undefined, [...(opsHash(A_KEY) || new Map()).keys()]);

    r = await call('POST', '/api/web/user-login', { agency_key: A_KEY, username: 'shifto', password: 'sirr-789' });
    const sessionShift = r.json && r.json.token;
    const opsShift = r.json && r.json.ops_token;
    check('login: مستخدم الوردية رجع جلسة وتوكن أوامر', !!sessionShift && !!opsShift && r.json.ops_user_id === 11, r.json && Object.keys(r.json));

    // 7) سند قبض سليم: بيتحفظ في نفس طابور الأوامر
    r = await call('POST', '/api/web/ops', {
        agency_key: A_KEY, action_type: 'COLLECTION',
        data: { Customer: 'تاجر', Amount: 300, PaymentMethod: 'نقدي (كاش)', Notes: 'من الويب' },
        token: sessionA, client_id: 'W-COLLECT-1'
    }, { 'X-Ops-Token': opsA });
    check('web/ops: قبول سند قبض', r.status === 200 && r.json.success === true && r.json.accepted.length === 1, r.json);
    check('web/ops: الأمر في طابور الأوامر (opsq)', !!opsHash(A_KEY) && opsHash(A_KEY).get('W-COLLECT-1') !== undefined, [...(opsHash(A_KEY) || new Map()).keys()]);
    check('web/ops: ولا سطر في طابور المزامنة القديم', !__store.get(`orders_queue:${A_KEY}`), __store.get(`orders_queue:${A_KEY}`));
    check('web/ops: op_type = collection.add', r.json.op_type === 'collection.add', r.json);

    const stored = JSON.parse(opsHash(A_KEY).get('W-COLLECT-1'));
    check('web/ops: الأمر متسجل بنوع الأمر ومستخدم حقيقي', stored.opType === 'collection.add' && stored.userId === 7, stored);
    check('web/ops: الحمولة فيها مبلغ السند', stored.payload.amount === 300 && stored.payload.customer === 'تاجر', stored.payload);

    // 8) نفس client_id تاني: مفيش أمر تاني
    r = await call('POST', '/api/web/ops', {
        agency_key: A_KEY, action_type: 'COLLECTION',
        data: { Customer: 'تاجر', Amount: 300, PaymentMethod: 'نقدي (كاش)', Notes: 'من الويب' },
        token: sessionA, client_id: 'W-COLLECT-1'
    }, { 'X-Ops-Token': opsA });
    check('web/ops: إعادة نفس client_id -> duplicate', r.status === 200 && r.json.duplicates.length === 1 && r.json.accepted.length === 0, r.json);
    check('web/ops: مفيش أمر مكرر في الطابور', opsList(A_KEY).length === 1, opsList(A_KEY));

    // 9) الكمبيوتر بيسحب نفس الأمر وينفّذه ويأكد
    r = await call('GET', `/api/mobile/ops/pull?key=${encodeURIComponent(A_KEY)}`, undefined);
    const pulled = (r.json && r.json.ops) || [];
    check('pull: الكمبيوتر شاف أمر الويب', pulled.length === 1 && pulled[0].opId === 'W-COLLECT-1' && pulled[0].opType === 'collection.add', pulled);
    check('pull: المستخدم صاحب الأمر = 7', pulled[0] && pulled[0].userId === 7, pulled[0]);

    r = await call('POST', '/api/mobile/ops/ack', { results: [{ opId: 'W-COLLECT-1', status: 'done', message: 'تم حفظ سند القبض #REC-1 بمبلغ 300.00 ج.' }] }, { 'X-Agency-Key': A_KEY });
    check('ack: الكمبيوتر أكد التنفيذ', r.status === 200 && r.json.stored === 1, r.json);

    // 10) نتيجة الأمر للويب
    r = await call('GET', `/api/web/ops/results?key=${encodeURIComponent(A_KEY)}&ids=W-COLLECT-1`, undefined, { 'X-Ops-Token': opsA });
    check('web/ops/results: الويب شاف done', r.status === 200 && r.json.results[0].status === 'done', r.json);
    check('web/ops/results: الرسالة الحقيقية من الكمبيوتر', r.json.results[0].message.includes('سند القبض'), r.json.results[0]);

    r = await call('GET', `/api/web/ops/results?key=${encodeURIComponent(A_KEY)}&ids=W-COLLECT-1`, undefined);
    check('web/ops/results: بلا توكن أوامر -> 401', r.status === 401, r.json);

    // 11) إعادة الدفع بعد التنفيذ: نفس النتيجة، بلا تنفيذ تاني
    r = await call('POST', '/api/web/ops', {
        agency_key: A_KEY, action_type: 'COLLECTION',
        data: { Customer: 'تاجر', Amount: 300, PaymentMethod: 'نقدي (كاش)', Notes: 'من الويب' },
        token: sessionA, client_id: 'W-COLLECT-1'
    }, { 'X-Ops-Token': opsA });
    check('web/ops: إعادة بعد التنفيذ -> نتيجة done المخزنة', r.status === 200 && r.json.results.length === 1 && r.json.results[0].status === 'done', r.json);

    // 12) المسار القديم /api/web/create-action بقى على نفس الطابور
    r = await call('POST', '/api/web/create-action', {
        agency_key: A_KEY, action_type: 'EXPENSE', user_name: 'علي',
        data: { Category: 'نثريات', Description: 'شاي', Amount: 50 }, source: 'server', client_id: 'W-LEGACY-1', token: sessionA
    }, { 'X-Ops-Token': opsA });
    check('create-action: بيرجع نجاح', r.status === 200 && r.json.success === true, r.json);
    check('create-action: بيتحفظ في طابور الأوامر', !!opsHash(A_KEY) && opsHash(A_KEY).get('W-LEGACY-1') !== undefined, [...(opsHash(A_KEY) || new Map()).keys()]);
    check('create-action: ولا حاجة في orders_queue', !__store.get(`orders_queue:${A_KEY}`), __store.get(`orders_queue:${A_KEY}`));

    // 13) زر ويب مالوش أمر مطابق أو بيانات ناقصة: رفض واضح بلا كتابة
    r = await call('POST', '/api/web/ops', {
        agency_key: A_KEY, action_type: 'PURCHASE',
        data: { Supplier: 'مورد', Item: 'طماطم', Qty: 5, Value: 500 }, token: sessionA, client_id: 'W-BAD-1'
    }, { 'X-Ops-Token': opsA });
    check('web/ops: شراء بلا سعر وحدة -> 400 برسالة', r.status === 400 && !!r.json.message, r.json);
    check('web/ops: الأمر المرفوض ما اتكتبش', !opsHash(A_KEY).get('W-BAD-1'), [...opsHash(A_KEY).keys()]);

    // 14) وكالة تانية ما تقراش نتائج وكالة أولى
    r = await call('GET', `/api/web/ops/results?key=${encodeURIComponent(B_KEY)}&ids=W-COLLECT-1`, undefined, { 'X-Ops-Token': opsA });
    check('web/ops/results: توكن وكالة تانية -> 401', r.status === 401, r.json);

    // 15) شاشة الويب نفسها: بتفتح، وسكربتها سليم، وبتبعت على مسار الأوامر
    r = await call('GET', `/app?key=${encodeURIComponent(A_KEY)}`, undefined);
    check('app: الصفحة بتفتح', r.status === 200 && r.text.includes('handleUserLogin'), r.status);
    const scripts = [...r.text.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(x => x[1]);
    let parseOk = true, parseErr = '';
    for (const s of scripts) { try { new Function(s); } catch (e) { parseOk = false; parseErr = e.message; } }
    check('app: سكربت الشاشة سليم بعد التعديل', parseOk && scripts.length > 0, parseErr);
    check('app: الشاشة بتبعت على /api/web/ops', r.text.includes("'/api/web/ops'"), 'missing');
    check('app: الشاشة بتقرأ نتيجة الأمر من الكمبيوتر', r.text.includes('waitForResult'), 'missing');
    check('app: الشاشة ما بقتش تنادي create-action', !r.text.includes("fetch('/api/web/create-action'"), 'still there');
    check('app: شاشة فتح الوردية موجودة وبتبعت shift.open', r.text.includes('id="tab-shift"') && r.text.includes('handleShiftOpen') && r.text.includes("'SHIFT_OPEN'"), 'missing');
    check('app: شاشة تقفيل الوردية موجودة (ملخص + فرق + shift.close)', r.text.includes('loadShiftSummary') && r.text.includes('calcShiftVariance') && r.text.includes("'SHIFT_CLOSE'") && r.text.includes("'SHIFT_SUMMARY'"), 'missing');
    check('app: شاشة البيع بتقترح السعر من /api/prices/suggest', r.text.includes('suggestPosPrice') && r.text.includes('/api/prices/suggest') && r.text.includes('posPriceSource'), 'missing');
    check('app: سطر مصدر السعر موجود تحت خانة السعر', r.text.includes('setPosPriceSuggestion') && r.text.includes('آخر سعر بيع للعميل'), 'missing');

    // 16) فتح وردية من الويب: الأمر بيتحفظ بنوع shift.open وبمستخدمه الحقيقي (آخر اختبار، بعد ما الطابور اتقرأ واتأكد)
    r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'SHIFT_OPEN', data: { OpeningCash: 500 }, token: sessionShift, client_id: 'W-SHIFT-1' }, { 'X-Ops-Token': opsShift });
    check('web/ops: فتح وردية -> shift.open في نفس طابور الأوامر', r.status === 200 && r.json.op_type === 'shift.open' && r.json.accepted.length === 1, r.json);
    const shiftStored = JSON.parse(opsHash(A_KEY).get('W-SHIFT-1'));
    check('web/ops: حمولة الوردية (رصيد الافتتاح والدرج)', shiftStored.payload.openingCash === 500 && shiftStored.payload.drawerName === 'الدرج الرئيسي', shiftStored.payload);
    check('web/ops: أمر الوردية برقم المستخدم الحقيقي', shiftStored.userId === 11, shiftStored);
    check('web/ops: أمر الوردية مش في طابور المزامنة القديم', !__store.get(`orders_queue:${A_KEY}`), __store.get(`orders_queue:${A_KEY}`));

    // 17) تقفيل الوردية من الويب: ملخص الوردية وتقفيلها بيتبعتوا كأوامر الكمبيوتر بنفس الحمولة
    r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'SHIFT_SUMMARY', data: { DrawerName: 'الدرج الرئيسي' }, token: sessionShift, client_id: 'W-SHIFT-SUM-1' }, { 'X-Ops-Token': opsShift });
    check('web/ops: ملخص الوردية -> shift.summary', r.status === 200 && r.json.op_type === 'shift.summary', r.json);

    r = await call('POST', '/api/web/ops', { agency_key: A_KEY, action_type: 'SHIFT_CLOSE', data: { DrawerName: 'الدرج الرئيسي', ActualCash: 450, Notes: 'فرق بسيط', DeficitOption: 'expense' }, token: sessionShift, client_id: 'W-SHIFT-CLOSE-1' }, { 'X-Ops-Token': opsShift });
    check('web/ops: تقفيل الوردية -> shift.close', r.status === 200 && r.json.op_type === 'shift.close' && r.json.accepted.length === 1, r.json);
    const closeStored = JSON.parse(opsHash(A_KEY).get('W-SHIFT-CLOSE-1'));
    check('web/ops: حمولة التقفيل (الدرج، النقدية الفعلية، طريقة العجز)',
        closeStored.payload.drawerName === 'الدرج الرئيسي' && closeStored.payload.actualCash === 450 && closeStored.payload.deficitOption === 'expense',
        closeStored.payload);
    check('web/ops: أمر التقفيل برقم المستخدم الحقيقي', closeStored.userId === 11, closeStored);
}

(async () => {
    unitTests();
    seed();
    server = http.createServer((req, res) => handler(req, res));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
    try {
        await serverTests();
    } catch (e) {
        fail++;
        out.push('FAIL  استثناء: ' + (e && e.stack ? e.stack.split('\n')[0] : e));
    }
    server.close();
    console.log(out.join('\n'));
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})();
