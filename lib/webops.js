'use strict';
/*
 * جسر بوابة الويب إلى قناة الأوامر (ops).
 *
 * الفكرة: بوابة الويب ما بقتش تكتب في طابور تاني (orders_queue) بمحتوى خاص بيها.
 * بقى ليها نفس مسار الهاتف بالحرف: أمر (opId + opType + payload) بيتحفظ في نفس الطابور
 * (opsq) بنفس منع التكرار، والكمبيوتر بينفّذه بنفس Parity3_OpHandler وبنفس صلاحيات
 * المستخدم الحقيقي ونفس دوال DbManager. مفيش أي حساب أو ترحيل بيحصل هنا: الملف ده
 * بيترجم أسماء أزرار الويب إلى أسماء الأوامر الموجودة، وبس.
 *
 * القاعدة اللي اتبنى عليها: مفيش أمر جديد ومفيش أمر موازي. كل سطر تحت مربوط بأمر
 * مسجَّل فعلاً في Parity3_OpHandler (شوف الملفات Parity3_OpHandler.*.cs). لو زر ويب
 * مالوش أمر مطابق، بيرجع خطأ صريح بدل ما نخترع أمر أو نحسب مبلغ في السيرفر.
 *
 * الفروق المعروفة بين الويب والديسكتوب (اتسجلت في تقرير التسليم، ومش بتتحل هنا):
 *  - حذف الفاتورة/السند/المصروف على الديسكتوب بيطلب كلمة سر الحذف؛ الويب بقى يطلبها.
 *  - تصفية السيارة (consignment.payDue) بتصرف صافي المستحق من الخزينة وتؤرشف السيارة.
 *  - تعديل الفاتورة بيحفظ على تاريخ الفاتورة الأصلي (الأمر مابياخدش تاريخ جديد).
 *  - شراء الويب لازم يبعت سعر الوحدة؛ الإجمالي بيتحسب على الكمبيوتر.
 */

const num = v => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
};
const str = v => (v === undefined || v === null ? '' : String(v)).trim();
const arr = v => (Array.isArray(v) ? v : []);

const fail = message => ({ error: { message } });
const ok = (opType, payload) => ({ opType, payload });

// كلمة سر الحذف: نفس شرط الديسكتوب (Parity1RequireDeletePassword). السيرفر ما بيخزنهاش
// وما بيسجّلهاش؛ بتروح للأمر ويتفحص على الكمبيوتر.
function deletePasswordOf(data) {
    return str(data && (data.deletePassword || data.DeletePassword));
}

// ===== فاتورة بيع: نفس حقول sale.add (Batch9) =====
function mapSale(data) {
    const items = arr(data.Items).length ? arr(data.Items) : [data];
    const lines = [];
    for (const it of items) {
        const item = str(it && (it.Item || it.item));
        if (!item) return fail('كل سطر في الفاتورة يحتاج اسم صنف.');
        lines.push({
            item,
            supplier: str(it.Supplier || it.supplier) || 'عام',
            loadKey: str(it.LoadKey || it.loadKey || data.LoadKey),
            qty: num(it.Qty !== undefined ? it.Qty : it.qty),
            weight: num(it.Weight !== undefined ? it.Weight : it.weight),
            price: num(it.Price !== undefined ? it.Price : it.price),
            priceMissing: isBlank(it.Price !== undefined ? it.Price : it.price),
            discount: num(it.Discount !== undefined ? it.Discount : it.discount)
        });
    }
    if (!lines.length) return fail('لا يوجد أي سطر في الفاتورة.');
    const customer = str(data.Customer || data.customer);
    if (!customer) return fail('اسم العميل مطلوب.');
    return ok('sale.add', {
        customer,
        paymentMethod: str(data.PaymentMethod || data.paymentMethod) || 'نقدي (كاش)',
        paidAmount: num(data.PaidAmount !== undefined ? data.PaidAmount : data.paidAmount),
        items: lines
    });
}

// ===== توريد سيارة: نفس حقول vehicle.add (Batch7) =====
// payFreightNow مقفول بقصد: مسار الويب القديم كان بيسجّل النولون على السيارة وبس،
// وما كانش بيصرفه من الخزينة. الصرف بيتم من شاشة السيارة على الديسكتوب.
function mapLoadSupply(data) {
    const supplier = str(data.Supplier || data.supplier);
    const vehicle = str(data.Vehicle || data.vehicle);
    if (!supplier || !vehicle) return fail('اسم المورد ورقم السيارة مطلوبان.');
    const raw = arr(data.Items).length ? arr(data.Items) : [{ Item: data.Item, QtyIn: data.QtyIn, WeightIn: data.WeightIn }];
    const items = [];
    for (const it of raw) {
        const item = str(it && (it.Item || it.item));
        const qty = num(it.QtyIn !== undefined ? it.QtyIn : (it.Qty !== undefined ? it.Qty : it.qty));
        const weight = num(it.WeightIn !== undefined ? it.WeightIn : (it.Weight !== undefined ? it.Weight : it.weight));
        if (!item || (qty <= 0 && weight <= 0)) return fail('كل سطر يحتاج اسماً وكمية أو وزناً أكبر من الصفر.');
        items.push({ item, qty, weight });
    }
    if (!items.length) return fail('لا يوجد أي صنف على السيارة.');
    return ok('vehicle.add', {
        supplier,
        vehicle,
        commission: num(data.Commission !== undefined ? data.Commission : data.commission),
        commissionType: str(data.CommissionType || data.commissionType) || 'percent',
        freightType: str(data.FreightType || data.freightType) || 'fixed',
        freight: num(data.Freight !== undefined ? data.Freight : data.freight),
        payFreightNow: false,
        items
    });
}

