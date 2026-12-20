'use strict';
/*
 * الدفع بالكارت (Paymob) في مسار تجديد الترخيص.
 *
 * اللي بيتقاس:
 *   - المفاتيح ناقصة → /api/renewal/card/intent بيرجع 501 card_not_enabled (الزرار يفضل مقفول).
 *   - المفاتيح موجودة → intent بيجهّز أوردر + payment key ويرجّع URL للدفع، ومفيش API key في الرد.
 *   - callback بتوقيع HMAC صحيح + success + مبلغ مطابق → الطلب بيتوافق عليه والترخيص بيتمدّد بالمدة.
 *   - callback متلاعب فيه (المبلغ اتغير بعد التوقيع) → 401 ومفيش أي تفعيل.
 *   - نفس المعاملة تاني (replay) → duplicate ومفيش تمديد تاني.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/paymob-renewal.test.js
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'test-admin-token-123';

const SECRET = 'test-hmac-secret-abc123';
const API_KEY = 'test-api-key-never-in-browser';
process.env.PAYMOB_API_KEY = API_KEY;
process.env.PAYMOB_HMAC_SECRET = SECRET;
process.env.PAYMOB_INTEGRATION_ID = '4160957';

// شبكة وهمية: Paymob مش بتتنادى في الاختبار، بس الردود بتحاكي شكلها الحقيقي.
let fetchCalls = [];
global.fetch = async function (url, opts) {
    fetchCalls.push({ url: String(url), body: JSON.parse((opts && opts.body) || '{}') });
    const u = String(url);
    if (u.endsWith('/api/auth/tokens')) return { ok: true, status: 200, json: async () => ({ token: 'auth-token-1' }) };
    if (u.endsWith('/api/ecommerce/orders')) return { ok: true, status: 200, json: async () => ({ id: 987654 }) };
    if (u.endsWith('/api/acceptance/payment_keys')) return { ok: true, status: 200, json: async () => ({ token: 'pay-key-xyz' }) };
    return { ok: false, status: 500, json: async () => ({ message: 'unexpected ' + u }) };
};

const handler = require('../api/index.js');
const licensing = require('../lib/licensing');
const paymob = require('../lib/paymob');
const activationSigner = require('../lib/activation-signer');

// مفتاح توقيع السيرفر للاختبار (مش مفتاح صاحب البرنامج).
const serverPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const serverPrivatePem = serverPair.privateKey.export({ type: 'pkcs8', format: 'pem' });
const serverPublicPem = serverPair.publicKey.export({ type: 'spki', format: 'pem' });
process.env.MIZAN_SERVER_LICENSE_KEY = serverPrivatePem;
const { __store, Redis } = require('@upstash/redis');

const KEY = 'AGENCY-PAYMOB-KEY';
const MACHINE = 'AAAA-1111-BBBB-2222';
const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};
__store.set(`keyidx:${KEY}`, 'owner-' + KEY);
__store.set(`terms_accepted:${KEY}`, '1');
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة الدفع بالكارت',
    users: [{ Id: 9, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }]
});

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 240) : '')); } };

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const testKeyXml = '<RSAKeyValue><Modulus>' + Buffer.from(jwk.n, 'base64url').toString('base64')
    + '</Modulus><Exponent>' + Buffer.from(jwk.e, 'base64url').toString('base64') + '</Exponent></RSAKeyValue>';
const testKeyPath = path.join(os.tmpdir(), 'mizan-paymob-' + process.pid + '.xml');
fs.writeFileSync(testKeyPath, testKeyXml);

function trialKey(expiry) {
    const payload = { MachineId: MACHINE, ClientName: 'وكالة الدفع بالكارت', Type: 'TRIAL', Expiry: expiry, Issued: '2026-11-01' };
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = crypto.sign('sha256', bytes, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
    return 'MIZAN-' + bytes.toString('base64') + '.' + sig.toString('base64');
}

/** رد معاملة بشكل Paymob الحقيقي (نفس ترتيب حقول الـHMAC). */
function txnObj(over) {
    const base = {
        amount_cents: 75000,
        created_at: '2026-12-19T05:00:00.000000',
        currency: 'EGP',
        error_occured: false,
        has_parent_transaction: false,
        id: 771122,
        integration_id: 4160957,
        is_3d_secure: true,
        is_auth: false,
        is_capture: false,
        is_refunded: false,
        is_standalone_payment: true,
        is_voided: false,
        order: { id: 987654, merchant_order_id: '' },
        owner: 12345,
        source_data: { pan: '2346', sub_type: 'MasterCard', type: 'card' },
        success: true,
        pending: false
    };
    return Object.assign(base, over || {});
}

