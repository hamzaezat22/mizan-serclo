'use strict';
/*
 * انتهاء الترخيص على السيرفر: الويب والموبايل بيقفلوا في نفس اللحظة اللي الكمبيوتر بيقفل فيها.
 *
 * اللي بيتقاس على السيرفر الحقيقي (api/index.js + lib/licensing.js):
 *   - مفتاح منتهي مسجّل على السيرفر: طلبات الويب والموبايل مرفوضة 403 license_expired،
 *     وصفحات البوابة بترجع صفحة قفل بالنص، مش بيانات.
 *   - الانتهاء بيتحسب من تاريخ السيرفر نفسه (license_info الموقّع) — مش من الكمبيوتر،
 *     ومش بيتأثر بإرجاع ساعة السيرفر (علامة license_seen ما بترجعش لورا).
 *   - مفتاح دائم أو وكالة ما سجّلتش ترخيص: مفيش قفل.
 *   - النسخ الاحتياطي بيفضل مفتوح (حماية بيانات العميل).
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/licence-expiry.test.js
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';

const handler = require('../api/index.js');
const licensing = require('../lib/licensing');
const { __store, Redis } = require('@upstash/redis');

const KEY = 'AGENCY-EXPIRY-KEY';
const OTHER = 'AGENCY-EXPIRY-OTHER';
const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

for (const k of [KEY, OTHER]) {
    __store.set(`keyidx:${k}`, 'owner-' + k);
    __store.set(`terms_accepted:${k}`, '1');
    __store.set(`agency:${k}`, {
        agency_name: 'وكالة اختبار الانتهاء',
        users: [{ Id: 9, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }]
    });
}

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 240) : '')); } };

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const testKeyXml = '<RSAKeyValue><Modulus>' + Buffer.from(jwk.n, 'base64url').toString('base64')
    + '</Modulus><Exponent>' + Buffer.from(jwk.e, 'base64url').toString('base64') + '</Exponent></RSAKeyValue>';
const testKeyPath = path.join(os.tmpdir(), 'mizan-expiry-' + process.pid + '.xml');
fs.writeFileSync(testKeyPath, testKeyXml);

function token(payload) {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = crypto.sign('sha256', bytes, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
    return 'MIZAN-' + bytes.toString('base64') + '.' + sig.toString('base64');
}

const trialKey = (expiry, issued) => token({ MachineId: 'AAAA-1111-BBBB-2222', ClientName: 'Wakala Expiry', Type: 'TRIAL', Expiry: expiry, Issued: issued || '2026-11-01' });
const permKey = () => token({ MachineId: 'AAAA-1111-BBBB-2222', ClientName: 'Wakala Expiry', Type: 'PERM', Expiry: '', Issued: '2026-11-01' });

function daysFromNow(n) {
    return new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
}

async function main() {
    const redis = new Redis();
    const lic = licensing.create({ redis, publicKeyPath: testKeyPath });

    let server, base;
    await new Promise(res => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; res(); }); });
    const req = (method, url, body, extraHeaders) => new Promise(resolve => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + url, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, extraHeaders || {}) }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, json: j, body: s }); });
        });
        r.on('error', () => resolve({ status: 0 }));
        if (data) r.write(data);
        r.end();
    });
    const expiredCode = (res) => res.status === 403 && res.json && res.json.code === 'license_expired';

    // ---------- ١) وكالة سارية: الويب والموبايل شغالين ----------
    await lic.register(KEY, trialKey(daysFromNow(30)));
    let clock = await lic.licenseClock(KEY);
    ok('ترخيص ساري: مش منتهي', clock.known === true && clock.expired === false, clock);
    let res = await req('GET', '/api/mobile/orders?key=' + KEY);
    ok('ترخيص ساري: الموبايل مش مقفول بالانتهاء', !expiredCode(res), res.status);
    res = await req('POST', '/api/web/ops?key=' + KEY, { agency_key: KEY, action: 'REPORT_PERIOD' });
    ok('ترخيص ساري: الويب مش مقفول بالانتهاء', !expiredCode(res), res.status);

    // ---------- ٢) نفس الوكالة بمفتاح منتهي: التلاتة يقفلوا ----------
    await lic.register(KEY, trialKey('2026-12-01', '2026-11-01'));
    clock = await lic.licenseClock(KEY);
    ok('مفتاح منتهي: السيرفر شايفه منتهي', clock.expired === true, clock);
    ok('الانتهاء محفوظ على السيرفر من المفتاح الموقّع', clock.expiry === '2026-12-01', clock.expiry);

    res = await req('GET', '/api/mobile/orders?key=' + KEY);
    ok('الموبايل: مرفوض 403 license_expired', expiredCode(res), res);
    ok('رسالة الموبايل بتقول تاريخ الانتهاء', res.json && String(res.json.message).includes('2026-12-01'), res.json && res.json.message);

    res = await req('POST', '/api/web/ops?key=' + KEY, { agency_key: KEY, action: 'REPORT_PERIOD' });
    ok('الويب: مرفوض 403 license_expired', expiredCode(res), res);
    ok('رسالة الويب بتقول تاريخ الانتهاء', res.json && String(res.json.message).includes('2026-12-01'), res.json && res.json.message);

    res = await req('GET', '/screens?key=' + KEY + '&screen=invoices');
    ok('صفحة البوابة: صفحة قفل 403', res.status === 403 && res.body.includes('انتهى الترخيص'), res.status);
    ok('وصفحة القفل فيها تاريخ الانتهاء', res.body.includes('2026-12-01'));
    ok('ومفيش بيانات الفواتير في الصفحة', !res.body.includes('<table'), res.body.slice(0, 120));

    res = await req('POST', '/api/sync/push?key=' + KEY, { agency_key: KEY, tables: {} });
    ok('المزامنة كمان مقفولة بالانتهاء', expiredCode(res), res.status);

    res = await req('GET', '/api/backup/list?key=' + KEY);
    ok('النسخ الاحتياطي بيفضل مفتوح (حماية البيانات)', !expiredCode(res), res.status);

    // ---------- ٣) إرجاع ساعة السيرفر ما بيمدّدش: علامة license_seen بتحكم ----------
    await lic.register(KEY, trialKey(daysFromNow(2)));
    await redis.set(`license_seen:${KEY}`, new Date(Date.now() + 30 * 86400000).toISOString());
    clock = await lic.licenseClock(KEY);
    ok('ساعة السيرفر اترجعت لورا: لسه منتهي (العلامة ما بترجعش)', clock.expired === true, clock);
    res = await req('GET', '/api/mobile/orders?key=' + KEY);
    ok('والموبايل لسه مقفول بعد محاولة إرجاع الساعة', expiredCode(res), res.status);

    // ---------- ٤) وكالة تانية ما سجّلتش ترخيص: مفتوحة ----------
    res = await req('GET', '/api/mobile/orders?key=' + OTHER);
    ok('وكالة بلا ترخيص مسجّل: مش مقفولة بالانتهاء', !expiredCode(res), res.status);

    // ---------- ٥) التجديد بمفتاح دائم بيفتح تاني ----------
    const reg = await lic.register(KEY, permKey());
    ok('تجديد بمفتاح دائم اتسجل', reg.ok === true, reg);
    clock = await lic.licenseClock(KEY);
    ok('المفتاح الدائم مالوش انتهاء', clock.expired === false, clock);
    res = await req('POST', '/api/web/ops?key=' + KEY, { agency_key: KEY, action: 'REPORT_PERIOD' });
    ok('بعد التجديد: الويب رجع يشتغل', !expiredCode(res), res.status);
    res = await req('GET', '/api/mobile/orders?key=' + KEY);
    ok('بعد التجديد: الموبايل رجع يشتغل', !expiredCode(res), res.status);

    // ---------- ٦) الحالة اللي كان فيها العيب: مفتاح منتهي + الكمبيوتر مقفول ----------
    await lic.register(KEY, trialKey(daysFromNow(-3)));
    const beforeOffline = await lic.licenseClock(KEY);
    ok('الكمبيوتر مقفول ومفيش أي اتصال: السيرفر لسه شايف الانتهاء', beforeOffline.expired === true, beforeOffline);
    res = await req('GET', '/screens?key=' + KEY + '&screen=invoices');
    ok('والبوابة مقفولة من غير الكمبيوتر', res.status === 403 && res.body.includes('انتهى الترخيص'), res.status);

    server.close();
    try { fs.unlinkSync(testKeyPath); } catch { }
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('CRASH', e); process.exit(1); });