// ===== سند قبض: نفس حقول collection.add (Batch8) =====
function mapCollection(data) {
    const customer = str(data.Customer || data.customer);
    if (!customer) return fail('اسم العميل مطلوب.');
    const amount = num(data.Amount !== undefined ? data.Amount : data.amount);
    if (amount <= 0) return fail('مبلغ التحصيل يجب أن يكون أكبر من الصفر.');
    return ok('collection.add', {
        customer,
        amount,
        paymentMethod: str(data.PaymentMethod || data.paymentMethod) || 'نقدي (كاش)',
        notes: str(data.Notes || data.notes)
    });
}

// ===== مصروف: نفس حقول expense.save (Parity5) =====
function mapExpense(data) {
    const amount = num(data.Amount !== undefined ? data.Amount : data.amount);
    if (amount <= 0) return fail('يرجى إدخال مبلغ مصروف صحيح أكبر من الصفر.');
    return ok('expense.save', {
        category: str(data.Category || data.category) || 'مصاريف نثرية عامة',
        description: str(data.Description || data.description),
        amount
    });
}

// ===== فاتورة شراء: نفس حقول purchase.add (Batch10) =====
// الأمر بيحسب الإجمالي من سعر الوحدة × (الوزن أو العدد) − الخصم على الكمبيوتر،
// فسعر الوحدة لازم ييجي من الشاشة (زي شاشة المشتريات على الديسكتوب).
function mapPurchase(data) {
    const supplier = str(data.Supplier || data.supplier);
    const item = str(data.Item || data.item);
    if (!supplier || !item) return fail('المورد واسم الصنف أو البيان مطلوبان.');
    const price = num(data.Price !== undefined ? data.Price : data.price);
    if (price <= 0) return fail('يرجى إدخال سعر الوحدة للفاتورة.');
    const qty = num(data.Qty !== undefined ? data.Qty : data.qty);
    const weight = num(data.Weight !== undefined ? data.Weight : data.weight);
    if (qty <= 0 && weight <= 0) return fail('يرجى إدخال الكمية أو الوزن.');
    return ok('purchase.add', {
        supplier,
        item,
        category: str(data.Category || data.category) || 'شراء بضاعة تجارية (تضاف للأرضية)',
        qty,
        weight,
        price,
        discount: num(data.Discount !== undefined ? data.Discount : data.discount),
        paidAmount: num(data.PaidAmount !== undefined ? data.PaidAmount : data.paidAmount),
        paymentMethod: str(data.PaymentMethod || data.paymentMethod) || 'نقدي (كاش)'
    });
}

// ===== برانيك: نفس حقول crate.add (Parity1) =====
function mapCrate(data, kind) {
    const customer = str(data.Customer || data.customer);
    if (!customer) return fail('اسم العميل مطلوب لحركة البرانيك.');
    const qty = num(data.Qty !== undefined ? data.Qty : data.qty);
    if (qty <= 0) return fail('العدد لازم يكون أكبر من صفر.');
    return ok('crate.add', {
        kind,
        customer,
        crateType: str(data.CrateType || data.crateType) || 'برنيكة بلاستيك',
        qty,
        price: num(data.Price !== undefined ? data.Price : data.price),
        priceMissing: isBlank(data.Price !== undefined ? data.Price : data.price),
        cashSettled: !!(data.IsCashCollected || data.cashSettled)
    });
}

// ===== كارتة ميزان بسكول: نفس حقول weighbridge.add (Batch11) =====
function mapWeighbridge(data) {
    const vehicle = str(data.Vehicle || data.vehicle);
    const supplier = str(data.Supplier || data.supplier);
    const item = str(data.Item || data.item);
    if (!vehicle || !supplier || !item) return fail('يرجى إدخال رقم السيارة واختيار المورد والصنف.');
    const gross = num(data.GrossWeight !== undefined ? data.GrossWeight : data.grossWeight);
    const tare = num(data.TareWeight !== undefined ? data.TareWeight : data.tareWeight);
    if (gross <= 0) return fail('يرجى إدخال وزن قائم صحيح أكبر من الصفر.');
    if (gross <= tare) return fail('الوزن القائم للسيارة يجب أن يكون أكبر من وزن فارغ السيارة.');
    return ok('weighbridge.add', {
        vehicle,
        supplier,
        item,
        driverName: str(data.DriverName || data.driverName),
        grossWeight: gross,
        tareWeight: tare
    });
}

// نفس دالة الديسكتوب InvoiceCalculator.InferIsByCrate: السطر محسوب بالعدد ولا بالوزن،
// بنفس الفرق عن القيمة اللي الشاشة عرضتها. مسار الويب القديم كان بيستخدم نفس الاستنتاج،
// فبنفس القيمة بنحافظ على نفس المبلغ بالظبط.
function inferIsByCrate(storedValue, qty, netWeight, price, discount) {
    const lineNet = base => {
        const raw = num(base) * num(price) - num(discount);
        return Math.round(raw * 100) / 100;
    };
    const byQty = lineNet(qty);
    const byWeight = lineNet(netWeight > 0 ? netWeight : qty);
    return Math.abs(byQty - num(storedValue)) < Math.abs(byWeight - num(storedValue));
}

