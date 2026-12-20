'use strict';
/*
 * الترخيص بالمدة بدل التاريخ (قرار ١٩ ديسمبر):
 *  - المفتاح بيشيل Months، والتاريخ بيتحسب من أول تفعيل للوكالة + المدة.
 *  - أول جهاز بيفعّل بيبدأ العدّاد، وكل أجهزة الوكالة بتنتهي معاه (جهاز تاني بعد شهور ما بياخدش مدة جديدة).
 *  - التجديد بيضيف المدة على المتبقي، مش بيبدأ من الأول.
 *  - المفاتيح القديمة بتاريخ ثابت زي ما هي.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/licence-activation.test.js
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'test-admin-token-123';

const handler = require('../api/index.js');
const licensing = require('../lib/licensing');
const { __store, Redis } = require('@upstash/redis');

const KEY = 'AGENCY-ACTIVATION';
const ADMIN = process.env.ADMIN_TOKEN;

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 260) : '')); } };

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const testKeyXml = '<RSAKeyValue><Modulus>' + Buffer.from(jwk.n, 'base64url').toString('base64')
    + '</Modulus><Exponent>' + Buffer.from(jwk.e, 'base64url').toString('base64') + '</Exponent></RSAKeyValue>';
const testKeyPath = path.join(os.tmpdir(), 'mizan-activation-' + process.pid + '.xml');
fs.writeFileSync(testKeyPath, testKeyXml);

function token(payload) {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = crypto.sign('sha256', bytes, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
    return 'MIZAN-' + bytes.toString('base64') + '.' + sig.toString('base64');
}

const day = 86400000;
const dOnly = ms => new Date(ms).toISOString().slice(0, 10);
const daysFromNow = dateStr => Math.round((Date.parse(dateStr + 'T23:59:59.999Z') - Date.now()) / day);

function seed() {
    __store.clear();
    __store.set(`keyidx:${KEY}`, 'owner');
    __store.set(`terms_accepted:${KEY}`, '1');
    __store.set(`agency:${KEY}`, { agency_name: 'شركة السعن', users: [] });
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
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, json: j, text: s }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

async function main() {
    const redis = new Redis();
    const lic = licensing.create({ redis, publicKeyPath: testKeyPath });
    seed();
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    // ---------- ١) مفتاح بالمدة: التاريخ من أول تفعيل ----------
    const keyA = token({ MachineId: 'PC-A', ClientName: 'شركة السعن', Type: 'TRIAL', Expiry: '', Months: 12, Issued: '2026-12-19' });
    const parsed = lic.parseLicense(keyA, testKeyPath);
    ok('السيرفر بيقرا المدة من المفتاح', parsed.ok && parsed.months === 12 && parsed.expiry === '', parsed);

    const regA = await lic.register(KEY, keyA, { platform: 'desktop' });
    ok('أول جهاز اتفعّل', regA.ok === true, regA);
    const act1 = __store.get(`license_activation:${KEY}`);
    ok('اتكتب سجل تفعيل للوكالة', !!act1 && !!act1.expiry, act1);
    ok('المدة ١٢ شهر', act1.months === 12, act1.months);
    const devA = __store.get(`license_device:${KEY}:PC-A`);
    ok('الجهاز خد نفس تاريخ الوكالة', devA.expiry === act1.expiry, [devA.expiry, act1.expiry]);
    ok('والانتهاء بعد حوالي سنة', Math.abs(daysFromNow(act1.expiry) - 365) <= 3, daysFromNow(act1.expiry));
    ok('license_info اتظبط على نفس التاريخ', __store.get(`license_info:${KEY}`).expiry === act1.expiry, __store.get(`license_info:${KEY}`).expiry);

    // ---------- ٢) جهاز تاني بعد شهور: ما بياخدش مدة جديدة ----------
    const beforeB = Object.assign({}, __store.get(`license_activation:${KEY}`), { activated_at: new Date(Date.now() - 60 * day).toISOString() });
    __store.set(`license_activation:${KEY}`, beforeB);
    const keyB = token({ MachineId: 'PH-B', ClientName: 'شركة السعن', Type: 'TRIAL', Expiry: '', Months: 12, Issued: '2026-12-19' });
    await lic.register(KEY, keyB, { platform: 'mobile' });
    const act2 = __store.get(`license_activation:${KEY}`);
    const devB = __store.get(`license_device:${KEY}:PH-B`);
    ok('الجهاز التاني ما غيّرش تاريخ التفعيل', act2.activated_at === beforeB.activated_at, [act2.activated_at, beforeB.activated_at]);
    ok('والاتنين بينتهوا مع بعض', devB.expiry === devA.expiry, [devB.expiry, devA.expiry]);

    // ---------- ٣) مفتاح قديم بتاريخ ثابت: زي ما هو ----------
    const oldKey = token({ MachineId: 'PC-OLD', ClientName: 'شركة السعن', Type: 'TRIAL', Expiry: '2027-06-30', Issued: '2026-01-01' });
    await lic.register(KEY, oldKey, { platform: 'desktop' });
    const devOld = __store.get(`license_device:${KEY}:PC-OLD`);
    ok('المفتاح القديم محتفظ بتاريخه', devOld.expiry === '2027-06-30', devOld.expiry);
    ok('وما لمسش سجل تفعيل الوكالة', __store.get(`license_activation:${KEY}`).expiry === act1.expiry);

    // ---------- ٤) التجديد بيضاف على المتبقي ----------
    // نخلي المتبقي ٣٦٥ يوم بالظبط
    const in365 = dOnly(Date.now() + 365 * day);
    __store.set(`license_activation:${KEY}`, Object.assign({}, act2, { expiry: in365, months: 12 }));
    const ext6 = await lic.extendActivation(KEY, 6);
    ok('تجديد ٦ شهور: المتبقي بقى حوالي ٥٤٥ يوم', Math.abs(daysFromNow(ext6.expiry) - 545) <= 4, daysFromNow(ext6.expiry));
    ok('ومش ٧٣٠', daysFromNow(ext6.expiry) < 600, daysFromNow(ext6.expiry));

    __store.set(`license_activation:${KEY}`, Object.assign({}, act2, { expiry: in365, months: 12 }));
    const ext12 = await lic.extendActivation(KEY, 12);
    ok('تجديد ١٢ شهر على ٣٦٥ = ٧٣٠ يوم (لما هو يطلب ١٢)', Math.abs(daysFromNow(ext12.expiry) - 730) <= 4, daysFromNow(ext12.expiry));

    __store.set(`license_activation:${KEY}`, Object.assign({}, act2, { expiry: in365, months: 12 }));
    const ext3 = await lic.extendActivation(KEY, 3);
    ok('تجديد ٣ شهور: حوالي ٤٥٦ يوم', Math.abs(daysFromNow(ext3.expiry) - 456) <= 4, daysFromNow(ext3.expiry));

    // ---------- ٥) الأجهزة والساعة بيتابعوا الوكالة ----------
    const devAfter = __store.get(`license_device:${KEY}:PC-A`);
    ok('كل الأجهزة اتظبطت على التاريخ الجديد', devAfter.expiry === ext3.expiry, [devAfter.expiry, ext3.expiry]);
    const clock = await lic.licenseClock(KEY);
    ok('الساعة بقت على تاريخ الوكالة', clock.known === true && clock.expiry === ext3.expiry && clock.expired === false, clock);

    // ---------- ٦) التجديد من مسار الإدارة بالمدة ----------
    const req = await call('POST', '/api/renewal/request', { agency_key: KEY, machine_id: 'PC-A', platform: 'desktop' });
    ok('طلب تجديد اتسجل', req.status === 200 && req.json.request && req.json.request.id, req.json);
    const reqId = req.json.request.id;

    __store.set(`license_activation:${KEY}`, Object.assign({}, act2, { expiry: in365, months: 12 }));
    const decide = await call('POST', '/api/admin/renewals/decide', { id: reqId, action: 'approve', months: 6 }, { Authorization: 'Bearer ' + ADMIN });
    ok('قرار التفعيل رجع بتاريخ جديد', decide.status === 200 && decide.json.activation && decide.json.activation.expiry, decide.json);
    ok('والمدة اللي اتحددت هي اللي اتضافت (٥٤٥ يوم)', Math.abs(daysFromNow(decide.json.activation.expiry) - 545) <= 4, daysFromNow(decide.json.activation.expiry));

    // ---------- ٧) صفحة الوكالة بتعرض التاريخ الجديد ----------
    __store.set('user:owner', { username: 'owner', agency_name: 'شركة السعن', agency_key: KEY, salt: 's1', password_hash: 'x', verified: true });
    const me = await call('GET', '/api/account/me', undefined, { Authorization: 'Bearer ' + 'x'.repeat(64) });
    ok('الصفحة بترفض جلسة غير صالحة (زي ما هي)', me.status === 401, me.status);

    server.close();
    try { fs.unlinkSync(testKeyPath); } catch { }
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('CRASH', e); process.exit(1); });