async function main() {
    const redis = new Redis();
    const lic = licensing.create({ redis, publicKeyPath: testKeyPath });
    const pm = paymob.create({ env: process.env });

    let server, base;
    await new Promise(res => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; res(); }); });
    const req = (method, url, body) => new Promise(resolve => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + url, { method, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, json: j, body: s }); });
        });
        r.on('error', () => resolve({ status: 0 }));
        if (data) r.write(data);
        r.end();
    });

    // ---------- ٠) الأساس ----------
    await lic.register(KEY, trialKey('2026-12-01'));
    await redis.set(`license_price:${KEY}`, 1500);
    ok('سعر التجديد للوكالة ١٥٠٠ جنيه', (await redis.get(`license_price:${KEY}`)) === 1500);

    // ---------- ١) مفاتيح ناقصة: الزرار يفضل مقفول ----------
    const savedKey = process.env.PAYMOB_API_KEY;
    delete process.env.PAYMOB_API_KEY;
    ok('بدون API key: paymob مش جاهز', pm.ready() === false);
    let res = await req('POST', '/api/renewal/card/intent', { request_id: 'R-NONE', months: 12 });
    ok('بدون مفاتيح: intent بيرجع 501 card_not_enabled', res.status === 501 && res.json && res.json.code === 'card_not_enabled', res);
    ok('والرسالة بترجّع للتحويل/المطور', res.json && String(res.json.message).includes('مش مفعّل'));
    process.env.PAYMOB_API_KEY = savedKey;
    ok('بعد رجوع المفاتيح: paymob جاهز', pm.ready() === true);

    // ---------- ٢) طلب تجديد ثم تجهيز دفع ----------
    res = await req('POST', '/api/renewal/request', { agency_key: KEY, machine_id: MACHINE, platform: 'desktop', note: 'عايز أجدد بالكارت' });
    ok('طلب تجديد اتقبل', res.status === 200 && res.json.success === true, res);
    const reqId = res.json.request.id;
    ok('الطلب عليه السعر السنوي ١٥٠٠', res.json.request.amount === 1500 && res.json.request.yearly === 1500, res.json.request);

    res = await req('POST', '/api/renewal/card/intent', { request_id: reqId, months: 6 });
    ok('intent بمفاتيح مضبوطة: 200', res.status === 200 && res.json.success === true, res);
    ok('بيرجّع صفحة دفع (post_pay) لما مفيش iframe', !!res.json.post_url && res.json.iframe === false, res.json);
    ok('ومعاه payment_token', res.json.payment_token === 'pay-key-xyz', res.json.payment_token);
    ok('مفيش API key ولا HMAC secret في الرد', !res.body.includes(API_KEY) && !res.body.includes(SECRET));
    ok('Paymob اتنادى ٣ مرات (auth + order + key)', fetchCalls.length === 3, fetchCalls.map(c => c.url));
    const orderCall = fetchCalls.find(c => c.url.endsWith('/api/ecommerce/orders'));
    ok('٦ شهور من سعر سنوي ١٥٠٠ = 75000 قرش', orderCall && orderCall.body.amount_cents === 75000, orderCall && orderCall.body);
    ok('merchant_order_id = رقم طلب التجديد', orderCall && orderCall.body.merchant_order_id === reqId, orderCall && orderCall.body.merchant_order_id);
    const keyCall = fetchCalls.find(c => c.url.endsWith('/api/acceptance/payment_keys'));
    ok('payment key مربوطة بالتكامل 4160957', keyCall && keyCall.body.integration_id === 4160957, keyCall && keyCall.body.integration_id);

    // ---------- ٢ب) المدة بتغيّر المبلغ (سعر سنوي × الشهور ÷ ١٢) ----------
    fetchCalls = [];
    res = await req('POST', '/api/renewal/card/intent', { request_id: reqId, months: 24 });
    ok('٢٤ شهر = ضعف السعر السنوي (300000 قرش)', res.status === 200 && res.json.amount === 3000, res.json && res.json.amount);
    const oc24 = fetchCalls.find(c => c.url.endsWith('/api/ecommerce/orders'));
    ok('وPaymob اتبعتلها 300000 قرش', oc24 && oc24.body.amount_cents === 300000, oc24 && oc24.body);
    fetchCalls = [];
    res = await req('POST', '/api/renewal/card/intent', { request_id: reqId, months: 12 });
    const oc12 = fetchCalls.find(c => c.url.endsWith('/api/ecommerce/orders'));
    ok('١٢ شهر = السعر السنوي بالظبط (150000 قرش)', oc12 && oc12.body.amount_cents === 150000, oc12 && oc12.body);
    fetchCalls = [];
    res = await req('POST', '/api/renewal/card/intent', { request_id: reqId, months: 6 });
    ok('والرجوع ل٦ شهور = 75000 قرش', (fetchCalls.find(c => c.url.endsWith('/api/ecommerce/orders')) || {}).body.amount_cents === 75000, fetchCalls);

    // ---------- ٣) callback متلاعب فيه: مرفوض ----------
    // نسخة منفصلة: __store بترجّع نفس المرجع، فلازم ناخد صورة ثابتة للمقارنة.
    const before = JSON.parse(JSON.stringify(__store.get(`license_info:${KEY}`) || null));
    const good = txnObj({ order: { id: 987654, merchant_order_id: reqId } });
    const goodHmac = pm.computeHmac(good, SECRET);
    const tampered = txnObj({ amount_cents: 1, order: { id: 987654, merchant_order_id: reqId } });
    res = await req('POST', '/api/renewal/paymob/callback?hmac=' + goodHmac, { type: 'TRANSACTION', obj: tampered });
    ok('callback متلاعب في مبلغه: 401', res.status === 401 && res.json.code === 'bad_hmac', res);
    ok('ومفيش تمديد حصل', JSON.stringify(__store.get(`license_info:${KEY}`) || null) === JSON.stringify(before));

    res = await req('POST', '/api/renewal/paymob/callback?hmac=' + 'f'.repeat(128), { type: 'TRANSACTION', obj: good });
    ok('callback بتوقيع غلط: 401', res.status === 401, res);

    // ---------- ٤) callback سليم: تفعيل + تمديد ----------
    res = await req('POST', '/api/renewal/paymob/callback?hmac=' + goodHmac, { type: 'TRANSACTION', obj: good });
    ok('callback سليم: 200', res.status === 200 && res.json.success === true, res);
    ok('اتمدّد ٦ شهور', res.json.months === 6, res.json);
    const after = JSON.parse(JSON.stringify(__store.get(`license_info:${KEY}`) || null));
    ok('تاريخ الانتهاء اتغير', after && after.expiry !== (before && before.expiry), { before: before && before.expiry, after: after && after.expiry });
    const payRec = __store.get(`paymob_pay:${reqId}`);
    ok('سجل الدفع بقى paid', payRec && payRec.status === 'paid', payRec && payRec.status);
    const renewals = (__store.get('renewal_requests') || []);
    const thisReq = (Array.isArray(renewals) ? renewals : []).find(x => x && x.id === reqId);
    ok('طلب التجديد بقى approved', thisReq && thisReq.status === 'approved', thisReq && thisReq.status);

    // ---------- ٤ب) مفتاح التفعيل بعد الدفع ----------
    res = await req('GET', '/api/license/activation?key=' + KEY + '&machine_id=' + MACHINE);
    ok('بعد الدفع: السيرفر طلّع مفتاح للجهاز', res.status === 200 && res.json.success === true && typeof res.json.key === 'string', res.json && res.json.code);
    const issued = res.json.key;
    const checked = activationSigner.verify(issued, serverPublicPem);
    ok('المفتاح بيتحقق بمفتاح السيرفر العام', checked.ok === true, checked.reason);
    ok('جواه كود الجهاز الصح', checked.payload && checked.payload.MachineId === MACHINE, checked.payload);
    ok('وجواه تاريخ الانتهاء اللي بعد التمديد', checked.payload && checked.payload.Expiry === (__store.get(`license_info:${KEY}`) || {}).expiry, checked.payload && checked.payload.Expiry);
    ok('والصيغة بالحرف زي الكيجن (MIZAN-…base64.sig)', /^MIZAN-[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/.test(issued), issued.slice(0, 30));
    ok('الترتيب: MachineId, ClientName, Type, Expiry, Issued', (checked.payload_json || '').indexOf('"MachineId"') === 1 && (checked.payload_json || '').indexOf('"Issued"') > 0, checked.payload_json);
    ok('مش بيتحقق بمفتاح تاني', activationSigner.verify(issued, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' })).ok === false);

    res = await req('GET', '/api/license/activation?key=' + KEY + '&machine_id=OTHER-MACHINE');
    ok('جهاز ما دفعش: 404 not_paid', res.status === 404 && res.json.code === 'not_paid', res.json);

    const savedSignerKey = process.env.MIZAN_SERVER_LICENSE_KEY;
    delete process.env.MIZAN_SERVER_LICENSE_KEY;
    res = await req('GET', '/api/license/activation?key=' + KEY + '&machine_id=' + MACHINE);
    ok('من غير مفتاح توقيع: 501 signer_not_ready', res.status === 501 && res.json.code === 'signer_not_ready', res.json);
    process.env.MIZAN_SERVER_LICENSE_KEY = savedSignerKey;

    // ---------- ٤ج) وكالة ليها ترخيص بس مش في keyidx: لازم توصل لقرار «دفع/ما دفعش» ----------
    const LEGACY = 'AGENCY-LEGACY-NOKEYIDX';
    __store.set(`license_info:${LEGACY}`, { expiry: '2027-01-01' });
    res = await req('GET', '/api/license/activation?key=' + LEGACY + '&machine_id=' + MACHINE);
    ok('وكالة ليها license_info من غير keyidx: مش 401', res.status !== 401, res.status);
    ok('وبتوصل لقرار «ما دفعش» (404 not_paid)', res.status === 404 && res.json.code === 'not_paid', res.json);
    res = await req('GET', '/api/license/activation?key=NOPE-REALLY-UNKNOWN&machine_id=' + MACHINE);
    ok('وكود مش معروف خالص: لسه 401', res.status === 401, res.status);

    // ---------- ٥) نفس المعاملة تاني: مفيش تمديد تاني ----------
    const expiryAfterFirst = __store.get(`license_info:${KEY}`).expiry;
    res = await req('POST', '/api/renewal/paymob/callback?hmac=' + goodHmac, { type: 'TRANSACTION', obj: good });
    ok('replay: 200 duplicate', res.status === 200 && res.json.duplicate === true, res);
    ok('ومفيش تمديد تاني', __store.get(`license_info:${KEY}`).expiry === expiryAfterFirst, __store.get(`license_info:${KEY}`).expiry);

    // ---------- ٦) نجاح=false ما بيفعّلش ----------
    const failedObj = txnObj({ id: 771123, success: false, order: { id: 987654, merchant_order_id: reqId } });
    res = await req('POST', '/api/renewal/paymob/callback?hmac=' + pm.computeHmac(failedObj, SECRET), { type: 'TRANSACTION', obj: failedObj });
    ok('معاملة فاشلة: مرفوضة', res.status === 400 && res.json.code === 'not_success', res);

    // ---------- ٦ب) رد «processed» بترتيب حقول مختلف ----------
    const processed = txnObj({ id: 771124, pending: false, is_auto_captured: true, order: { id: 987654, merchant_order_id: reqId } });
    const procHmac = paymob.computeHmacProcessed(processed, SECRET);
    ok('رد processed بتوقيعه الصح: مقبول', pm.verifyCallback(processed, procHmac, null).ok === true);
    const procBad = Object.assign({}, processed, { amount_cents: 99 });
    ok('رد processed متلاعب فيه: مرفوض', pm.verifyCallback(procBad, procHmac, null).ok === false);
    ok('توقيع processed مش بيتبلع كتوقيع transaction', paymob.computeHmac(processed, SECRET) !== procHmac);

    // ---------- ٦ج) زرار الكارت بيظهر للعميل لما المفاتيح موجودة ----------
    res = await req('GET', '/api/renewal/info?key=' + KEY);
    ok('renewal/info بيقول الكارت متاح', res.json && res.json.pay && res.json.pay.card_enabled === true, res.json && res.json.pay);

    // ---------- ٧) صفحة الرجوع ----------
    res = await req('GET', '/renewal/return?success=true');
    ok('صفحة الرجوع بتقول تم استلام الدفع', res.status === 200 && res.body.includes('تم استلام الدفع'), res.status);
    res = await req('GET', '/renewal/return?success=false');
    ok('وصفحة الفشل بتقول الدفع لم يكتمل', res.body.includes('الدفع لم يكتمل'));

    server.close();
    try { fs.unlinkSync(testKeyPath); } catch { }
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('CRASH', e); process.exit(1); });