// ===== تعديل فاتورة: نفس حقول invoice.editFull (GapRound2) =====
function mapEditInvoice(data) {
    const invoiceNo = str(data.InvoiceNo || data.invoiceNo);
    if (!invoiceNo) return fail('رقم الفاتورة مطلوب للتعديل.');
    const raw = arr(data.Items);
    if (!raw.length) return fail('الفاتورة لازم تحتوي صنف واحد على الأقل.');
    const lines = [];
    for (const it of raw) {
        const item = str(it && (it.Item || it.item));
        if (!item) return fail('في سطر بدون اسم صنف.');
        const qty = num(it.Qty !== undefined ? it.Qty : it.qty);
        const weight = num(it.Weight !== undefined ? it.Weight : it.weight);
        const price = num(it.Price !== undefined ? it.Price : it.price);
        const discount = num(it.Discount !== undefined ? it.Discount : it.discount);
        const value = num(it.Value !== undefined ? it.Value : it.value);
        lines.push({
            item,
            supplier: str(it.Supplier || it.supplier) || 'عام',
            loadKey: str(it.LoadKey || it.loadKey),
            grade: str(it.Grade || it.grade) || 'فرز أول ممتاز',
            crateType: str(it.CrateType || it.crateType) || 'برنيكة بلاستيك',
            isByCrate: it.isByCrate === true || inferIsByCrate(value, qty, weight, price, discount),
            qty,
            weight,
            grossWeight: num(it.GrossWeight !== undefined ? it.GrossWeight : weight),
            price,
            priceMissing: isBlank(it.Price !== undefined ? it.Price : it.price),
            discount
        });
    }
    return ok('invoice.editFull', {
        invoiceNo,
        customer: str(data.Customer || data.customer) || 'عميل نقدي',
        salesman: str(data.Salesman || data.salesman) || 'عام',
        paymentMethod: str(data.PaymentMethod || data.paymentMethod),
        paidAmount: num(data.PaidAmount !== undefined ? data.PaidAmount : data.paidAmount),
        creditConfirmed: data.creditConfirmed === true,
        items: lines
    });
}

// ===== تصفية سيارة أمانة: نفس أمر consignment.payDue (ConsignmentFigures) =====
// الأرقام اللي الشاشة عرضتها تقديرية؛ الأمر بيحسب المستحق من قاعدة البيانات على الكمبيوتر.
function mapSettleVehicle(data) {
    const loadKey = str(data.LoadKey || data.loadKey);
    if (!loadKey) return fail('اختر السيارة أولاً.');
    return ok('consignment.payDue', {
        loadKey,
        confirmDeficit: data.confirmDeficit === true
    });
}

// ===== عميل / مورد: نفس حقول master.customer.save و master.supplier.save =====
function mapParty(data, isCustomer) {
    const name = str(data.Name || data.name);
    if (!name) return fail('الاسم مطلوب.');
    if (isCustomer) {
        return ok('master.customer.save', { name, phone: str(data.Phone || data.phone), creditLimit: num(data.CreditLimit !== undefined ? data.CreditLimit : data.creditLimit) });
    }
    // الديسكتوب ما بيحفظش مورد جديد بالعمولة الافتراضية قبل تأكيد صريح للنسبة.
    return ok('master.supplier.save', {
        name,
        phone: str(data.Phone || data.phone),
        commission: num(data.DefaultCommission !== undefined ? data.DefaultCommission : data.commission),
        commissionConfirmed: data.commissionConfirmed === true
    });
}

// ===== البيانات الأساسية: نفس حقول master.customer.save / master.supplier.save / master.item.save =====
// كل الحقول اللي شاشة الكمبيوتر (MasterDataWindow) بتبعتها، ومفيش أي حساب هنا:
// الكمبيوتر هو اللي بيتحقق ويرفض ويحسب إجمالي البرانيك الافتتاحية.
function mapCustomerSave(data) {
    const name = str(data.name || data.Name);
    if (!name) return fail('اسم العميل مطلوب.');
    const type = str(data.openingBalanceType || data.OpeningBalanceType) === 'له (دائن)' ? 'له (دائن)' : 'عليه (مدين)';
    return ok('master.customer.save', {
        id: num(data.id !== undefined ? data.id : data.Id),
        name,
        phone: str(data.phone || data.Phone),
        nationalId: str(data.nationalId || data.NationalId),
        address: str(data.address || data.Address),
        creditLimit: num(data.creditLimit !== undefined ? data.creditLimit : data.CreditLimit),
        creditDays: num(data.creditDays !== undefined ? data.creditDays : data.CreditDays),
        openingBalance: num(data.openingBalance !== undefined ? data.openingBalance : data.OpeningBalance),
        openingCrates: num(data.openingCrates !== undefined ? data.openingCrates : data.OpeningCrates),
        openingCratesPrice: num(data.openingCratesPrice !== undefined ? data.openingCratesPrice : data.OpeningCratesPrice),
        openingBalanceType: type,
        priceLevelId: num(data.priceLevelId !== undefined ? data.priceLevelId : data.PriceLevelId),
        taxRegistered: data.taxRegistered === true || data.taxRegistered === 'true',
        taxRegistrationNo: str(data.taxRegistrationNo || data.TaxRegistrationNo),
        alsoSupplier: data.alsoSupplier === true || data.alsoSupplier === 'true',
        expectedUpdatedAt: str(data.expectedUpdatedAt)
    });
}

