'use strict';
/*
 * الدفع بالكارت عبر Paymob (Accept) — لتجديد الترخيص.
 *
 * المسار الرسمي:
 *  ١) /api/auth/tokens            → توكن من الـAPI key (سيرفر فقط).
 *  ٢) /api/ecommerce/orders       → أوردر بالمبلغ بالقرش ورقم طلبنا (merchant_order_id).
 *  ٣) /api/acceptance/payment_keys → payment key مربوط بالتكامل والأوردر.
 *  ٤) العميل بيتحوّل لصفحة Paymob بـpayment_token (iframe لو متحدد، وإلا post_pay).
 *  ٥) Paymob بترجع callback فيه obj + hmac — بنتحقق بالـHMAC secret قبل أي تفعيل.
 *
 * قواعد ثابتة:
 *  - الـAPI key والـHMAC secret ما بيخرجوش من السيرفر ولا بيتحطوا في أي صفحة.
 *  - ما بيتفعّلش ترخيص إلا بعد HMAC صحيح + success=true + المبلغ مطابق.
 *  - نفس المعاملة لو وصلت مرتين ما بتفعّلش مرتين (hsetnx على رقم المعاملة).
 */
const crypto = require('crypto');

const BASE = process.env.PAYMOB_BASE_URL || 'https://accept.paymob.com';

// ترتيب حقول HMAC في رد المعاملة (TRANSACTION callback) — من توثيق Paymob، بالحرف.
const HMAC_FIELDS = [
    'amount_cents', 'created_at', 'currency', 'error_occured', 'has_parent_transaction', 'id',
    'integration_id', 'is_3d_secure', 'is_auth', 'is_capture', 'is_refunded', 'is_standalone_payment',
    'is_voided', 'order.id', 'owner', 'source_data.pan', 'source_data.sub_type', 'source_data.type', 'success'
];

function pick(obj, dotted) {
    return dotted.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);
}

function fieldValue(obj, dotted) {
    const v = pick(obj, dotted);
    if (v === null || v === undefined) return '';
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    return String(v);
}

// نفس الحقول بس بترتيب «processed callback» (فيه is_auto_captured وpending). Paymob عندها نوعين
// من الردود، وكل واحد له ترتيب مختلف — بنقبل أي واحد منهم بتوقيع صحيح، وما بنقبلش غير كده.
const HMAC_FIELDS_PROCESSED = [
    'amount_cents', 'created_at', 'currency', 'error_occured', 'has_parent_transaction', 'id',
    'integration_id', 'is_3d_secure', 'is_auto_captured', 'is_capture', 'is_refunded', 'is_standalone_payment',
    'is_voided', 'order.id', 'owner', 'pending', 'source_data.pan', 'source_data.sub_type', 'source_data.type', 'success'
];

function computeHmacWith(obj, secret, fields) {
    const payload = fields.map(f => fieldValue(obj, f)).join('');
    return crypto.createHmac('sha512', String(secret || '')).update(payload, 'utf8').digest('hex');
}

function computeHmac(obj, secret) {
    return computeHmacWith(obj, secret, HMAC_FIELDS);
}

function computeHmacProcessed(obj, secret) {
    return computeHmacWith(obj, secret, HMAC_FIELDS_PROCESSED);
}

function hmacOkWith(obj, received, secret, fields) {
    const got = String(received || '').trim().toLowerCase();
    if (!got || !/^[0-9a-f]+$/.test(got) || got.length % 2) return false;
    const want = computeHmacWith(obj, secret, fields);
    const a = Buffer.from(got, 'hex');
    const b = Buffer.from(want, 'hex');
    if (a.length !== b.length) return false;
    try { return crypto.timingSafeEqual(a, b); } catch (err) { return false; }
}

/** توقيع صحيح بأي من ترتيبَي Paymob (transaction أو processed). */
function hmacOk(obj, received, secret) {
    return hmacOkWith(obj, received, secret, HMAC_FIELDS) || hmacOkWith(obj, received, secret, HMAC_FIELDS_PROCESSED);
}

