'use strict';
/*
 * بند الترخيص على أوامر الهاتف (lib/op-perm.js + lib/opsrelay.js + api/index.js).
 *
 * اللي بيغطيه:
 *  ١. أمر بنده مقفول في ترخيص الوكالة بيترفض على السيرفر قبل ما يتطابور (403 permission_locked)،
 *     ومحدش بيقدر يوصّله للكمبيوتر بحجة إنه «عرض فقط» أو إن الواجهة مخبية الزر.
 *  ٢. أمر بنده مفتوح بيمر عادي (ما اتقفلش شغل بالغلط).
 *  ٣. الباقة كلها لسه مقفولة على مستوى المسار (Feature_Mobile) زي الأول.
 *  ٤. الأمر اللي مش في الجدول بيفضل مفتوح (fail-open) زي ما كان.
 *  ٥. دفع الصلاحيات من أداة الترخيص بيرفض تاريخ إصدار في المستقبل (وإلا الكتابة للأمام
 *     بس تتقفل على الوكالة للأبد).
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/mobile-ops-licence.test.js
 */
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const os = require('os');
const fs = require('fs');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'admin-token-for-tests-0123456789';

const handler = require('../api/index.js');
const licensing = require('../lib/licensing');
const opPerm = require('../lib/op-perm');
const { __store, Redis } = require('@upstash/redis');

const KEY = 'AGENCY-OPS-PERM';
const CATALOG = require('../license_catalog.json');
const INDEX = new Map(CATALOG.items.map(it => [it.key, it.i]));

const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

/** قناع البنود المقفولة: بت واحد لكل بند مقفول. */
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

// مفتاح توقيع للاختبار بس (السيرفر بيتحقق من البصمة المثبتة في الإنتاج).
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const testKeyXml = '<RSAKeyValue><Modulus>' + Buffer.from(jwk.n, 'base64url').toString('base64')
    + '</Modulus><Exponent>' + Buffer.from(jwk.e, 'base64url').toString('base64') + '</Exponent></RSAKeyValue>';
const testKeyPath = path.join(os.tmpdir(), 'mizan-opsperm-' + process.pid + '.xml');
fs.writeFileSync(testKeyPath, testKeyXml);

function token(payload) {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = crypto.sign('sha256', bytes, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
    return 'MIZAN-' + bytes.toString('base64') + '.' + sig.toString('base64');
}

let pass = 0, fail = 0;
const ok = (what, cond, detail) => {
    if (cond) { pass++; console.log('PASS  ' + what); }
    else { fail++; console.log('FAIL  ' + what + (detail !== undefined ? ' → ' + JSON.stringify(detail).slice(0, 300) : '')); }
};

let server, base;
function call(method, p, body, headers) {
    return new Promise(resolve => {
        const data = body === undefined ? null : JSON.stringify(body);
        const r = http.request(base + p, {
            method,
            headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}, data ? { 'Content-Length': Buffer.byteLength(data) } : {})
        }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(s); } catch (e) { json = null; }
                resolve({ status: res.statusCode, json, text: s });
            });
        });
        r.on('error', () => resolve({ status: 0 }));
        if (data) r.write(data);
        r.end();
    });
}