function mapSupplierSave(data) {
    const name = str(data.name || data.Name);
    if (!name) return fail('اسم المورد مطلوب.');
    return ok('master.supplier.save', {
        id: num(data.id !== undefined ? data.id : data.Id),
        name,
        phone: str(data.phone || data.Phone),
        address: str(data.address || data.Address),
        commission: num(data.commission !== undefined ? data.commission : data.Commission),
        taxRegistered: data.taxRegistered === true || data.taxRegistered === 'true',
        taxRegistrationNo: str(data.taxRegistrationNo || data.TaxRegistrationNo),
        alsoCustomer: data.alsoCustomer === true || data.alsoCustomer === 'true',
        // الديسكتوب ما بيحفظش مورد بالعمولة الافتراضية قبل تأكيد صريح للنسبة.
        commissionConfirmed: data.commissionConfirmed === true || data.commissionConfirmed === 'true',
        expectedUpdatedAt: str(data.expectedUpdatedAt)
    });
}

function mapItemSave(data) {
    const name = str(data.name || data.Name);
    const supplier = str(data.supplier || data.Supplier);
    if (!name || !supplier) return fail('اسم الصنف والمورد مطلوبين.');
    return ok('master.item.save', {
        id: num(data.id !== undefined ? data.id : data.Id),
        name,
        supplier,
        unit: str(data.unit || data.Unit) || 'كجم',
        defaultPrice: num(data.defaultPrice !== undefined ? data.defaultPrice : data.DefaultPrice),
        defaultCostPrice: num(data.defaultCostPrice !== undefined ? data.defaultCostPrice : data.DefaultCostPrice),
        barcode: str(data.barcode || data.Barcode),
        expectedUpdatedAt: str(data.expectedUpdatedAt)
    });
}

function mapMasterToggle(data) {
    const kind = str(data.kind || data.Kind);
    if (kind !== 'customer' && kind !== 'supplier') return fail('نوع غير معروف.');
    const ids = arr(data.ids || data.Ids).map(num).filter(x => x > 0);
    if (!ids.length) return fail('حدد سجل واحد على الأقل.');
    return ok('master.toggleActive', { kind, ids });
}

function mapMasterDelete(data) {
    const kind = str(data.kind || data.Kind);
    if (['customer', 'supplier', 'item'].indexOf(kind) < 0) return fail('نوع غير معروف.');
    const ids = arr(data.ids || data.Ids).map(num).filter(x => x > 0);
    if (!ids.length) return fail('حدد سجل واحد على الأقل.');
    // كلمة سر الحذف زي الكمبيوتر بالحرف (Priv1RequireDeletePassword).
    return ok('master.delete', { kind, ids, deletePassword: deletePasswordOf(data) });
}

function mapMasterImport(data) {
    const kind = str(data.kind || data.Kind);
    if (['customer', 'supplier', 'item'].indexOf(kind) < 0) return fail('نوع غير معروف.');
    const b64 = str(data.fileBase64 || data.FileBase64);
    if (!b64) return fail('الملف فاضي.');
    return ok('master.import', { kind, fileBase64: b64, fileName: str(data.fileName || data.FileName) || 'import.xlsx' });
}

function mapGradeAdd(data) {
    const name = str(data.name || data.Name);
    if (!name) return fail('اسم الدرجة مطلوب.');
    return ok('master.grade.add', { name });
}

function mapGradeDelete(data) {
    const id = num(data.id !== undefined ? data.id : data.Id);
    if (!id) return fail('الدرجة مش محددة.');
    return ok('master.grade.delete', { id });
}

function mapCrateSave(data) {
    const name = str(data.name || data.Name);
    if (!name) return fail('اسم نوع الصندوق مطلوب.');
    return ok('master.crate.save', {
        id: num(data.id !== undefined ? data.id : data.Id),
        name,
        tareWeight: num(data.tareWeight !== undefined ? data.tareWeight : data.TareWeight),
        defaultPrice: num(data.defaultPrice !== undefined ? data.defaultPrice : data.DefaultPrice)
    });
}

function mapCrateDelete(data) {
    const id = num(data.id !== undefined ? data.id : data.Id);
    if (!id) return fail('نوع الصندوق مش محدد.');
    return ok('master.crate.delete', { id });
}

function mapImportTemplate(data) {
    // نفس باني القالب اللي الكمبيوتر بيعمله لشاشة البيانات الأساسية والهاتف.
    const kind = str(data && (data.kind || data.Kind)) || 'customers';
    const allowed = ['customers', 'suppliers', 'items'];
    return ok('master.importTemplate', { kind: allowed.indexOf(kind) >= 0 ? kind : 'customers' });
}

// حذف سيارة أمانة: نفس أمر الكمبيوتر vehicle.delete بمفتاح الحمولة.
function mapVehicleDelete(data) {
    const loadKey = str(data && (data.loadKey || data.LoadKey));
    if (!loadKey) return fail('مفتاح الحمولة مطلوب.');
    return ok('vehicle.delete', { loadKey });
}

// حركة الدرج: نفس أمر الكمبيوتر cash.inject (حقن/سحب نقدية أو مصروف نثري من الدرج).
function mapCashInject(data) {
    const type = str(data && (data.type || data.Type)) || 'حقن';
    const amount = num(data && (data.amount !== undefined ? data.amount : data.Amount));
    if (!(amount > 0)) return fail('اكتب مبلغ أكبر من صفر.');
    return ok('cash.inject', {
        type,
        amount,
        reason: str(data && (data.reason || data.Reason)),
        date: str(data && (data.date || data.Date))
    });
}

