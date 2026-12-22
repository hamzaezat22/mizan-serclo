'use strict';
/*
 * write-gate.js — البوابة الواحدة لكل عملية كتابة من الويب والموبايل.
 *
 * قرار صاحب العمل (ديسمبر 2026): كل شاشة بتتنقل بزرايرها كاملة، وكل زرار وراه flag
 * واحد للعملية. كل الـflags مقفولة دلوقتي (عرض فقط)، ما عدا الفواتير والفواتير الصفرية.
 *
 * فتح عملية بعدين = تغيير قيمتها هنا من true/false، مفيش إعادة بناء ولا تعديل شاشة.
 * الشاشات بتقرا نفس الخريطة من السيرفر (GET /api/web/write-flags) وبتعرض الزرار المقفول
 * باهت وعليه 🔒 ورسالة الترقية.
 *
 * ملاحظة (تحديث ١٩ ديسمبر): الفواتير — مسعّرة أو صفرية — مفتوحة للكتابة من الويب والموبايل
 * زي ما صاحب البرنامج قرر. الحذف والتحصيل والمصروفات وباقي العمليات لسه مقفولة.
 * ملاحظة (تحديث ٢٢ ديسمبر): اتفتحت كمان تصفية الحمولة نقدًا، وإضافة عربية/دفع نولون،
 * واسترجاع سطر من سجل المحذوفات. أي حاجة تانية لسه مقفولة زي ما هي.
 */

const zeroInvoice = require('./zero-invoice');

// كل عملية كتابة معروفة في المنظومة. false = الزرار ظاهر ومعطّل.
const FLAGS = {
    // ===== مفتوحة (قرار صاحب العمل: الفواتير والفواتير الصفرية بس) =====
    'sale.add': true,
    'sale.edit': true,
    'invoice.editFull': true,
    'invoice.save': true,
    'zeroPrice.editLine': true,

    // قرار صاحب العمل (٢٢ ديسمبر ٢٠٢٦): فتح أربع عمليات بس من الموبايل والويب —
    // تصفية الحمولة نقدًا، إضافة عربية/دفع نولون، واسترجاع سطر من سجل المحذوفات.
    'consignment.payDue': true,
    'vehicle.add': true,
    'vehicle.payFreight': true,
    'deleted.restore': true,

    // ===== مقفولة للعرض فقط دلوقتي =====
    'invoice.delete': false,
    'collection.add': false,
    'collection.edit': false,
    'collection.delete': false,
    'expense.add': false,
    'expense.edit': false,
    'expense.delete': false,
    'treasury.cashInjection': false,
    'purchase.add': false,
    'purchase.delete': false,
    'crate.delivery': false,
    'crate.return': false,
    'crate.edit': false,
    'crate.delete': false,
    'vehicle.edit': false,
    'vehicle.delete': false,
    'vehicle.settle': false,
    'vehicle.advance': false,
    'vehicle.transfer': false,
    'vehicle.archive': false,
    'load.addWastage': false,
    'load.editSettlementPrice': false,
    'shift.open': false,
    'shift.close': false,
    'shift.reopen': false,
    'weighbridge.ticket': false,
    'banking.accountsManage': false,
    'checks.manage': false,
    'settlement.execute': false,
    'fiscal.closeYear': false,
    'day.freeze': false,
    'day.reopen': false,
    'master.customer.edit': false,
    'master.supplier.add': false,
    'master.supplier.edit': false,
    'master.item.add': false,
    'master.item.edit': false,
    'master.item.delete': false,
    'master.grade.add': false,
    'master.grade.delete': false,
    'master.crateType.add': false,
    'master.crateType.edit': false,
    'master.crateType.delete': false,
    'master.delete': false,
    'archive.restore': false,
    'archive.restoreEntry': false,
    'archive.manual': false,
    'users.add': false,
    'users.edit': false,
    'users.delete': false,
    'employees.add': false,
    'employees.edit': false,
    'employees.delete': false,
    'salary.pay': false,
    'settings.identity': false,
    'settings.vat': false,
    'settings.printers': false,
    'settings.scales': false,
    'settings.invoiceDesigner': false,
    'customScreen.create': false,
    'customScreen.delete': false,
    'customScreen.data': false,
    'backup.create': false,
    'backup.restore': false,
    'import.excel': false,
    'export.excel': false,
    'ai.train': false,
    'ai.fixRules': false,
    'ai.reset': false,
    'sql.run': false,
};

const LOCKED_MESSAGE = 'الميزة دي هتبقى متاحة في التحديثات القادمة.';

/** هل العملية مفتوحة؟ (المجهولة مقفولة — fail-closed). */
function isOpen(action) {
    return FLAGS[String(action || '').trim()] === true;
}

/** نفس شكل القرار اللي zero-invoice بيرجّعه: {allow, code, message}. */
function decide(op, agency) {
    const action = String((op && op.action) || '').trim();
    if (zeroInvoice.INVOICE_WRITE[action]) {
        return zeroInvoice.decide(op, agency);
    }

    if (isOpen(action)) {
        return { allow: true, code: 'write_open', message: '' };
    }

    return { allow: false, code: 'mobile_read_only', message: LOCKED_MESSAGE };
}

/** الخريطة اللي الشاشات بتقراها عشان تعرض الزرار مقفول/مفتوح من غير إعادة بناء. */
function flags() {
    return Object.assign({}, FLAGS);
}

module.exports = { decide, flags, isOpen, FLAGS, LOCKED_MESSAGE };
