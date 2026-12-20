'use strict';
/*
 * صلاحيات الترخيص — lib/licensing.js على السيرفر الحقيقي (api/index.js).
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/licensing.test.js
 *
 * اللي بيتقاس:
 *  ١. السيرفر بيتحقق من توقيع الترخيص بنفسه، مش بياخد الصلاحيات من الطلب.
 *  ٢. القناع بيتفك صح: البند المقفول بس هو اللي يتقفل، والباقي مفتوح.
 *  ٣. توقيع مزوّر أو مفتاح تاني = مرفوض، والصلاحيات القديمة ما تتغيرش.
 *  ٤. الترخيص القديم (مفيش Perm) = كله مفتوح.
 *  ٥. الحراسة على المسارات: الويب، الموبايل، المزامنة، الأرشيف — والنسخ الاحتياطي مفتوح دايمًا.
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

const KEY = 'AGENCY-PERM-KEY';
const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

__store.set(`keyidx:${KEY}`, 'owner-perm');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة الصلاحيات',
    users: [{ Id: 9, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }]
});

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 240) : '')); } };

const CATALOG = require('../license_catalog.json');
const INDEX = new Map(CATALOG.items.map(it => [it.key, it.i]));

// مفتاح اختبار بصيغة .NET XML
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const testKeyXml = '<RSAKeyValue><Modulus>' + Buffer.from(jwk.n, 'base64url').toString('base64')
    + '</Modulus><Exponent>' + Buffer.from(jwk.e, 'base64url').toString('base64') + '</Exponent></RSAKeyValue>';
const testKeyPath = path.join(os.tmpdir(), 'mizan-perm-test-' + process.pid + '.xml');
fs.writeFileSync(testKeyPath, testKeyXml);

/** قناع من قائمة بنود مقفولة (نفس ترميز البرنامج: بت لكل بند). */
function maskFor(deniedKeys) {
    const idx = deniedKeys.map(k => {
        if (!INDEX.has(k)) throw new Error('بند مش في الكتالوج: ' + k);
        return INDEX.get(k);
    });
    const max = Math.max(...idx);
    const buf = Buffer.alloc(Math.floor(max / 8) + 1);
    for (const i of idx) buf[Math.floor(i / 8)] |= (1 << (i % 8));
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function token(payload, priv) {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = crypto.sign('sha256', bytes, { key: priv || privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
    return 'MIZAN-' + bytes.toString('base64') + '.' + sig.toString('base64');
}

const basePayload = (perm) => {
    const p = { MachineId: 'AAAA-1111-BBBB-2222', ClientName: 'Wakala', Type: 'PERM', Expiry: '', Issued: '2026-12-19' };
    if (perm) p.Perm = perm;
    return p;
};

async function main() {
    const redis = new Redis();
    const lic = licensing.create({ redis, publicKeyPath: testKeyPath });

    // ---------- ١) التوقيع والقناع ----------
    ok('مفتاح الاختبار بصيغة .NET XML اتحوّل لمفتاح صالح', !!licensing.loadPublicKey(testKeyPath));
    ok('ملف المفتاح العام المشحون مع السيرفر مطابق للبصمة المثبتة', !!licensing.loadPublicKey());
    ok('الكتالوج المشحون مع السيرفر فيه ١١٩ بند', CATALOG.items.length === 119, CATALOG.items.length);

    // ترخيص مقفول فيه ٣ بنود
    const denied = ['Sales_DeleteInvoice', 'Feature_Mobile', 'Feature_Web'];
    const mask = maskFor(denied);
    let r = await lic.register(KEY, token(basePayload(mask)));
    ok('ترخيص بقناع بيتحقق ويتحفظ', r.ok && (await lic.getPerm(KEY)) === mask, r);
    ok('عدد البنود المفتوحة اتحسب صح', r.granted === CATALOG.items.length - denied.length, r.granted);
    ok('البند المقفول مرفوض', (await lic.hasPermission(KEY, 'Sales_DeleteInvoice')) === false);
    ok('بند تاني مفتوح', (await lic.hasPermission(KEY, 'POS_SaveInvoice')) === true);
    ok('مفتاح مش في الكتالوج = مفتوح', (await lic.hasPermission(KEY, 'Something_Unknown')) === true);

    // ترخيص قديم بدون Perm = كله مفتوح
    r = await lic.register(KEY, token(basePayload('')));
    ok('ترخيص قديم بدون Perm = كله مفتوح', r.ok && r.granted === CATALOG.items.length && (await lic.hasPermission(KEY, 'Sales_DeleteInvoice')) === true);

    // ---------- ٢) الرفض ----------
    await lic.register(KEY, token(basePayload(mask)));
    const forged = (() => {
        const good = token(basePayload(mask));
        const body = good.slice('MIZAN-'.length);
        const dot = body.lastIndexOf('.');
        const sig = Buffer.from(body.slice(dot + 1), 'base64');
        sig[10] = sig[10] ^ 0xFF;
        return 'MIZAN-' + body.slice(0, dot) + '.' + sig.toString('base64');
    })();
    r = await lic.register(KEY, forged);
    ok('توقيع مزوّر = مرفوض', !r.ok && r.reason === 'bad_signature', r);
    r = await lic.register(KEY, token(basePayload(''), other.privateKey));
    ok('ترخيص موقّع بمفتاح تاني = مرفوض', !r.ok && r.reason === 'bad_signature', r);
    r = await lic.register(KEY, 'MIZAN-xxx.yyy');
    ok('توكن تالف = مرفوض', !r.ok, r);
    ok('الصلاحيات ما اتغيرتش بعد المحاولات الفاشلة', (await lic.getPerm(KEY)) === mask);

    // ---------- ٣) خريطة المسارات ----------
    ok('/api/mobile/orders محتاج مفتاح الموبايل', lic.requirement('/api/mobile/orders').join() === 'Feature_Mobile');
    ok('/api/sync/push محتاج مفتاح المزامنة', lic.requirement('/api/sync/push').join() === 'Settings_CloudSync');
    ok('/api/archive/upload-url محتاج مفتاح الأرشيف السحابي', lic.requirement('/api/archive/upload-url').join() === 'Feature_CloudArchive');
    ok('/api/web/ops محتاج مفتاح الويب', lic.requirement('/api/web/ops').join() === 'Feature_Web');
    ok('/api/backup/list مفتوح في كل التراخيص', lic.requirement('/api/backup/list') === null);

    // ---------- ٤) الحراسة على المسارات الحقيقية ----------
    let server, base;
    await new Promise(res => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; res(); }); });

    const req = (method, url, body) => new Promise(resolve => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + url, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }) }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, json: j, body: s }); });
        });
        r.on('error', () => resolve({ status: 0 }));
        if (data) r.write(data);
        r.end();
    });

    const locked = (res) => res.status === 403 && res.json && res.json.code === 'permission_locked';

    // وكالة بدون ترخيص = كله مفتوح
    __store.delete(`license_perm:${KEY}`);
    let res = await req('POST', '/api/web/ops?key=' + KEY, { agency_key: KEY, action: 'REPORT_PERIOD' });
    ok('وكالة من غير ترخيص مسجّل: الويب مفتوح', !locked(res), res.status);

    // قناع بيقفل الويب
    await redis.set(`license_perm:${KEY}`, maskFor(['Feature_Web']));
    res = await req('POST', '/api/web/ops?key=' + KEY, { agency_key: KEY, action: 'REPORT_PERIOD' });
    ok('مفتاح الويب مقفول: الويب مرفوض 403', locked(res), res);
    res = await req('POST', '/api/web/ops', { agency_key: KEY, action: 'REPORT_PERIOD' });
    ok('مفتاح الويب مقفول: مرفوض حتى لو الكود في الجسم', locked(res), res);
    res = await req('GET', '/api/mobile/orders?key=' + KEY);
    ok('الويب مقفول والموبايل لسه مفتوح', !locked(res), res.status);

    // قناع بيقفل الموبايل
    await redis.set(`license_perm:${KEY}`, maskFor(['Feature_Mobile']));
    res = await req('GET', '/api/mobile/orders?key=' + KEY);
    ok('مفتاح الموبايل مقفول: الموبايل مرفوض 403', locked(res), res);
    res = await req('POST', '/api/web/ops?key=' + KEY, { agency_key: KEY, action: 'REPORT_PERIOD' });
    ok('الموبايل مقفول والويب مفتوح', !locked(res), res.status);

    // قناع بيقفل المزامنة والأرشيف
    await redis.set(`license_perm:${KEY}`, maskFor(['Settings_CloudSync', 'Feature_CloudArchive']));
    res = await req('POST', '/api/sync/push?key=' + KEY, { agency_key: KEY });
    ok('مفتاح المزامنة مقفول: المزامنة مرفوضة', locked(res), res);
    res = await req('POST', '/api/archive/upload-url?key=' + KEY, { agency_key: KEY });
    ok('مفتاح الأرشيف مقفول: الأرشيف مرفوض', locked(res), res);
    res = await req('GET', '/api/backup/list?key=' + KEY);
    ok('النسخ الاحتياطي مفتوح رغم إن كل ده مقفول', !locked(res), res.status);

    // قناع بيقفل زر واحد جوّه الويب
    await redis.set(`license_perm:${KEY}`, maskFor(['Sales_DeleteInvoice']));
    ok('قفل زر واحد ما يقفلش البوابة', (await lic.hasPermission(KEY, 'Feature_Web')) === true);
    ok('والزر المقفول نفسه مرفوض', (await lic.hasPermission(KEY, 'Sales_DeleteInvoice')) === false);

    // ---------- ٥) مسار التسجيل ----------
    await redis.set(`license_perm:${KEY}`, '');
    res = await req('POST', '/api/license/register', { agency_key: KEY, license_key: token(basePayload(''), other.privateKey) });
    ok('مسار التسجيل بيرفض ترخيص موقّع بمفتاح غريب', res.status === 403 && res.json && res.json.success === false, res);
    res = await req('POST', '/api/license/register', { agency_key: KEY, license_key: '' });
    ok('مسار التسجيل بيرفض طلب ناقص', res.status === 400, res.status);
    res = await req('POST', '/api/license/register', { agency_key: 'UNKNOWN-KEY', license_key: token(basePayload('')) });
    ok('مسار التسجيل بيرفض كود وكالة مش معروف', res.status === 401, res.status);

    server.close();
    try { fs.unlinkSync(testKeyPath); } catch (err) { }
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(err => { console.error('CRASH', err); process.exit(1); });