// استرجاع صف محذوف: أمر deleted.restore بالمعرّف بس (لا جدول ولا كلمة سر)،
// والكمبيوتر بيرجّع {ok, message} ورسالته بتتعرض زي ما هي.
function mapDeletedRestore(data) {
    const id = num(data && (data.id !== undefined ? data.id : data.Id));
    if (!id) return fail('الصف المحذوف مش محدد.');
    return ok('deleted.restore', { id });
}

// ===== الإقفال: نفس أوامر الكمبيوتر (Parity3_OpHandler.Closing.cs و Group2.cs) =====
function mapFiscalYears() { return ok('fiscal.years', {}); }

function mapFiscalCloseMonth(data) {
    const year = num(data && (data.year || data.Year));
    const month = num(data && (data.month || data.Month));
    if (!year || month < 1 || month > 12) return fail('اختار السنة والشهر.');
    return ok('fiscal.closeMonth', { year, month });
}

function mapFiscalCloseYear(data) {
    const year = num(data && (data.year || data.Year));
    if (!year) return fail('اختار السنة.');
    return ok('fiscal.closeYear', {
        year,
        rolloverBalances: !!(data && (data.rolloverBalances === true || data.rolloverBalances === 'true')),
        generateOpening: !!(data && (data.generateOpening === true || data.generateOpening === 'true')),
        continueWithoutBackup: !!(data && (data.continueWithoutBackup === true || data.continueWithoutBackup === 'true'))
    });
}

function mapFiscalReopen(data) {
    const recordId = num(data && (data.recordId || data.RecordId));
    if (!recordId) return fail('رقم فترة الإقفال مطلوب.');
    return ok('fiscal.reopen', { recordId });
}

function mapDayClose() { return ok('day.close', {}); }

function mapDayReopen(data) {
    const date = str(data && (data.date || data.Date));
    if (!date) return fail('التاريخ مطلوب.');
    return ok('day.reopen', { date });
}

// ===== المستخدمون والصلاحيات: نفس أوامر الكمبيوتر (Parity3_OpHandler.Parity5.cs) =====
function mapUsersList() { return ok('user.list', {}); }

function mapUserSave(data) {
    const username = str(data && (data.username || data.Username));
    const fullName = str(data && (data.fullName || data.FullName));
    if (!username || !fullName) return fail('اسم الدخول والاسم بالكامل مطلوبين.');
    const id = num(data && (data.id !== undefined ? data.id : data.Id));
    const role = str(data && (data.role || data.Role)) === 'admin' ? 'admin' : 'محاسب';
    return ok('user.save', {
        id,
        username,
        fullName,
        jobTitle: str(data && (data.jobTitle || data.JobTitle)) || 'محاسب',
        password: str(data && (data.password || data.Password)),
        role,
        isActive: !(data && (data.isActive === false || data.isActive === 'false')),
        keepPermissions: id > 0 && !(data && (data.permissions || data.mobilePermissions || data.serverPermissions)),
        permissions: str(data && (data.permissions || data.Permissions)),
        mobilePermissions: str(data && (data.mobilePermissions || data.MobilePermissions)),
        serverPermissions: str(data && (data.serverPermissions || data.ServerPermissions))
    });
}

function mapUserSetActive(data) {
    const id = num(data && (data.id !== undefined ? data.id : data.Id));
    if (!id) return fail('المستخدم مش محدد.');
    return ok('user.setActive', { id, isActive: !!(data && (data.isActive === true || data.isActive === 'true')) });
}

function mapUserDelete(data) {
    const id = num(data && (data.id !== undefined ? data.id : data.Id));
    if (!id) return fail('المستخدم مش محدد.');
    return ok('user.delete', { id, deletePassword: deletePasswordOf(data) });
}

// ===== الأرشيف: استرجاع الصفوف المحددة (Parity3_OpHandler.Group2.cs) =====
function mapArchiveRestore(data) {
    const kind = str(data && (data.kind || data.Kind));
    const id = num(data && (data.id !== undefined ? data.id : data.Id));
    const invoiceNo = str(data && (data.invoiceNo || data.InvoiceNo));
    switch (kind) {
    case 'invoices':
        if (!invoiceNo) return fail('رقم الفاتورة مطلوب.');
        return ok('archive.restoreInvoice', { invoiceNo });
    case 'loads':
        if (!id) return fail('السيارة مش محددة.');
        return ok('archive.restoreLoad', { id });
    case 'collections':
        if (!id) return fail('السند مش محدد.');
        return ok('archive.restoreCollection', { id });
    case 'expenses':
        if (!id) return fail('المصروف مش محدد.');
        return ok('archive.restoreExpense', { id });
    default:
        return fail('نوع الأرشيف غير معروف.');
    }
}

// ترحيل يدوي للأرشيف: نفس أمر الكمبيوتر backup.runArchive.
function mapRunArchive(data) {
    return ok('backup.runArchive', { days: num(data && (data.days || data.Days)) });
}

// ===== البنوك والشيكات ومراكز التكلفة (Parity3_OpHandler.Banking.cs) =====
function mapBankList() { return ok('bank.list', {}); }
// كشف الرواتب: نفس استعلام الكمبيوتر employee.list (Parity3_OpHandler.Parity5.cs:230).
function mapPayrollList() { return ok('employee.list', {}); }
function mapCheckList() { return ok('check.list', {}); }
function mapCostCenterList() { return ok('costCenter.list', {}); }

