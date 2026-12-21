'use strict';
/*
 * صفحة العميل /account = صفحة تراخيصه.
 *
 * اللي بيتقاس على السيرفر الحقيقي (api/index.js + lib/licensing.js + lib/billing.js + lib/client.js):
 *  ١) /api/account/me بيرجّع تراخيص الوكالة: كل جهاز بكوده ومنصته وتاريخه وحالته، ومفيش باقات
 *     اشتراك سحابي ولا مدفوعات قديمة في الرد.
 *  ٢) الحالات: نشط / قرب ينتهي / منتهي / موقوف / دائم — من تاريخ الجهاز نفسه، والإيقاف من سجل الوكالة.
 *  ٣) الوكالة التانية ما بتشوفش أجهزة غيرها.
 *  ٤) تسجيل الترخيص بيحفظ المنصة واسم الجهاز، والتسجيل التاني من غيرهم ما بيمسحهم.
 *  ٥) زرار التجديد بيدخل نفس مسار طلب التجديد الموجود (مبلغ + فودافون كاش/إنستاباي)،
 *     وطلب تاني لنفس الجهاز خلال ٢٤ ساعة بيترفض 429.
 *  ٦) صورة التحويل بتترفع على الطلب، والدفع بالكارت بيرجّع 501 لحد ما المفاتيح تبقى موجودة.
 *  ٧) الصفحة نفسها مفيهاش تبويب اشتراك ولا مدفوعات، وبتشتغل ومفتاح الاشتراك السحابي مقفول.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/account-licences.test.js
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'test-admin-token-123';
delete process.env.WEB_SUBSCRIPTION_ENABLED;

const handler = require('../api/index.js');
const licensing = require('../lib/licensing');
const subscriptions = require('../lib/subscriptions');
const { __store, Redis } = require('@upstash/redis');

const KEY = 'AGENCY-LIC-PAGE';
const OTHER = 'AGENCY-LIC-OTHER';
const scryptHash = (password, salt) => new Promise((res, rej) =>
    crypto.scrypt(password, salt, 64, (e, k) => (e ? rej(e) : res(k.toString('hex')))));
const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 260) : '')); } };

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const testKeyXml = '<RSAKeyValue><Modulus>' + Buffer.from(jwk.n, 'base64url').toString('base64')
    + '</Modulus><Exponent>' + Buffer.from(jwk.e, 'base64url').toString('base64') + '</Exponent></RSAKeyValue>';
const testKeyPath = path.join(os.tmpdir(), 'mizan-acclic-' + process.pid + '.xml');
fs.writeFileSync(testKeyPath, testKeyXml);

function token(payload) {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = crypto.sign('sha256', bytes, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
    return 'MIZAN-' + bytes.toString('base64') + '.' + sig.toString('base64');
}

const day = 86400000;
const iso = ms => new Date(ms).toISOString();
const dateOnly = ms => iso(ms).slice(0, 10);

async function seed() {
    __store.clear();
    // حساب سحابي (بيانات /account) — جلسة الويب بتتفتح من /api/login
    __store.set('user:owner', {
        username: 'owner', agency_name: 'شركة السعن', agency_key: KEY, salt: 'salt-acc-0001',
        password_hash: await scryptHash('sirr-owner', 'salt-acc-0001'), verified: true
    });
    for (const k of [KEY, OTHER]) {
        __store.set(`keyidx:${k}`, 'owner-' + k);
        __store.set(`terms_accepted:${k}`, '1');
        __store.set(`agency:${k}`, {
            agency_name: k === KEY ? 'شركة السعن' : 'وكالة تانية',
            users: [{ Id: 9, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }]
        });
    }
    // مبلغ التجديد للوكالة + أرقام التحويل
    __store.set(`license_price:${KEY}`, 500);
    __store.set('config:settings', {
        company_name: 'ميزان', currency: 'ج', trial_days: 7, grace_days: 3,
        plans: { monthly: { enabled: true, label: 'شهري', months: 1, price: 300 }, semi: { enabled: false, label: 'نصف سنوي', months: 6, price: 1600 }, yearly: { enabled: false, label: 'سنوي', months: 12, price: 3000 } },
        methods: { vodafone: { enabled: true, details: '01000000000' }, instapay: { enabled: true, details: 'mizan@instapay' }, bank: { enabled: false, details: '' }, card: { enabled: false } }
    });

    const now = Date.now();
    // جهازين كمبيوتر + موبايل منتهي
    __store.set(`license_device:${KEY}:PC-1`, {
        machine_id: 'PC-1', client_name: 'الفرع الأول', device_name: 'كمبيوتر الفرع الأول', platform: 'desktop',
        type: 'TRIAL', expiry: dateOnly(now + 200 * day), perm: '', devices_allowed: 3,
        registered_at: iso(now - 90 * day), last_seen: iso(now - 2 * 3600000)
    });
    __store.set(`license_device:${KEY}:PC-2`, {
        machine_id: 'PC-2', client_name: 'الفرع الثاني', device_name: 'كمبيوتر الفرع الثاني', platform: 'desktop',
        type: 'TRIAL', expiry: dateOnly(now + 10 * day), perm: '', devices_allowed: 3,
        registered_at: iso(now - 80 * day), last_seen: iso(now - 26 * 3600000)
    });
    __store.set(`license_device:${KEY}:PH-9`, {
        machine_id: 'PH-9', client_name: 'موبايل المالك', device_name: 'موبايل المالك', platform: 'mobile',
        type: 'TRIAL', expiry: dateOnly(now - 5 * day), perm: '', devices_allowed: 1,
        registered_at: iso(now - 60 * day), last_seen: iso(now - 5 * day)
    });
    // جهاز وكالة تانية: ما يظهرش عندنا
    __store.set(`license_device:${OTHER}:XX-1`, {
        machine_id: 'XX-1', device_name: 'جهاز بره', platform: 'desktop', type: 'PERM', expiry: '',
        registered_at: iso(now - day), last_seen: iso(now - day)
    });
}

let server, base;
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
                try { json = JSON.parse(s); } catch { /* صفحة HTML */ }
                resolve({ status: res.statusCode, json, text: s, headers: res.headers });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

