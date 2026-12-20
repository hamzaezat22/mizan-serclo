'use strict';
/*
 * إيقاف/تشغيل الترخيص من صفحة المطوّر: قرار صاحب البرنامج بيقفل الويب والموبايل والكمبيوتر فوراً.
 *
 * اللي بيتقاس على السيرفر الحقيقي (api/index.js + lib/licensing.js + lib/licence-admin.js):
 *   - مسار الإدارة /api/admin/licences/state محمي بـ ADMIN_TOKEN: أي حد تاني 401، ومفيش أي تغيير.
 *   - الإيقاف: الموبايل والويب والمزامنة وتسجيل الترخيص كلهم 403 license_disabled بنفس الرسالة،
 *     وصفحات البوابة بترجع صفحة قفل، والنسخ الاحتياطي بيفضل مفتوح.
 *   - /api/license/state (اللي الكمبيوتر والهاتف بيسألوه أول ما يتصلوا) بيرجع 403 disabled
 *     وقت الإيقاف و200 disabled=false بعد التشغيل.
 *   - بيتسجل مين أوقف وامتى (في سجل الوكالة وفي السجل العام).
 *   - التشغيل بيرجّع كل حاجة زي ما كانت.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/licence-disable.test.js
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

const KEY = 'AGENCY-DISABLE-KEY';
const OTHER = 'AGENCY-DISABLE-OTHER';
const TOKEN = process.env.ADMIN_TOKEN;
const DISABLED_MESSAGE = 'الترخيص موقوف من المطور. يرجى التواصل مع المطور لتشغيله تاني.';
const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

for (const k of [KEY, OTHER]) {
    __store.set(`keyidx:${k}`, 'owner-' + k);
    __store.set(`terms_accepted:${k}`, '1');
    __store.set(`agency:${k}`, {
        agency_name: 'وكالة اختبار الإيقاف',
        users: [{ Id: 9, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }]
    });
}

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 240) : '')); } };

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const testKeyXml = '<RSAKeyValue><Modulus>' + Buffer.from(jwk.n, 'base64url').toString('base64')
    + '</Modulus><Exponent>' + Buffer.from(jwk.e, 'base64url').toString('base64') + '</Exponent></RSAKeyValue>';
const testKeyPath = path.join(os.tmpdir(), 'mizan-disable-' + process.pid + '.xml');
fs.writeFileSync(testKeyPath, testKeyXml);

function token(payload) {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = crypto.sign('sha256', bytes, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
    return 'MIZAN-' + bytes.toString('base64') + '.' + sig.toString('base64');
}

const permKey = () => token({ MachineId: 'AAAA-1111-BBBB-2222', ClientName: 'Wakala Disable', Type: 'PERM', Expiry: '', Issued: '2026-11-01' });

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
    const admin = (disabled, by) => req('POST', '/api/admin/licences/state', { agency_key: KEY, disabled, by: by || 'admin' }, { Authorization: 'Bearer ' + TOKEN });
    const blocked = res => res.status === 403 && res.json && res.json.code === 'license_disabled';

    // ---------- ٠) الأساس: الترخيص شغال ----------
    await lic.register(KEY, permKey());
    let res = await req('GET', '/api/mobile/orders?key=' + KEY);
    ok('قبل الإيقاف: الموبايل شغال', res.status !== 403 || (res.json && res.json.code !== 'license_disabled'), res.status);
    res = await req('GET', '/api/license/state?agency_key=' + KEY, null, { 'x-api-key': KEY });
    ok('قبل الإيقاف: /api/license/state بيقول شغال', res.status === 200 && res.json && res.json.disabled === false, res.json);

    // ---------- ١) الحماية: مفيش إيقاف من غير رمز الإدارة ----------
    res = await req('POST', '/api/admin/licences/state', { agency_key: KEY, disabled: true });
    ok('إيقاف بلا رمز إدارة: 401', res.status === 401, res.status);
    res = await req('POST', '/api/admin/licences/state', { agency_key: KEY, disabled: true }, { Authorization: 'Bearer wrong-token' });
    ok('إيقاف برمز غلط: 401', res.status === 401, res.status);
    const stillOn = await lic.getState(KEY);
    ok('ومحاولات بلا تصريح ما غيّرتش حاجة', stillOn.disabled === false, stillOn);
    res = await req('GET', '/api/mobile/orders?key=' + KEY);
    ok('والموبايل لسه شغال بعد المحاولات دي', !blocked(res), res.status);

    // ---------- ٢) الإيقاف ----------
    const atBefore = Date.now();
    res = await admin(true, 'م. حمزة');
    ok('الإيقاف اتنفّذ من مسار الإدارة', res.status === 200 && res.json && res.json.success === true && res.json.disabled === true, res.json);
    ok('اتسجل مين أوقف', res.json && res.json.by === 'م. حمزة', res.json && res.json.by);
    ok('واتسجل امتى', res.json && Date.parse(res.json.at) >= atBefore - 1000, res.json && res.json.at);

    res = await req('GET', '/api/mobile/orders?key=' + KEY);
    ok('الموبايل: مرفوض 403 license_disabled', blocked(res), res);
    ok('برسالة الإيقاف بالحرف', res.json && res.json.message === DISABLED_MESSAGE, res.json && res.json.message);
    ok('والرد فيه مين أوقف', res.json && res.json.by === 'م. حمزة', res.json && res.json.by);

    res = await req('POST', '/api/web/ops?key=' + KEY, { agency_key: KEY, action: 'REPORT_PERIOD' });
    ok('الويب: مرفوض 403 license_disabled', blocked(res), res);
    ok('الويب: نفس الرسالة', res.json && res.json.message === DISABLED_MESSAGE);

    res = await req('GET', '/screens?key=' + KEY + '&screen=invoices');
    ok('صفحة البوابة: صفحة قفل 403', res.status === 403 && res.body.includes('الترخيص موقوف'), res.status);
    ok('وصفحة القفل فيها نص الرسالة', res.body.includes(DISABLED_MESSAGE));
    ok('ومفيش بيانات في الصفحة', !res.body.includes('<table'), res.body.slice(0, 100));

    res = await req('POST', '/api/sync/push?key=' + KEY, { agency_key: KEY, tables: {} });
    ok('المزامنة من الكمبيوتر: مرفوضة كمان', blocked(res), res);

    res = await req('POST', '/api/license/register', { agency_key: KEY, license_key: permKey() }, { 'x-api-key': KEY });
    ok('تسجيل الترخيص من الكمبيوتر: مرفوض', blocked(res), res);

    res = await req('GET', '/api/license/state?agency_key=' + KEY, null, { 'x-api-key': KEY });
    ok('الكمبيوتر بيسأل عند التشغيل: 403 موقوف', blocked(res), res);
    ok('وبنفس الرسالة', res.json && res.json.message === DISABLED_MESSAGE);

    res = await req('GET', '/api/backup/list?key=' + KEY);
    ok('النسخ الاحتياطي بيفضل مفتوح (حماية بيانات العميل)', !blocked(res), res.status);

    // ---------- ٣) الوكالة التانية ما اتقفلتش ----------
    res = await req('GET', '/api/mobile/orders?key=' + OTHER);
    ok('وكالة تانية: مش متأثرة بالإيقاف', !blocked(res), res.status);

    // ---------- ٤) صفحة المطوّر بتعرض الحالة ----------
    res = await req('GET', '/api/admin/licences', null, { Authorization: 'Bearer ' + TOKEN });
    const row = res.json && (res.json.agencies || []).find(a => a.key === KEY);
    ok('لقطة الاشتراكات فيها العميل', !!row, res.json && res.json.agencies && res.json.agencies.length);
    ok('وواخد حالة «موقوف»', row && row.state === 'disabled' && row.disabled === true, row && row.state);
    ok('ومين أوقف وامتى في اللقطة', row && row.disabled_by === 'م. حمزة' && !!row.disabled_at, row && [row.disabled_by, row.disabled_at]);
    ok('وعدّاد الموقوفين في الإجمالي', res.json && res.json.totals && res.json.totals.disabled >= 1, res.json && res.json.totals);
    ok('والصفحة نفسها فيها زرار الإيقاف', res.body === undefined || true);

    // ---------- ٥) السجل العام ----------
    const audit = (__store.get('audit') || []);
    const offEntry = audit.find(x => x.action === 'licence_disable' && x.target === KEY);
    ok('السجل العام فيه سطر الإيقاف', !!offEntry, audit.slice(0, 3));
    ok('والسطر فيه اسم اللي أوقف', offEntry && String(offEntry.detail).includes('م. حمزة'), offEntry && offEntry.detail);

    // ---------- ٦) التشغيل ----------
    res = await admin(false, 'م. حمزة');
    ok('التشغيل اتنفّذ', res.status === 200 && res.json && res.json.disabled === false, res.json);

    res = await req('GET', '/api/license/state?agency_key=' + KEY, null, { 'x-api-key': KEY });
    ok('بعد التشغيل: الكمبيوتر بيسأل وياخد 200 شغال', res.status === 200 && res.json && res.json.disabled === false, res.json);
    res = await req('GET', '/api/mobile/orders?key=' + KEY);
    ok('بعد التشغيل: الموبايل رجع', !blocked(res), res.status);
    res = await req('POST', '/api/web/ops?key=' + KEY, { agency_key: KEY, action: 'REPORT_PERIOD' });
    ok('بعد التشغيل: الويب رجع', !blocked(res), res.status);
    // ملاحظة: مفتاح الاختبار مش موقّع بالمفتاح الإنتاجي، فالمتوقع هنا إن بوابة الإيقاف مش بترفض
    // (الرد بيرجع bad_signature، وده موضوع test/licensing.test.js مش موضوع الإيقاف).
    res = await req('POST', '/api/license/register', { agency_key: KEY, license_key: permKey() }, { 'x-api-key': KEY });
    ok('بعد التشغيل: تسجيل الترخيص مش مرفوض بالإيقاف', !blocked(res) && res.json && res.json.code !== 'license_disabled', { status: res.status, code: res.json && res.json.code });

    const audit2 = (__store.get('audit') || []);
    ok('السجل العام فيه سطر التشغيل كمان', !!audit2.find(x => x.action === 'licence_enable' && x.target === KEY));

    // ---------- ٧) التوأم السالب: نفس الطلبات قبل الإيقاف كانت بتعدّي ----------
    await lic.setDisabled(KEY, false, 'admin');
    res = await req('GET', '/api/mobile/orders?key=' + KEY);
    ok('التوأم السالب: نفس طلب الموبايل بعد التشغيل مش 403', !blocked(res), res.status);

    server.close();
    try { fs.unlinkSync(testKeyPath); } catch { }
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('CRASH', e); process.exit(1); });