function mapBankAdd(data) {
    const accountName = str(data && (data.accountName || data.AccountName));
    const bankName = str(data && (data.bankName || data.BankName));
    const accountNumber = str(data && (data.accountNumber || data.AccountNumber));
    if (!accountName || !bankName || !accountNumber) return fail('اسم الحساب واسم البنك ورقم الحساب مطلوبين.');
    return ok('bank.add', {
        accountName, bankName, accountNumber,
        iban: str(data && (data.iban || data.IBAN)),
        openingBalance: num(data && (data.openingBalance !== undefined ? data.openingBalance : data.OpeningBalance))
    });
}

function mapCostCenterAdd(data) {
    const name = str(data && (data.name || data.Name));
    if (!name) return fail('اسم مركز التكلفة مطلوب.');
    return ok('costCenter.add', {
        code: str(data && (data.code || data.Code)),
        name,
        description: str(data && (data.description || data.Description))
    });
}

function mapGradeList() { return ok('master.grade.list', {}); }
function mapCrateList() { return ok('master.crate.list', {}); }

function mapDeleteInvoice(data) {
    const invoiceNo = str(data.InvoiceNo || data.invoiceNo);
    if (!invoiceNo) return fail('رقم الفاتورة مطلوب.');
    return ok('sales.deleteInvoice', {
        invoiceNo,
        deletePassword: deletePasswordOf(data),
        returnChoice: str(data.returnChoice) || 'None'
    });
}

function mapDeleteCollection(data) {
    const id = num(data.Id !== undefined ? data.Id : data.id);
    if (id <= 0) return fail('سند التحصيل ده مش موجود في بيانات الكمبيوتر المزامنة. اعمل مزامنة من البرنامج وحاول تاني.');
    return ok('collection.delete', { id, deletePassword: deletePasswordOf(data) });
}

function mapDeleteExpense(data) {
    const id = num(data.Id !== undefined ? data.Id : data.id);
    if (id <= 0) return fail('المصروف ده مش موجود في بيانات الكمبيوتر المزامنة. اعمل مزامنة من البرنامج وحاول تاني.');
    return ok('expense.delete', { id, deletePassword: deletePasswordOf(data) });
}

// ===== فتح وردية: نفس حقول shift.open (Batch7) =====
// الأمر بيفتح وردية واحدة لكل مستخدم ويطلب صلاحية Shift_OpenClose، والكمبيوتر هو اللي
// بيرفض التانية ويقرّب رصيد الافتتاح (RoundingPolicy.RoundMoney). مفيش أي حساب هنا.
function mapShiftOpen(data) {
    return ok('shift.open', {
        openingCash: num(data.OpeningCash !== undefined ? data.OpeningCash : data.openingCash),
        drawerName: str(data.DrawerName || data.drawerName) || 'الدرج الرئيسي'
    });
}

// ===== ملخص الوردية المفتوحة: أمر استعلام (RegisterQuery "shift.summary") =====
// مفيش أي حساب هنا: الكمبيوتر بيرجّع opening / cashIn / cashOut / expectedCash.
function mapShiftSummary(data) {
    return ok('shift.summary', {
        drawerName: str(data.DrawerName || data.drawerName) || 'الدرج الرئيسي'
    });
}

// ===== تقفيل الوردية: نفس حقول shift.close (Parity4Shift) =====
// الكمبيوتر هو اللي بيحسب الفرق ويقفل اليوم ويرسل إشعار العجز. طريقة معالجة العجز
// (سلفة على الكاشير أو مصروف على الشركة) بتيجي من الشاشة؛ الافتراضي هنا هو نفس افتراضي
// الديسكتوب (مصروف) وليس اختياراً من عندنا.
function mapShiftClose(data) {
    const rawActual = data.ActualCash !== undefined ? data.ActualCash : data.actualCash;
    if (rawActual === undefined || rawActual === null || String(rawActual).trim() === '') {
        return fail('اكتب النقدية الفعلية اللي عدّيتها في الدرج قبل التقفيل.');
    }
    return ok('shift.close', {
        drawerName: str(data.DrawerName || data.drawerName) || 'الدرج الرئيسي',
        actualCash: num(rawActual),
        notes: str(data.Notes || data.notes),
        deficitOption: str(data.DeficitOption || data.deficitOption) === 'employee' ? 'employee' : 'expense'
    });
}

// ===== ضريبة القيمة المضافة: نفس أمر shop.vat.set =====
// المفتاح والنسبة بيحفظهم الكمبيوتر في إعدادات المحل؛ مفيش أي حساب هنا.
function mapShopVat(data) {
    const rawEnabled = data.enabled !== undefined ? data.enabled : data.Enabled;
    const enabled = rawEnabled === true || rawEnabled === 1 || String(rawEnabled) === '1' || String(rawEnabled).toLowerCase() === 'true';
    return ok('shop.vat.set', {
        enabled,
        rate: num(data.rate !== undefined ? data.rate : data.Rate)
    });
}

// ===== تقرير مقارنة الفترة: قراءة عند الطلب =====
// السيرفر ما بيحسبش أي رقم: بيبعت نفس أمر الكمبيوتر المحمي بـAdvancedProfits
// (reports.periodComparison.get)، والنتيجة بترجع من حساب الكمبيوتر نفسه.
function mapReportPeriod(data) {
    const from = str(data && (data.from || data.From));
    const to = str(data && (data.to || data.To));
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    if (!iso.test(from) || !iso.test(to)) return fail('حدد بداية الفترة ونهايتها بصيغة YYYY-MM-DD.');
    if (from > to) return fail('بداية الفترة بعد نهايتها.');
    const mode = str(data && (data.mode || data.Mode)) || 'previous_month';
    return ok('reports.periodComparison.get', { from, to, mode });
}