// أصغر PNG صالح (1×1) لاختبار رفع صورة التحويل
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

async function main() {
    const redis = new Redis();
    const lic = licensing.create({ redis, publicKeyPath: testKeyPath });

    await seed();
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    const login = await call('POST', '/api/login', { username: 'owner', password: 'sirr-owner' });
    const sess = login.json && login.json.token;
    ok('دخول صاحب الحساب نجح (جلسة الويب)', !!sess, login.json);
    const auth = { Authorization: 'Bearer ' + sess };

    // ---------- ١) الرد: تراخيص بس ----------
    ok('مفتاح الاشتراك السحابي مقفول (الصفحة ما بتعتمدش عليه)', subscriptions.isEnabled({}) === false);
    let r = await call('GET', '/api/account/me', undefined, auth);
    ok('/api/account/me بيرجّع 3 أجهزة للوكالة', r.status === 200 && r.json && r.json.licences && r.json.licences.length === 3, r.json && r.json.licences && r.json.licences.length);
    ok('ومفيش باقات اشتراك في الرد', r.json && r.json.sub === undefined && r.json.cfg && r.json.cfg.plans === undefined, r.json && Object.keys(r.json));
    ok('ومفيش مدفوعات قديمة في الرد', r.json && r.json.payments === undefined, r.json && Object.keys(r.json));
    ok('ومفيش جهاز وكالة تانية', !r.json.licences.some(x => x.machine_id === 'XX-1'), r.json.licences.map(x => x.machine_id));

    const byId = {};
    (r.json.licences || []).forEach(x => { byId[x.machine_id] = x; });
    ok('PC-1: نشط', byId['PC-1'] && byId['PC-1'].state === 'active', byId['PC-1'] && byId['PC-1'].state);
    ok('PC-1: كمبيوتر وتاريخه بعيد (~200 يوم)', byId['PC-1'] && byId['PC-1'].platform === 'desktop' && byId['PC-1'].days_left >= 198 && byId['PC-1'].days_left <= 202, byId['PC-1'] && byId['PC-1'].days_left);
    ok('PC-2: قرب ينتهي (حوالي 10 أيام)', byId['PC-2'] && byId['PC-2'].state === 'expiring' && byId['PC-2'].days_left >= 9 && byId['PC-2'].days_left <= 12, byId['PC-2'] && [byId['PC-2'].state, byId['PC-2'].days_left]);
    ok('PH-9: منتهي', byId['PH-9'] && byId['PH-9'].state === 'expired', byId['PH-9'] && byId['PH-9'].state);
    ok('PH-9: منصته موبايل', byId['PH-9'] && byId['PH-9'].platform === 'mobile', byId['PH-9'] && byId['PH-9'].platform);
    ok('كل ترخيص شايل كود الوكالة', (r.json.licences || []).every(x => x.agency_key === KEY), (r.json.licences || []).map(x => x.agency_key));
    ok('الترتيب: آخر اتصال أول (PC-1 ثم PC-2)', r.json.licences[0].machine_id === 'PC-1' && r.json.licences[1].machine_id === 'PC-2', r.json.licences.map(x => x.machine_id));

    // ---------- ٢) الإيقاف لكل الوكالة ----------
    await lic.setDisabled(KEY, true, 'admin');
    r = await call('GET', '/api/account/me', undefined, auth);
    ok('الوكالة موقوفة: كل التراخيص «موقوف»', (r.json.licences || []).every(x => x.state === 'disabled'), (r.json.licences || []).map(x => x.state));
    await lic.setDisabled(KEY, false, 'admin');
    r = await call('GET', '/api/account/me', undefined, auth);
    ok('وبعد التشغيل رجعت حالاتها', byId['PC-1'] && (r.json.licences.find(x => x.machine_id === 'PC-1') || {}).state === 'active', (r.json.licences || []).map(x => x.state));

    // ---------- ٣) الصفحة نفسها ----------
    r = await call('GET', '/account');
    ok('صفحة /account بتفتح', r.status === 200, r.status);
    ok('فيها تبويب التراخيص', r.text.includes('تراخيصي'), r.status);
    ok('ومفيش تبويب «الاشتراك والدفع»', !r.text.includes('الاشتراك والدفع'));
    ok('ومفيش تبويب «المدفوعات»', !r.text.includes('🧾 المدفوعات'));
    ok('وفيها زرار تجديد لكل ترخيص', r.text.includes('تجديد / ترقية الترخيص'));
    ok('وفيها رفع صورة التحويل', r.text.includes('صورة التحويل'));
    ok('وبتقرا التراخيص من /api/account/me', r.text.includes('/api/account/me'));

    // ---------- ٤) تسجيل ترخيص جديد بمنصة ----------
    const phoneTok = token({ MachineId: 'PH-2', ClientName: 'موبايل تاني', Type: 'TRIAL', Expiry: dateOnly(Date.now() + 30 * day), Issued: '2026-12-19' });
    const reg = await lic.register(KEY, phoneTok, { platform: 'mobile', device_name: 'موبايل الكاشير' });
    ok('تسجيل ترخيص موبايل نجح', reg.ok === true, reg);
    const rec = __store.get(`license_device:${KEY}:PH-2`);
    ok('المنصة واسم الجهاز اتحفظوا', rec && rec.platform === 'mobile' && rec.device_name === 'موبايل الكاشير', rec);
    const reg2 = await lic.register(KEY, phoneTok);
    const rec2 = __store.get(`license_device:${KEY}:PH-2`);
    ok('تسجيل تاني من غير منصة ما بيمسحش المنصة', reg2.ok && rec2 && rec2.platform === 'mobile', rec2 && rec2.platform);
    r = await call('GET', '/api/account/me', undefined, auth);
    ok('والجهاز الجديد ظهر في الصفحة', (r.json.licences || []).some(x => x.machine_id === 'PH-2' && x.platform === 'mobile'), (r.json.licences || []).map(x => x.machine_id));

    // ---------- ٥) طلب التجديد من زرار الترخيص ----------
    r = await call('POST', '/api/renewal/request', { agency_key: KEY, agency_name: 'شركة السعن', machine_id: 'PH-9', platform: 'mobile', note: 'الموبايل منتهي' });
    ok('طلب تجديد للموبايل المنتهي اتقبل', r.status === 200 && r.json && r.json.success === true, { status: r.status, json: r.json });
    ok('المبلغ من السيرفر = 500', r.json && r.json.amount === 500, r.json && r.json.amount);
    ok('وأرقام فودافون كاش/إنستاباي راجعة', r.json && r.json.pay && r.json.pay.vodafone === '01000000000' && r.json.pay.instapay === 'mizan@instapay', r.json && r.json.pay);
    ok('والطلب متسجل بكود الجهاز ومنصته', r.json.request && r.json.request.machine_id === 'PH-9' && r.json.request.platform === 'mobile', r.json && r.json.request);
    const reqId = r.json.request && r.json.request.id;

    r = await call('POST', '/api/renewal/request', { agency_key: KEY, machine_id: 'PH-9', platform: 'mobile' });
    ok('طلب تاني لنفس الجهاز فوراً: منع دبل كليك 429', r.status === 429 && r.json.code === 'renewal_duplicate', { status: r.status, json: r.json });

    r = await call('POST', '/api/renewal/request', { agency_key: KEY, machine_id: 'PC-2', platform: 'desktop' });
    ok('طلب لجهاز تاني مقبول (التكرار لكل جهاز)', r.status === 200, { status: r.status, json: r.json });

    // ---------- ٦) صورة التحويل والكارت ----------
    r = await call('POST', '/api/renewal/receipt', { agency_key: KEY, request_id: reqId, image: 'data:image/png;base64,' + PNG_1PX });
    ok('صورة التحويل اترفعت على الطلب', r.status === 200 && r.json.success === true, { status: r.status, json: r.json });

    r = await call('POST', '/api/renewal/receipt', { agency_key: OTHER, request_id: reqId, image: 'data:image/png;base64,' + PNG_1PX });
    ok('وكالة تانية ما تقدرش ترفع على طلب غيرها', r.status === 404, { status: r.status, json: r.json });

    r = await call('POST', '/api/renewal/card/intent', { agency_key: KEY, request_id: reqId });
    ok('الدفع بالكارت: 501 لحد ما مفاتيح Paymob تبقى موجودة', r.status === 501 && r.json.code === 'card_not_enabled', { status: r.status, json: r.json });

    // ---------- ٧) الصفحة عرض بس ----------
    const before = JSON.stringify(__store.get(`license_device:${KEY}:PC-1`));
    r = await call('GET', '/api/account/me', undefined, auth);
    ok('قراءة الصفحة ما بتغيّرش أي ترخيص', JSON.stringify(__store.get(`license_device:${KEY}:PC-1`)) === before);
    ok('الطلبات بتظهر في لوحة المطوّر', (await call('GET', '/api/admin/renewals', undefined, { Authorization: 'Bearer ' + process.env.ADMIN_TOKEN })).json.items.length >= 2);

    server.close();
    try { fs.unlinkSync(testKeyPath); } catch { }
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('CRASH', e); process.exit(1); });
