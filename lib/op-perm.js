'use strict';
/*
 * op-perm.js — بند الترخيص لكل أمر (opType) بيدخل طابور الأوامر من الهاتف أو من الويب.
 *
 * ليه: بوابة الترخيص على السيرفر كانت بتقفل الباقة كلها بس (Feature_Mobile للهاتف،
 * Feature_Web للويب)، والويب عنده جدول ACTION_PERM بيقفل البند نفسه، لكن مسار الهاتف
 * (/api/mobile/ops) ما كانش بيفحص بند الأمر خالص: أمر «تحصيل» من هاتف ترخيصه مفيهوش
 * «التحصيل» كان بيتطابور ويتنفّذ على الكمبيوتر، لأن الكمبيوتر بيفحص صلاحية الموظف
 * مش بند الترخيص وقت التنفيذ. يعني البند كان بيتقفل على الزر بس، مش على العملية.
 *
 * المفاتيح هنا كلها من license_catalog.json — نفس مفاتيح أزرار الكمبيوتر ونفس جدول
 * MobileActionPermissions على الهاتف ونفس ACTION_PERM على الويب. مفيش بند جديد، ومفيش
 * تغيير في اللي بيتقفل: نفس العملية بنفس البند على التلاتة.
 *
 * الأمر اللي مش في الجدول = مفتوح (fail-open) زي الأول، وما يتقفلش شغل بالغلط.
 */

const OP_PERM = {
    // الفواتير.
    'sale.add': 'POS_SaveInvoice',
    'invoice.save': 'POS_SaveInvoice',
    'sale.edit': 'Sales_EditInvoice',
    'invoice.editFull': 'Sales_EditInvoice',
    'invoice.delete': 'Sales_DeleteInvoice',
    'sales.deleteInvoice': 'Sales_DeleteInvoice',
    'zeroPrice.editLine': 'ZeroPrice_EditPrice',

    // التحصيل والمصروفات والمشتريات.
    'collection.add': 'Collections__BtnSaveCollectionClick',
    'collection.update': 'Collections__BtnSaveCollectionClick',
    'collection.delete': 'Collections__BtnDeleteColClick',
    'expense.add': 'Expenses__BtnSaveExpenseClick',
    'expense.save': 'Expenses__BtnSaveExpenseClick',
    'expense.delete': 'Expenses__BtnDeleteExpenseClick',
    'purchase.add': 'Purchases_Add',
    'purchase.delete': 'Purchases_Delete',

    // البرانيك والميزان وسيارات الأمانة.
    'crate.add': 'Crates__BtnSaveCrateClick',
    'crate.purchase': 'Crates__BtnSaveCrateClick',
    'crate.delete': 'Crates__BtnDeleteCrateClick',
    'weighbridge.add': 'Treasury_WeighbridgeTicket',
    'consignment.payDue': 'Vehicles_Settle',
    'consignment.resolveCommission': 'Loads__BtnResolveCommissionClick',
    'vehicle.add': 'VehicleSupply__BtnSaveVehicleClick',

    // الورديات والإقفال والأرشيف.
    'shift.open': 'Shift_OpenClose',
    'shift.close': 'Shift_OpenClose',
    'shift.variance.decide': 'ShiftVarianceDecide',
    'day.close': 'Day_Freeze',
    'day.reopen': 'Day_Reopen',
    'archive.restoreInvoice': 'Archive__BtnRestoreSelectedInvoiceClick',
    'archive.run': 'Manual_Archive',

    // البيانات الأساسية.
    'master.customer.save': 'MasterData__BtnSaveCustomerClick',
    'master.supplier.save': 'MasterData__BtnSaveSupplierClick',
    'master.item.save': 'MasterData__BtnSaveItemClick',
    'master.grade.add': 'MasterData__BtnAddGradeClick',
    'master.grade.delete': 'MasterData__BtnDeleteGradeClick',
    'master.crate.save': 'MasterData__BtnSaveCrateTypeClick',
    'master.crate.delete': 'MasterData__BtnDeleteCrateTypeClick',

    // البنوك والشيكات ومراكز التكلفة.
    'bank.add': 'BankingAndChecks__BtnSaveBankAccountClick',
    'bank.deposit': 'BankingAndChecks__BtnDepositCashToBankClick',
    'bank.withdraw': 'BankingAndChecks__BtnWithdrawBankToCashClick',
    'check.add': 'BankingAndChecks__BtnSaveCheckClick',
    'costCenter.add': 'BankingAndChecks__BtnSaveCostCenterClick',

    // المستخدمون والإعدادات والنسخ الاحتياطي.
    'user.save': 'Settings_Users__BtnCreateUserClick',
    'user.permissions': 'Settings_Users',
    'shop.vat.set': 'Settings_Vat',
    'backup.runArchive': 'Backup_Create',
};

/** البنود المطلوبة لأمر واحد: مصفوفة مفاتيح، أو فاضية لو الأمر مش في الجدول (مفتوح). */
function requirementForOp(opType) {
    const key = OP_PERM[String(opType == null ? '' : opType).trim()];
    return key ? [key] : [];
}

/**
 * أول أمر في الدفعة بنده مقفول في الترخيص. بيرجّع { opType, key } أو null.
 * الفحص على مستوى الأمر نفسه مش الدفعة كلها، عشان الرفض يقول اسم البند بالظبط.
 */
function firstDenied(list, allows) {
    for (const op of Array.isArray(list) ? list : []) {
        const opType = String((op && (op.opType || op.action)) || '').trim();
        const need = requirementForOp(opType);
        if (!need.length) continue;
        if (!allows(need[0])) return { opType, key: need[0] };
    }
    return null;
}

module.exports = { OP_PERM, requirementForOp, firstDenied };
