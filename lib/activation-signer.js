'use strict';
/*
 * توقيع مفتاح تفعيل على السيرفر بعد دفع ناجح (قرار ١٩ ديسمبر: «العميل يدفع والبرنامج يشتغل»).
 *
 * - المفتاح الخاص هنا **مختلف** عن مفتاح صاحب البرنامج المحلي (اللي في الكيجن) وعمره ما بيطلع
 *   من السيرفر: بيتقرا من متغير بيئة MIZAN_SERVER_LICENSE_KEY.
 * - الصيغة بالحرف زي الكيجن: "MIZAN-" + base64(payload JSON) + "." + base64(توقيع RSA PKCS#1 SHA-256).
 * - نفس ترتيب خصائص الـpayload، والحقول الاختيارية بتتكتب بس لما تكون ليها قيمة
 *   (Devices/Months = 0 وPerm = null مش بيتكتبوا) عشان المفاتيح تفضل متوافقة مع اللي البرامج بتتحقق منه.
 */
const crypto = require('crypto');

function normalizePem(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    if (text.indexOf('-----BEGIN') >= 0) return text.replace(/\\n/g, '\n');
    return text;
}

function privateKey(env) {
    const source = env || process.env;
    return normalizePem(source.MIZAN_SERVER_LICENSE_KEY || '');
}

function ready(env) {
    return privateKey(env).length > 0;
}

/** بناء نص الـpayload بنفس ترتيب الكيجن بالحرف. */
function buildPayload(input) {
    const parts = [];
    parts.push('"MachineId":' + JSON.stringify(String(input.machine_id || '')));
    parts.push('"ClientName":' + JSON.stringify(String(input.client_name || '')));
    parts.push('"Type":' + JSON.stringify(String(input.type || 'TRIAL')));
    parts.push('"Expiry":' + JSON.stringify(String(input.expiry || '')));
    parts.push('"Issued":' + JSON.stringify(String(input.issued || new Date().toISOString().slice(0, 10))));
    if (input.perm) parts.push('"Perm":' + JSON.stringify(String(input.perm)));
    const devices = Number(input.devices || 0);
    if (devices > 0) parts.push('"Devices":' + devices);
    const months = Number(input.months || 0);
    if (months > 0) parts.push('"Months":' + months);
    return '{' + parts.join(',') + '}';
}

/** توقيع مفتاح. بيرمي استثناء لو المفتاح الخاص مش موجود أو غير صالح. */
function sign(input, env) {
    const pem = privateKey(env);
    if (!pem) throw new Error('MIZAN_SERVER_LICENSE_KEY مش موجود');
    const payloadJson = buildPayload(input);
    const payloadBytes = Buffer.from(payloadJson, 'utf8');
    const signature = crypto.sign('sha256', payloadBytes, {
        key: pem,
        padding: crypto.constants.RSA_PKCS1_PADDING
    });
    return 'MIZAN-' + payloadBytes.toString('base64') + '.' + signature.toString('base64');
}

/** فك مفتاح والتحقق منه بمفتاح عام (للفحوص وللاستخدام الداخلي). */
function verify(key, publicPem) {
    const text = String(key || '');
    if (text.indexOf('MIZAN-') !== 0) return { ok: false, reason: 'prefix' };
    const rest = text.slice(6);
    const dot = rest.lastIndexOf('.');
    if (dot <= 0) return { ok: false, reason: 'format' };
    const payloadBytes = Buffer.from(rest.slice(0, dot), 'base64');
    const signature = Buffer.from(rest.slice(dot + 1), 'base64');
    let ok = false;
    try {
        ok = crypto.verify('sha256', payloadBytes, { key: publicPem, padding: crypto.constants.RSA_PKCS1_PADDING }, signature);
    } catch (err) {
        return { ok: false, reason: 'verify_error' };
    }
    let payload = null;
    try { payload = JSON.parse(payloadBytes.toString('utf8')); } catch (err) { payload = null; }
    return { ok, payload, payload_json: payloadBytes.toString('utf8') };
}

module.exports = { ready, sign, verify, buildPayload, normalizePem };
