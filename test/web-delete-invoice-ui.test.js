'use strict';
/*
 * اختبار سلوكي لدالة حذف الفاتورة في بوابة الويب، بالكود الحقيقي المستخرج من api/index.js
 * (مش نسخة مكتوبة بالإيد). بيشتغل في Node بدون متصفح وبدون أي اتصال: prompt/confirm/alert/toast
 * كلهم stubs، وsendAction/sendActionEx spy بيسجّل كل نداء.
 *
 * اللي بيتقاس:
 *  1) «إلغاء» في سؤال الخيارات: صفر نداءات متابعة.
 *  2) «مرتجع كامل» (الخيار ١): صفر نداءات + رسالة الشرح.
 *  3) «حذف الاثنين» لما canDeleteTogether=false: صفر نداءات + رسالة المنع.
 *  4) «حذف الفاتورة فقط»: نداء واحد بالضبط بـ returnChoice=DeleteInvoiceOnly.
 *  5) نص الصندوق المعروض (الـprompt) بيتطبع كامل كدليل.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'index.js'), 'utf8');
const start = src.indexOf('async function deleteInvoiceAction(invNo) {');
assert.ok(start > 0, 'دالة حذف الفاتورة مش موجودة في api/index.js');
let depth = 0, end = -1;
for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
}
const fnSrc = src.slice(start, end);

// بيئة الاختبار: نفس أسماء الدوال المستخدمة جوّه الكود الحقيقي
function run({ hasReturns, canDeleteTogether, answers, chooser }) {
    const calls = [];
    const toasts = [], alerts = [], prompts = [], choiceSeen = [];
    const queue = answers.slice();
    const env = {
        sendActionEx: async (type, data) => {
            calls.push({ fn: 'sendActionEx', type, data });
            return { ok: false, result: { status: 'rejected', message: '[HAS_RETURNS] ' + JSON.stringify(hasReturns) } };
        },
        sendAction: async (type, data) => {
            calls.push({ fn: 'sendAction', type, data });
            return true;
        },
        prompt: (msg, def) => { prompts.push(msg); const a = queue.shift(); return a === undefined ? null : a; },
        chooser: async (info) => { choiceSeen.push(info); return chooser === undefined ? null : chooser; },
        confirm: () => true,
        alert: m => alerts.push(m),
        toast: (m, ok) => toasts.push(m),
    };
    const body = fnSrc
        .replace('sendActionEx(', 'env.sendActionEx(')
        .replace('await sendAction(', 'await env.sendAction(')
        .replace(/([^.\w])prompt\(/g, '$1env.prompt(')
        .replace(/([^.\w])confirm\(/g, '$1env.confirm(')
        .replace(/([^.\w])alert\(/g, '$1env.alert(')
        .replace(/([^.\w])toast\(/g, '$1env.toast(');
    const fn = new Function('env', 'return (async () => { const mizanReturnChoiceDialog = env.chooser; const deleteInvoiceAction = ' + body + '; await deleteInvoiceAction("1001"); })();');
    return fn(env).then(() => ({ calls, toasts, alerts, prompts, choiceSeen }));
}

const fixture = {
    invoiceNo: '1001', isPurchase: false, canDeleteTogether: true,
    returns: [{ invoiceNo: '1002', totalAbs: 400, date: '2026-12-16', hasDownstreamPayments: false, downstreamDescription: '', dateLocked: false, alsoOffsetsOtherInvoices: false }],
};

(async () => {
    // ١) إلغاء: كلمة السر ثم تأكيد الحذف ثم «٤» في الخيارات
    let r = await run({ hasReturns: fixture, canDeleteTogether: true, answers: ['DEL123'], chooser: null });
    assert.strictEqual(r.calls.filter(c => c.fn === 'sendAction').length, 0, 'الإلغاء ما يبعتش أي أمر متابعة');
    console.log('PASS  إلغاء: صفر أوامر متابعة');

    // ٢) مرتجع كامل: مفيش حذف ومفيش أمر + رسالة شرح
    r = await run({ hasReturns: fixture, canDeleteTogether: true, answers: ['DEL123'], chooser: 'full' });
    assert.strictEqual(r.calls.filter(c => c.fn === 'sendAction').length, 0, 'مرتجع كامل ما يبعتش أمر');
    if (!(r.alerts.length === 1 && /مرتجعاً بنفس العميل/.test(r.alerts[0]))) {
        console.log('DEBUG prompts=', JSON.stringify(r.prompts));
        console.log('DEBUG calls=', JSON.stringify(r.calls));
        console.log('DEBUG alerts=', JSON.stringify(r.alerts), 'toasts=', JSON.stringify(r.toasts));
    }
    assert.ok(r.alerts.length === 1 && /مرتجعاً بنفس العميل/.test(r.alerts[0]), 'رسالة شرح المرتجع الكامل');
    console.log('PASS  مرتجع كامل: صفر أوامر + رسالة شرح');

    // ٣) حذف الاثنين ممنوع (مستندات لاحقة): صفر أمر + رسالة منع
    const blocked = { ...fixture, canDeleteTogether: false, returns: [{ ...fixture.returns[0], hasDownstreamPayments: true, downstreamDescription: 'عليه سند قبض' }] };
    r = await run({ hasReturns: blocked, canDeleteTogether: false, answers: ['DEL123'], chooser: 'both' });
    assert.strictEqual(r.calls.filter(c => c.fn === 'sendAction').length, 0, 'الممنوع ما يبعتش أمر');
    assert.ok(r.toasts.some(t => /لا يمكن حذف المرتجع مع الفاتورة/.test(t)), 'رسالة المنع');
    console.log('PASS  حذف الاثنين ممنوع: صفر أوامر + رسالة منع');

    // ٤) حذف الفاتورة فقط: أمر واحد بالضبط
    r = await run({ hasReturns: fixture, canDeleteTogether: true, answers: ['DEL123'], chooser: 'only' });
    const sends = r.calls.filter(c => c.fn === 'sendAction');
    assert.strictEqual(sends.length, 1, 'أمر واحد بالضبط');
    assert.strictEqual(sends[0].data.returnChoice, 'DeleteInvoiceOnly');
    assert.strictEqual(sends[0].data.InvoiceNo, '1001');
    console.log('PASS  حذف الفاتورة فقط: أمر واحد بـ DeleteInvoiceOnly');

    // ٥) النافذة بتاخد نفس تفاصيل المرتجع اللي جاية من الكمبيوتر (عشان تعرضها وتعطّل «حذف الاثنين»)
    r = await run({ hasReturns: fixture, canDeleteTogether: true, answers: ['DEL123'], chooser: null });
    assert.strictEqual(r.choiceSeen.length, 1, 'النافذة اتفتحت مرة واحدة');
    assert.strictEqual(r.choiceSeen[0].invoiceNo, '1001');
    assert.strictEqual(r.choiceSeen[0].returns[0].invoiceNo, '1002');
    assert.strictEqual(r.choiceSeen[0].canDeleteTogether, true);
    console.log('PASS  النافذة بتاخد تفاصيل المرتجع و canDeleteTogether');
})();