async function main() {
    const redis = new Redis();
    const lic = licensing.create({ redis, publicKeyPath: testKeyPath });

    __store.clear();
    __store.set(`keyidx:${KEY}`, 'owner-ops');
    __store.set(`terms_accepted:${KEY}`, '1');
    __store.set(`agency:${KEY}`, {
        agency_name: 'وكالة الأوامر',
        users: [{ Id: 3, Username: 'ali', FullName: 'علي', Role: 'accountant', IsActive: true, PasswordHash: pbkdf2('sirr-123') }]
    });

    // الترخيص: التحصيل والمصروفات مقفولين، والبيع والورديات مفتوحين.
    const mask = maskFor(['Collections__BtnSaveCollectionClick', 'Expenses__BtnSaveExpenseClick']);
    const reg = await lic.register(KEY, token({
        MachineId: 'OPS-0001', ClientName: 'وكالة الأوامر', Type: 'TRIAL',
        Expiry: '2030-12-31', Issued: '2026-12-22', Perm: mask, Devices: 5, Months: 0
    }), { platform: 'mobile' });
    ok('تسجيل ترخيص الاختبار نجح', reg.ok === true, reg);

    server = http.createServer((req, res) => handler(req, res));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;

    const login = await call('POST', '/api/mobile/ops/login', { username: 'ali', password: 'sirr-123' }, { 'X-Agency-Key': KEY });
    ok('تسجيل دخول الهاتف نجح', login.status === 200 && login.json && login.json.token, login);
    const opsToken = login.json && login.json.token;

    // ===== ١) أمر بنده مقفول بيترفض قبل الطابور =====
    let r = await call('POST', '/api/mobile/ops', {
        ops: [{ opId: 'OPS-LOCKED-1', opType: 'collection.add', payload: { customer: 'عميل', amount: 100 } }]
    }, { 'X-Agency-Key': KEY, 'X-Ops-Token': opsToken });
    ok('تحصيل من هاتف ترخيصه مفيهوش التحصيل → 403', r.status === 403, r);
    ok('الرفض بيرجّع كود permission_locked', r.json && r.json.code === 'permission_locked', r.json);
    ok('الرفض بيسمّي بند التحصيل نفسه', r.json && r.json.item === 'Collections__BtnSaveCollectionClick', r.json);
    ok('الرسالة هي رسالة الترقية المعتمدة', r.json && String(r.json.message || '').includes('يرجى التواصل مع المطور للترقية'), r.json);

    r = await call('POST', '/api/mobile/ops', {
        ops: [{ opId: 'OPS-LOCKED-2', opType: 'expense.save', payload: { amount: 50 } }]
    }, { 'X-Agency-Key': KEY, 'X-Ops-Token': opsToken });
    ok('مصروف من هاتف ترخيصه مفيهوش المصروفات → 403', r.status === 403 && r.json && r.json.item === 'Expenses__BtnSaveExpenseClick', r);

    // مفيش أمر اتطابور من اللي اترفض.
    const queued = (await redis.lrange(`opsq:order:${KEY}`, 0, -1)) || [];
    ok('الأوامر المرفوضة ما دخلتش الطابور', queued.length === 0, queued);

    // ===== ٢) أمر بنده مفتوح بيمر =====
    r = await call('POST', '/api/mobile/ops', {
        ops: [{ opId: 'OPS-OPEN-1', opType: 'sale.add', payload: { customer: 'عميل نقدي', items: [{ item: 'صنف', qty: 1, price: 0 }] } }]
    }, { 'X-Agency-Key': KEY, 'X-Ops-Token': opsToken });
    ok('فاتورة صفرية (بندها مفتوح) بتتقبل وتتطابور', r.status === 200 && r.json && r.json.success === true, r);
    ok('الأمر المفتوح دخل الطابور', ((await redis.lrange(`opsq:order:${KEY}`, 0, -1)) || []).length === 1);

    // ===== ٣) الأمر اللي مش في الجدول مفتوح =====
    // (على مستوى بوابة الترخيص: أمر مش في جدول البنود ما بيتقفلش بالغلط. أما قاعدة
    //  «الفواتير الصفرية بس» فقاعدة شغل مستقلة وبتترفض برسالتها زي الأول.)
    ok('أمر مش في جدول البنود = مفيش بند مطلوب', opPerm.requirementForOp('report.something.new').length === 0);
    ok('ومابيتحسبش مقفول', opPerm.firstDenied([{ opType: 'report.something.new' }], () => false) === null);
    ok('والأمر اللي بنده مقفول بيتحسب', !!opPerm.firstDenied([{ opType: 'collection.add' }], () => false));

    // ===== ٤) الباقة كلها (Feature_Mobile) لسه مقفولة على مستوى المسار =====
    const noMobileMask = maskFor(['Feature_Mobile']);
    await lic.setPermForward(KEY, noMobileMask, '2026-12-22', 'test');
    r = await call('POST', '/api/mobile/ops', {
        ops: [{ opId: 'OPS-NOMOBILE-1', opType: 'sale.add', payload: { items: [{ item: 'صنف', qty: 1, price: 0 }] } }]
    }, { 'X-Agency-Key': KEY, 'X-Ops-Token': opsToken });
    ok('ترخيص من غير باقة الموبايل → 403 على المسار', r.status === 403 && r.json && r.json.item === 'Feature_Mobile', r);
    await lic.setPermForward(KEY, mask, '2026-12-23', 'test');

    // ===== ٥) جدول البنود: كل مفتاح موجود في الكتالوج =====
    const missing = Object.keys(opPerm.OP_PERM).filter(k => !INDEX.has(opPerm.OP_PERM[k]));
    ok('كل مفاتيح جدول الأوامر موجودة في الكتالوج', missing.length === 0, missing);
    ok('جدول الأوامر مش فاضي', opPerm.requirementForOp('sale.add').length === 1);

    // ===== ٦) تاريخ إصدار في المستقبل بيترفض في دفع الصلاحيات =====
    const adminHeaders = { 'X-Admin-Token': process.env.ADMIN_TOKEN };
    r = await call('POST', '/api/admin/licences/perm', {
        machine_ids: ['OPS-0001'], perm: maskFor(['Crates']), issued: '2099-01-01'
    }, adminHeaders);
    ok('دفع صلاحيات بتاريخ إصدار في المستقبل → 400', r.status === 400 && r.json && r.json.code === 'issued_in_future', r);

    r = await call('POST', '/api/admin/licences/perm', {
        machine_ids: ['OPS-0001'], perm: maskFor(['Crates']), issued: '2026-12-23'
    }, adminHeaders);
    ok('تاريخ اليوم/غدًا مقبول زي الأول', r.status === 200 && r.json && r.json.success === true, r);

    r = await call('POST', '/api/admin/licences/perm', {
        machine_ids: ['OPS-0001'], perm: '***not-base64***', issued: '2026-12-23'
    }, adminHeaders);
    ok('قناع غلط → 400', r.status === 400 && r.json && r.json.code === 'bad_perm', r);

    server.close();
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