// كشف الحساب: نفس أمر الكمبيوتر المسجّل (master.statement.unified / master.statement.customer)
// بنفس المعاملات اللي الموبايل بيبعتها، والحساب نفسه بيتعمل على الكمبيوتر (DbManager) مش هنا.
function mapPartyStatement(data) {
    const name = str(data && (data.name || data.Name)).trim();
    if (!name) return fail('حدد التاجر الأول.');
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    const from = str(data && (data.from || data.From)).trim();
    const to = str(data && (data.to || data.To)).trim();
    if (from && !iso.test(from)) return fail('بداية الفترة لازم تكون بصيغة YYYY-MM-DD.');
    if (to && !iso.test(to)) return fail('نهاية الفترة لازم تكون بصيغة YYYY-MM-DD.');
    if (from && to && from > to) return fail('بداية الفترة بعد نهايتها.');
    return ok('master.statement.unified', { name, from, to });
}

// ملخص اليومية: نفس أمر الكمبيوتر (reports.daySummary.get) — مفيش أي حساب في الويب
// ربح السيارات: نفس أمر الكمبيوتر (vehicle.loadProfit.list) — مفيش أي حساب في الويب
function mapLoadProfit(data) {
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    const from = str(data && (data.from || data.From)).trim();
    const to = str(data && (data.to || data.To)).trim();
    if (from && !iso.test(from)) return fail('بداية الفترة لازم تكون بصيغة YYYY-MM-DD.');
    if (to && !iso.test(to)) return fail('نهاية الفترة لازم تكون بصيغة YYYY-MM-DD.');
    if (from && to && from > to) return fail('بداية الفترة بعد نهايتها.');
    const inc = data && (data.includeSettled !== undefined ? data.includeSettled : data.IncludeSettled);
    return ok('vehicle.loadProfit.list', { from, to, includeSettled: inc === undefined ? true : !!inc });
}

function mapDaySummary() {
    return ok('reports.daySummary.get', {});
}

// ===== شاشات الكمبيوتر اللي بقت للعرض على الويب =====
function mapLedger(data) {
    const from = str(data && (data.from || data.From));
    const to = str(data && (data.to || data.To));
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    if (!iso.test(from) || !iso.test(to)) return fail('حدد بداية الفترة ونهايتها بصيغة YYYY-MM-DD.');
    if (from > to) return fail('بداية الفترة بعد نهايتها.');
    return ok('reports.trialBalance.get', { from, to });
}

function mapIfrs(data) {
    const from = str(data && (data.from || data.From));
    const to = str(data && (data.to || data.To));
    const asOf = str(data && (data.asOf || data.AsOf)) || to;
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    if (!iso.test(from) || !iso.test(to)) return fail('حدد بداية الفترة ونهايتها بصيغة YYYY-MM-DD.');
    if (from > to) return fail('بداية الفترة بعد نهايتها.');
    return ok('reports.ifrs.get', { from, to, asOf });
}

function mapZeroPrice(data) {
    const from = str(data && (data.from || data.From));
    const to = str(data && (data.to || data.To));
    const customer = str(data && (data.customer || data.Customer));
    return ok('reports.zeroPrice.list', { from, to, customer });
}

function mapShiftHistory(data) {
    const from = str(data && (data.from || data.From));
    const to = str(data && (data.to || data.To));
    return ok('reports.shiftHistory.list', { from, to });
}

function mapShiftVariances() {
    return ok('shift.variance.list', {});
}

function mapArchive(data) {
    const kind = str(data && (data.kind || data.Kind)).trim() || 'invoices';
    const allowed = ['invoices', 'loads', 'collections', 'expenses'];
    if (!allowed.includes(kind)) return fail('نوع الأرشيف غير معروف.');
    // أمر الكمبيوتر المسجَّل بيقرا اسم التبويب من tab مش kind (Parity3_OpHandler.Group2.cs).
    return ok('archive.list', { tab: kind });
}

// تعديل سعر فاتورة صفرية من الويب: نفس أمر الكمبيوتر zeroPrice.editLine.
function mapZeroPriceEdit(data) {
    const id = num(data && (data.id || data.Id));
    if (!id) return fail('الفاتورة مش محددة.');
    const price = num(data && (data.newPrice !== undefined ? data.newPrice : data.price));
    if (!(price > 0)) return fail('اكتب سعر أكبر من صفر.');
    return ok('zeroPrice.editLine', {
        id,
        newPrice: price,
        newQty: num(data && (data.newQty !== undefined ? data.newQty : data.qty)),
        newWeight: num(data && (data.newWeight !== undefined ? data.newWeight : data.weight))
    });
}

function mapSettlements() { return ok('settlements.aging.list', {}); }
function mapSettingsSummary() { return ok('settings.summary.get', {}); }
function mapAiStatus() { return ok('ai.status.get', {}); }
function mapDashboardProfits() { return ok('dashboard.profits.get', {}); }
function mapNotifications() { return ok('notifications.list', {}); }
function mapPostingRules() { return ok('postingRules.list', {}); }

function mapEtaSettings() {
    return ok('settings.eta.get', {});
}

function mapDeletedList(data) {
    const table = str(data && (data.table || data.Table)).trim();
    return ok('deleted.list', { table });
}

function mapPartyList(kind) {
    return function () { return ok(kind === 'supplier' ? 'master.supplier.list' : 'master.customer.list', {}); };
}