function create(d) {
    const deps = d || {};
    const env = deps.env || process.env;
    const fetchImpl = deps.fetchImpl || ((...args) => fetch(...args));

    const apiKey = () => String(env.PAYMOB_API_KEY || '').trim();
    const hmacSecret = () => String(env.PAYMOB_HMAC_SECRET || '').trim();
    const integrationId = () => Number(env.PAYMOB_INTEGRATION_ID || 0);
    const iframeId = () => String(env.PAYMOB_IFRAME_ID || '').trim();
    const currency = () => String(env.PAYMOB_CURRENCY || 'EGP').trim() || 'EGP';

    /** المفاتيح كاملة؟ (بدون الـiframe — لو مش موجود بنستخدم post_pay). */
    function ready() {
        return !!(apiKey() && hmacSecret() && integrationId() > 0);
    }

    async function postJson(path, body) {
        const res = await fetchImpl(BASE + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(body)
        });
        let data = null;
        try { data = await res.json(); } catch (err) { data = null; }
        if (!res.ok || !data) {
            const msg = (data && (data.message || data.detail || data.error)) || ('HTTP ' + res.status);
            throw new Error('paymob ' + path + ': ' + (typeof msg === 'string' ? msg : JSON.stringify(msg)));
        }
        return data;
    }

    /**
     * تجهيز عملية دفع. بيرجع {ok:true, order_id, payment_token, url?, post_url?}
     * أو {ok:false, message} لو المفاتيح ناقصة أو Paymob رفضت.
     */
    async function startPayment(input) {
        if (!ready()) return { ok: false, code: 'card_not_enabled', message: 'الدفع بالكارت لسه مش مفعّل.' };
        const amountCents = Math.round(Number(input.amount_cents || 0));
        if (!(amountCents > 0)) return { ok: false, code: 'bad_amount', message: 'المبلغ غير صالح.' };
        const merchantOrderId = String(input.merchant_order_id || '').trim();
        if (!merchantOrderId) return { ok: false, code: 'bad_order', message: 'رقم الطلب مطلوب.' };

        try {
            const auth = await postJson('/api/auth/tokens', { api_key: apiKey() });
            const token = auth && auth.token;
            if (!token) return { ok: false, code: 'auth_failed', message: 'تعذّر الاتصال ببوابة الدفع.' };

            const order = await postJson('/api/ecommerce/orders', {
                auth_token: token,
                delivery_needed: false,
                amount_cents: amountCents,
                currency: currency(),
                merchant_order_id: merchantOrderId,
                items: []
            });

            const billing = Object.assign({
                first_name: 'Mizan',
                last_name: 'Agency',
                phone_number: '+201000000000',
                email: 'billing@mizan.local',
                street: 'NA',
                building: 'NA',
                floor: 'NA',
                apartment: 'NA',
                city: 'NA',
                state: 'NA',
                country: 'EG',
                postal_code: 'NA'
            }, input.billing || {});

            const keyRes = await postJson('/api/acceptance/payment_keys', {
                auth_token: token,
                amount_cents: amountCents,
                expiration: 3600,
                order_id: order.id,
                billing_data: billing,
                currency: currency(),
                integration_id: integrationId()
            });

            const paymentToken = keyRes && keyRes.token;
            if (!paymentToken) return { ok: false, code: 'key_failed', message: 'تعذّر تجهيز صفحة الدفع.' };

            const out = { ok: true, order_id: order.id, payment_token: paymentToken };
            if (iframeId()) {
                out.url = BASE + '/api/acceptance/iframes/' + encodeURIComponent(iframeId())
                    + '?payment_token=' + encodeURIComponent(paymentToken);
            } else {
                // بدون iframe: الصفحة بتعمل POST فورم على post_pay بـpayment_token.
                out.post_url = BASE + '/api/acceptance/post_pay';
            }
            return out;
        } catch (err) {
            return { ok: false, code: 'paymob_error', message: 'بوابة الدفع رجّعت خطأ. جرّب تاني أو حوّل تحويل بنكي.', detail: String(err && err.message || err).slice(0, 300) };
        }
    }

    /** فحص رد Paymob كامل: التوقيع + النجاح + العملة + المبلغ. */
    function verifyCallback(obj, receivedHmac, expected) {
        if (!obj || typeof obj !== 'object') return { ok: false, code: 'no_obj' };
        if (!hmacOk(obj, receivedHmac, hmacSecret())) return { ok: false, code: 'bad_hmac' };
        if (obj.success !== true) return { ok: false, code: 'not_success' };
        if (obj.pending === true) return { ok: false, code: 'pending' };
        if (obj.is_refunded === true || obj.is_voided === true) return { ok: false, code: 'refunded_or_voided' };
        if (obj.error_occured === true) return { ok: false, code: 'error_occured' };
        const cur = String(obj.currency || '').toUpperCase();
        if (expected && expected.currency && cur !== String(expected.currency).toUpperCase()) return { ok: false, code: 'bad_currency' };
        const amount = Number(obj.amount_cents);
        if (expected && expected.amount_cents && amount !== Number(expected.amount_cents)) return { ok: false, code: 'bad_amount' };
        return { ok: true };
    }

    return { ready, startPayment, verifyCallback, hmacOk, computeHmac, currency, integrationId, iframeId, HMAC_FIELDS, BASE };
}

module.exports = { create, computeHmac, computeHmacProcessed, hmacOk, HMAC_FIELDS, HMAC_FIELDS_PROCESSED, BASE };
