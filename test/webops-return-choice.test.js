'use strict';
/*
 * اختبار معزول لترجمة زر حذف الفاتورة على الويب بعد إضافة خيارات المرتجع.
 * التشغيل: node test/webops-return-choice.test.js  (مش محتاج Redis ولا قاعدة بيانات — المapper دالة صافية)
 *
 * اللي بيتقاس:
 *  1) من غير اختيار: returnChoice = 'None' (يعني الكمبيوتر يرفض برمز [HAS_RETURNS] وما يحذفش حاجة).
 *  2) الاختيارين بيمروا زي ما هما: DeleteBoth / DeleteInvoiceOnly.
 *  3) بدون رقم فاتورة: خطأ صريح ومفيش أمر يتنفّذ (الإلغاء في الواجهة = مفيش نداء أصلاً).
 */
const assert = require('assert');
const { mapAction } = require('../lib/webops');

// ١) الافتراضي
let r = mapAction('DELETE_INVOICE', { InvoiceNo: '1001', deletePassword: 'x' });
assert.strictEqual(r.opType, 'sales.deleteInvoice', 'لازم يترجم لأمر الحذف الموجود');
assert.strictEqual(r.payload.returnChoice, 'None', 'الافتراضي None = ما فيش حذف قبل اختيار المستخدم');

// ٢) الاختيارين
const both = mapAction('DELETE_INVOICE', { InvoiceNo: '1001', deletePassword: 'x', returnChoice: 'DeleteBoth' });
assert.strictEqual(both.payload.returnChoice, 'DeleteBoth');
const only = mapAction('DELETE_INVOICE', { InvoiceNo: '1001', deletePassword: 'x', returnChoice: 'DeleteInvoiceOnly' });
assert.strictEqual(only.payload.returnChoice, 'DeleteInvoiceOnly');

// ٣) بدون رقم فاتورة: مفيش أمر
const bad = mapAction('DELETE_INVOICE', { deletePassword: 'x' });
assert.ok(bad.error && bad.error.message, 'لازم خطأ صريح');
assert.ok(!bad.opType, 'ما يتعملش أمر بدون رقم فاتورة');

// ٤) اختيار غير معروف ما يتحولش لأمر مختلف — بيتبعت زي ما هو والنوع الوحيد المسموح هو اللي الكمبيوتر بيفهمه
const weird = mapAction('DELETE_INVOICE', { InvoiceNo: '1001', deletePassword: 'x', returnChoice: 'SomethingElse' });
assert.strictEqual(weird.opType, 'sales.deleteInvoice');
assert.strictEqual(weird.payload.returnChoice, 'SomethingElse');

console.log('webops return-choice: PASS (4 groups)');
