// -----------------------------------------------------------------------------
// zero-invoice.js — قاعدة صاحب العمل (ديسمبر 2026):
// الكتابة من الموبايل والويب تتقبل في **الفواتير الصفرية بس**، جديدة كانت أو محفوظة.
//
//   - فيها صنف واحد على الأقل سعره فاضي (null/صفر) → تتقبل وتتنفّذ عادي.
//   - كل أصنافها متسعّرة → تترفض برسالة واضحة، والحارس هنا في السيرفر مش في الواجهة بس.
//   - فاتورة فاضية مفيهاش أصناف → مفتوحة (لسه بتتكتب).
//   - الكمبيوتر: مفيش قيود جديدة (الحارس ده على قناة الموبايل والويب بس).
//   - الحذف: زي ما هو، ممنوع من الموبايل والويب (مش بند في القاعدة دي).
// -----------------------------------------------------------------------------
'use strict';
/*
 * zero-invoice.js — قرار الكتابة من الموبايل والويب للفواتير.
 *
 * قرار صاحب العمل (ديسمبر 2026، وبعدها تصحيح ١٩ ديسمبر):
 * كل الشاشات عرض فقط من الويب والموبايل **ما عدا الفواتير والفواتير الصفرية**.
 * يعني الفاتورة العادية (كل أصنافها متسعّرة) تتكتب وتتحفظ من الويب زي الفاتورة الصفرية بالظبط —
 * نفس الطابور ونفس أوامر الكمبيوتر ونفس التأكيدات. القاعدة القديمة اللي كانت بترفض
 * «كل الأصناف متسعّرة» اتشالت.
 *
 * اللي لسه مقفول زي ما هو: الحذف، التحصيل، المصروفات، وكل عملية تانية (write-gate.js).
 */

// الأوامر اللي بتكتب فاتورة. أي أمر تاني (تحصيل، مصروف، حذف، توريد...) مش داخل القاعدة دي،
// فبيترفض بالرسالة القديمة بتاعة «الكتابة متوقفة».
const INVOICE_WRITE = {
    'sale.add': 'create',
    'sale.edit': 'edit',
    'invoice.editFull': 'edit',
    'invoice.save': 'create',
};

const REJECT_MESSAGE = 'الفاتورة كل أصنافها متسعّرة، تتعدل من الكمبيوتر بس.';
// قرار صاحب العمل (ديسمبر 2026): رسالة الميزة المقفولة بقت «هتبقى متاحة في التحديثات القادمة».
// الرفض نفسه ما اتغيّرش: 403 زي ما هو، اللي اتغيّر النص اللي المستخدم بيشوفه.
const BLOCKED_MESSAGE = 'الميزة دي هتبقى متاحة في التحديثات القادمة.';

const TOLERANCE = 0.005;

function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

function lineValue(it) {
    if (!it || typeof it !== 'object') return 0;
    const price = num(it.price !== undefined ? it.price : (it.Price !== undefined ? it.Price : it.unitPrice));
    const qty = num(it.qty !== undefined ? it.qty : (it.Qty !== undefined ? it.Qty : it.quantity));
    const weight = num(it.weight !== undefined ? it.weight : (it.Weight !== undefined ? it.Weight : it.netWeight));
    const discount = num(it.discount !== undefined ? it.discount : (it.Discount !== undefined ? it.Discount : it.discountAmount));
    // نفس منطق الفاتورة على الكمبيوتر: الوزن لو موجود، وإلا العدد
    const base = weight !== 0 ? weight : qty;
    return (base * price) - discount;
}

/** إجمالي الفاتورة من سطور الأمر (مش بناخد رقم جاهز من الواجهة). */
function totalOf(payload) {
    if (!payload || typeof payload !== 'object') return 0;
    const items = Array.isArray(payload.items) ? payload.items
        : Array.isArray(payload.Items) ? payload.Items
            : (Array.isArray(payload.lines) ? payload.lines : []);
    if (!items.length) return 0;
    return items.reduce((s, it) => s + lineValue(it), 0);
}

function invoiceNoOf(payload) {
    if (!payload || typeof payload !== 'object') return '';
    return String(payload.invoiceNo || payload.InvoiceNo || payload.docNo || '').trim();
}

/** إجمالي فاتورة محفوظة من لقطة السحابة (recent_sales) بالرقم. */
function storedTotal(agency, invoiceNo) {
    if (!agency || !invoiceNo) return null;
    const rows = Array.isArray(agency.recent_sales) ? agency.recent_sales : [];
    const row = rows.find((r) => String((r && (r.InvoiceNo || r.invoiceNo)) || '') === invoiceNo);
    if (!row) return null;
    const v = num(row.GrandTotal !== undefined ? row.GrandTotal : row.grandTotal);
    return v;
}

/**
 * سعر «فاضي» = null، أو الحقل مش موجود أصلاً، أو نص فاضي.
 * **الصفر رقم متسعّر** (سعر صفر مقصود) — فاتورة كل أصنافها بسعر صفر مقفولة زي أي فاتورة مسعّرة.
 */
function isUnpriced(it) {
    if (!it || typeof it !== 'object') return true;
    // الويب بيرسل السعر رقم (0 لما يكون فاضي)، فبيتحفظ علم السطر الأصلي:
    // «السعر كان فاضي» غير «السعر صفر بشكل مقصود».
    if (it.priceMissing === true || it.PriceMissing === true) return true;
    const raw = it.price !== undefined ? it.price
        : it.Price !== undefined ? it.Price
            : it.unitPrice !== undefined ? it.unitPrice
                : it.UnitPrice;
    if (raw === undefined || raw === null) return true;
    if (typeof raw === 'string' && raw.trim() === '') return true;
    const n = Number(raw);
    if (!Number.isFinite(n)) return true;   // نص مش رقم: نعتبره فاضي مش مسعّر
    return false;                            // أي رقم — حتى الصفر — متسعّر
}

function itemsOf(payload) {
    if (!payload || typeof payload !== 'object') return [];
    if (Array.isArray(payload.items)) return payload.items;
    if (Array.isArray(payload.Items)) return payload.Items;
    if (Array.isArray(payload.lines)) return payload.lines;
    return [];
}

/**
 * القرار: أي أمر بيكتب فاتورة مسموح — مسعّرة أو صفرية أو فاضية.
 * أي أمر تاني (حذف/تحصيل/مصروف...) مش من شغل الملف ده، فبيترفض برسالة الميزة المقفولة.
 * @param {{action:string,payload:object}} op
 * @param {object} agency لقطة الوكالة (مش مستخدمة هنا)
 */
function decide(op, agency) {
    const action = String((op && op.action) || '').trim();
    const kind = INVOICE_WRITE[action];
    if (!kind) {
        return { allow: false, code: 'mobile_read_only', message: BLOCKED_MESSAGE };
    }

    const payload = (op && op.payload) || {};
    const items = itemsOf(payload);
    const unpriced = items.filter(isUnpriced).length;

    // الفاتورة مسموحة دايماً (قرار صاحب العمل). بنرجّع الأرقام للعرض والتسجيل بس.
    return { allow: true, code: 'invoice_ok', message: '', items: items.length, unpriced };
}

module.exports = { decide, totalOf, lineValue, isUnpriced, itemsOf, INVOICE_WRITE, REJECT_MESSAGE, BLOCKED_MESSAGE, TOLERANCE };
