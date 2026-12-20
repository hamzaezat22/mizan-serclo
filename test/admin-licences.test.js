'use strict';
/*
 * صفحة المطوّر: اشتراكات الكمبيوتر.
 *
 * اللي بيتقاس على السيرفر الحقيقي (api/index.js + lib/licence-admin.js):
 *   - الدخول برمز الإدارة بس: بلا رمز / رمز غلط / جلسة عميل = 401.
 *   - الملخص: عدد العملاء والأجهزة والشغال والمنتهي.
 *   - كل وكالة: الأجهزة اللي سجّلت، الباقة (المفتوح من ١١٩ + أهم المقفول)، آخر اتصال.
 *   - كل جهاز: الكود، تاريخ التفعيل، الانتهاء، الحالة، آخر اتصال.
 *   - نفس الجهاز يسجّل تاني: ما بيتكررش، وآخر اتصال بيتحدّث، وتاريخ التفعيل ما بيتغيرش.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/admin-licences.test.js
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'admin-token-test-123';

const handler = require('../api/index.js');
const licensing = require('../lib/licensing');
const CATALOG = require('../license_catalog.json');
const { __store, Redis } = require('@upstash/redis');

const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

const AGENCIES = [
    { key: 'AG-NOUR', name: 'وكالة النور', devices: 2, denied: ['Feature_Mobile', 'Sales_DeleteInvoice', 'Reports_DaySummary'] },
    { key: 'AG-SALAM', name: 'وكالة السلام', devices: 1, denied: [] },
    { key: 'AG-FAGR', name: 'وكالة الفجر', devices: 1, denied: ['POS'] }
];

for (const a of AGENCIES) {
    __store.set(`keyidx:${a.key}`, 'owner-' + a.key);
    __store.set(`terms_accepted:${a.key}`, '1');
    __store.set(`agency:${a.key}`, {
        agency_name: a.name,
        users: [{ Id: 9, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }]
    });
}

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 300) : '')); } };

const INDEX = new Map(CATALOG.items.map(it => [it.key, it.i]));
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const testKeyXml = '<RSAKeyValue><Modulus>' + Buffer.from(jwk.n, 'base64url').toString('base64')
    + '</Modulus><Exponent>' + Buffer.from(jwk.e, 'base64url').toString('base64') + '</Exponent></RSAKeyValue>';
const testKeyPath = path.join(os.tmpdir(), 'mizan-admin-' + process.pid + '.xml');
fs.writeFileSync(testKeyPath, testKeyXml);

function maskFor(denied) {
    if (!denied.length) return '';
    const idx = denied.map(k => {
        if (!INDEX.has(k)) throw new Error('بند مش في الكتالوج: ' + k);
        return INDEX.get(k);
    });
    const max = Math.max(...idx);
    const buf = Buffer.alloc(Math.floor(max / 8) + 1);
    for (const i of idx) buf[Math.floor(i / 8)] |= (1 << (i % 8));
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function token(payload) {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = crypto.sign('sha256', bytes, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
    return 'MIZAN-' + bytes.toString('base64') + '.' + sig.toString('base64');
}

const keyFor = (machineId, expiry, perm, devices) => token({
    MachineId: machineId, ClientName: 'وكالة', Type: expiry ? 'TRIAL' : 'PERM',
    Expiry: expiry || '', Issued: '2026-11-01', Perm: perm || '', Devices: devices || 0
});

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

    // ---------- تسجيل ثلاثة عملاء: واحد شغال بجهازين، واحد منتهي، واحد دائم ----------
    await lic.register('AG-NOUR', keyFor('AAAA-1111-0001', daysFromNow(20), maskFor(AGENCIES[0].denied), 2));
    await lic.register('AG-NOUR', keyFor('AAAA-1111-0002', daysFromNow(20), maskFor(AGENCIES[0].denied), 2));
    await lic.register('AG-SALAM', keyFor('BBBB-2222-0001', daysFromNow(-5), '', 1));
    await lic.register('AG-FAGR', keyFor('CCCC-3333-0001', '', maskFor(AGENCIES[2].denied), 1));

    // ---------- الحماية ----------
    let r = await req('GET', '/api/admin/licences');
    ok('بلا رمز: مرفوض 401', r.status === 401, r.status);

    r = await req('GET', '/api/admin/licences', null, { Authorization: 'Bearer wrong-token' });
    ok('رمز غلط: مرفوض 401', r.status === 401, r.status);

    const login = await req('POST', '/api/web/user-login', { agency_key: 'AG-NOUR', username: 'admin', password: 'sirr-123' });
    const sess = (login.json && login.json.token) || '';
    ok('دخول العميل شغال (عشان نتأكد إن الرفض مش لسبب تاني)', !!sess, login.body.slice(0, 120));
    r = await req('GET', '/api/admin/licences', null, { Authorization: 'Bearer ' + sess });
    ok('جلسة عميل عادية: مرفوضة 401 (مش أي عميل)', r.status === 401, r.status);

    r = await req('GET', '/api/admin/licences?key=AG-NOUR', null, { Authorization: 'Bearer ' + sess });
    ok('وحتى لو حط كود وكالته في الرابط: مرفوض', r.status === 401, r.status);

    // ---------- البيانات ----------
    r = await req('GET', '/api/admin/licences', null, { Authorization: 'Bearer ' + process.env.ADMIN_TOKEN });
    ok('رمز الإدارة: 200', r.status === 200 && r.json && Array.isArray(r.json.agencies), r.status);
    const snap = r.json || {};
    const t = snap.totals || {};
    ok('إجمالي العملاء ٣', t.agencies === 3, t);
    ok('إجمالي الأجهزة ٤', t.devices === 4, t);
    ok('شغال ١ / منتهي ١ / دائم ١', t.active === 1 && t.expired === 1 && t.permanent === 1, t);

    const nour = (snap.agencies || []).find(a => a.key === 'AG-NOUR') || {};
    ok('اسم العميل ظاهر', nour.name === 'وكالة النور', nour.name);
    ok('عدد أجهزة العميل ٢', nour.device_count === 2, nour.device_count);
    ok('الأجهزة المسموح ٢ (من المفتاح)', nour.devices_allowed === 2, nour.devices_allowed);
    ok('الباقة: مفتوح ١١٦ من ١١٩', nour.plan && nour.plan.open === 116 && nour.plan.total === 119, nour.plan && nour.plan.open);
    ok('وأهم المقفول بالاسم', (nour.plan.top_locked || []).map(x => x.key).includes('Feature_Mobile') && (nour.plan.top_locked || []).some(x => x.label && x.label.length > 2), nour.plan.top_locked);
    ok('حالة العميل شغال', nour.state === 'active', nour.state);
    ok('تاريخ انتهاء العميل موجود', /^\d{4}-\d{2}-\d{2}$/.test(nour.expiry), nour.expiry);

    const dev = (nour.devices || [])[0] || {};
    ok('كل جهاز ليه كود', /^[0-9A-F]{4}-/.test(dev.machine_id || ''), dev.machine_id);
    ok('وتاريخ تفعيل', !!dev.registered_at, dev.registered_at);
    ok('وآخر اتصال', !!dev.last_seen, dev.last_seen);
    ok('وحالة', dev.state === 'active', dev.state);

    const salam = (snap.agencies || []).find(a => a.key === 'AG-SALAM') || {};
    ok('العميل المنتهي حالته منتهي', salam.state === 'expired', salam.state);
    ok('وجهازه كمان منتهي', (salam.devices || [])[0] && salam.devices[0].state === 'expired', salam.devices);
    ok('العميل الدائم مالوش انتهاء', ((snap.agencies || []).find(a => a.key === 'AG-FAGR') || {}).state === 'permanent');

    // ---------- نفس الجهاز يسجّل تاني ----------
    const before = await redis.get('license_device:AG-NOUR:AAAA-1111-0001');
    await new Promise(res => setTimeout(res, 12));
    await lic.register('AG-NOUR', keyFor('AAAA-1111-0001', daysFromNow(20), maskFor(AGENCIES[0].denied), 2));
    const after = await redis.get('license_device:AG-NOUR:AAAA-1111-0001');
    ok('إعادة التسجيل ما بتكررش الجهاز', after && after.machine_id === before.machine_id);
    ok('تاريخ التفعيل ما بيتغيرش', after.registered_at === before.registered_at, after.registered_at);
    ok('وآخر اتصال بيتحدّث', after.last_seen >= before.last_seen, [before.last_seen, after.last_seen]);

    r = await req('GET', '/api/admin/licences', null, { Authorization: 'Bearer ' + process.env.ADMIN_TOKEN });
    ok('وعدد الأجهزة لسه ٤ بعد إعادة التسجيل', r.json.totals.devices === 4, r.json.totals);

    // ---------- التبويب جوه لوحة المطوّر الموجودة ----------
    const page = await req('GET', '/admin');
    ok('لوحة المطوّر بتفتح', page.status === 200, page.status);
    ok('وفيها تبويب اشتراكات الكمبيوتر', page.body.includes('اشتراكات الكمبيوتر'), page.status);
    ok('والتبويب بيقرا من /api/admin/licences', page.body.includes('/api/admin/licences'));
    ok('وحقول الجدول المطلوبة موجودة', ['كود الجهاز', 'التفعيل', 'الانتهاء', 'الحالة', 'آخر اتصال', 'الباقة'].every(h => page.body.includes(h)));
    ok('وما فيهاش أي بيانات ترخيص جوّه الصفحة نفسها', !page.body.includes('AAAA-1111-0001') && !page.body.includes('وكالة النور'));
    const gone = await req('GET', '/admin/licences');
    ok('مفيش صفحة تانية منفصلة (استخدمنا الموجودة)', gone.status !== 200, gone.status);

    server.close();
    try { fs.unlinkSync(testKeyPath); } catch { }
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('CRASH', e); process.exit(1); });