function mapCustomerStatement(data) {
    const name = str(data && (data.name || data.Name)).trim();
    if (!name) return fail('حدد العميل الأول.');
    return ok('master.statement.customer', { name });
}

const MAP = {
    REPORT_PERIOD: mapReportPeriod,
    REPORT_STATEMENT_UNIFIED: mapPartyStatement,
    REPORT_STATEMENT_CUSTOMER: mapCustomerStatement,
    DAY_SUMMARY: mapDaySummary,
    LEDGER: mapLedger,
    ZERO_PRICE: mapZeroPrice,
    SHIFT_HISTORY: mapShiftHistory,
    SHIFT_VARIANCES: mapShiftVariances,
    ARCHIVE: mapArchive,
    ETA_SETTINGS: mapEtaSettings,
    ZERO_PRICE_EDIT: mapZeroPriceEdit,
    SETTLEMENTS: mapSettlements,
    SETTINGS_SUMMARY: mapSettingsSummary,
    AI_STATUS: mapAiStatus,
    DASHBOARD_PROFITS: mapDashboardProfits,
    NOTIFICATIONS: mapNotifications,
    POSTING_RULES: mapPostingRules,
    IFRS: mapIfrs,
    DELETED_RECORDS: mapDeletedList,
    LOAD_PROFIT: mapLoadProfit,
    MASTER_PARTY_LIST_CUSTOMER: mapPartyList('customer'),
    MASTER_PARTY_LIST_SUPPLIER: mapPartyList('supplier'),
    SHOP_VAT: mapShopVat,
    SHIFT_OPEN: mapShiftOpen,
    SHIFT_SUMMARY: mapShiftSummary,
    SHIFT_CLOSE: mapShiftClose,
    SALE_INVOICE: mapSale,
    DELETE_INVOICE: mapDeleteInvoice,
    LOAD_SUPPLY: mapLoadSupply,
    COLLECTION: mapCollection,
    DELETE_COLLECTION: mapDeleteCollection,
    EXPENSE: mapExpense,
    DELETE_EXPENSE: mapDeleteExpense,
    PURCHASE: mapPurchase,
    CRATE_DELIVERY: d => mapCrate(d, 'تسليم'),
    CRATE_RETURN: d => mapCrate(d, 'استرجاع'),
    WEIGHBRIDGE_TICKET: mapWeighbridge,
    EDIT_INVOICE: mapEditInvoice,
    SETTLE_VEHICLE: mapSettleVehicle,
    ADD_CUSTOMER: d => mapParty(d, true),
    ADD_SUPPLIER: d => mapParty(d, false),
    // البيانات الأساسية: نفس أوامر الكمبيوتر المسجَّلة في Parity3_OpHandler.MasterData.cs
    MASTER_CUSTOMER_SAVE: mapCustomerSave,
    MASTER_SUPPLIER_ADD: mapSupplierSave,
    MASTER_SUPPLIER_UPDATE: mapSupplierSave,
    MASTER_ITEM_ADD: mapItemSave,
    MASTER_ITEM_UPDATE: mapItemSave,
    MASTER_TOGGLE_CUST: mapMasterToggle,
    MASTER_TOGGLE_SUPP: mapMasterToggle,
    MASTER_DELETE: mapMasterDelete,
    MASTER_IMPORT: mapMasterImport,
    BANK_LIST: mapBankList,
    PAYROLL_LIST: mapPayrollList,
    CHECK_LIST: mapCheckList,
    COSTCENTER_LIST: mapCostCenterList,
    BANK_ADD: mapBankAdd,
    COSTCENTER_ADD: mapCostCenterAdd,
    ARCHIVE_RESTORE: mapArchiveRestore,
    ARCHIVE_RUN: mapRunArchive,
    USERS_LIST: mapUsersList,
    USER_SAVE: mapUserSave,
    USER_SET_ACTIVE: mapUserSetActive,
    USER_DELETE: mapUserDelete,
    FISCAL_YEARS: mapFiscalYears,
    FISCAL_CLOSE_MONTH: mapFiscalCloseMonth,
    FISCAL_CLOSE_YEAR: mapFiscalCloseYear,
    FISCAL_REOPEN: mapFiscalReopen,
    DAY_CLOSE: mapDayClose,
    DAY_REOPEN: mapDayReopen,
    DELETED_RESTORE: mapDeletedRestore,
    CASH_INJECT: mapCashInject,
    VEHICLE_DELETE: mapVehicleDelete,
    MASTER_TEMPLATE: mapImportTemplate,
    MASTER_GRADE_LIST: mapGradeList,
    MASTER_CRATE_LIST: mapCrateList,
    MASTER_GRADE_ADD: mapGradeAdd,
    MASTER_GRADE_DELETE: mapGradeDelete,
    MASTER_CRATE_SAVE: mapCrateSave,
    MASTER_CRATE_DELETE: mapCrateDelete
};

/**
 * ترجمة زر ويب إلى أمر موجود.
 * @returns {{opType:string,payload:object}|{error:{message:string}}}
 */
// «فاضي» يعني مفيش سعر اتكتب، مش صفر مقصود.
function isBlank(v) {
    if (v === undefined || v === null) return true;
    if (typeof v === 'string' && v.trim() === '') return true;
    const n = Number(v);
    return !Number.isFinite(n);
}

function mapAction(actionType, data) {
    const fn = MAP[str(actionType)];
    if (!fn) return fail('نوع العملية غير معروف.');
    return fn(data || {});
}

module.exports = { mapAction, inferIsByCrate, ACTIONS: Object.keys(MAP) };
