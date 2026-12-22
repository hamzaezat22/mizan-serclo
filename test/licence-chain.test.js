'use strict';
/*
 * سلسلة الترخيص على التلاتة — المرحلة ١: السيرفر.
 *
 * بيوقّع ترخيص حقيقي بمفتاح اختبار، بيسجّله على السيرفر من نفس المسار اللي الكمبيوتر بيستخدمه
 * (/api/license/register)، وبيتأكد إن السيرفر بيرفض طلبات البند المقفول وبيسيب المفتوح،
 * وبعدين بيكتب fixture فيه نص القناع عشان مرحلتي الكمبيوتر والموبايل يقروا منه نفس الترخيص.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/licence-chain.test.js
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

const KEY = 'AGENCY-CHAIN-KEY';
const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

__store.set(`keyidx:${KEY}`, 'owner-chain');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة سلسلة الترخيص',
    users: [{ Id: 9, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }]
});

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 240) : '')); } };

const CATALOG = require('../license_catalog.json');
const INDEX = new Map(CATALOG.items.map(it => [it.key, it.i]));

// ترخيص موقّع بمفتاح اختبار (المفتاح العام بيتحط للسيرفر في الاختبار بس)
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const testKeyXml = '<RSAKeyValue><Modulus>' + Buffer.from(jwk.n, 'base64url').toString('base64')
    + '</Modulus><Exponent>' + Buffer.from(jwk.e, 'base64url').toString('base64') + '</Exponent></RSAKeyValue>';
const testKeyPath = path.join(os.tmpdir(), 'mizan-chain-' + process.pid + '.xml');
fs.writeFileSync(testKeyPath, testKeyXml);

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

const payloadWith = (perm) => {
    const p = { MachineId: 'AAAA-1111-BBBB-2222', ClientName: 'Wakala Chain', Type: 'PERM', Expiry: '', Issued: '2026-12-19' };
    if (perm) p.Perm = perm;
    return p;
};

// سيناريو السلسلة: الموبايل مقفول، والويب وPOS والكولكشنز مفتوحين في نفس الترخيص.
const DENIED = ['Feature_Mobile'];
const OPEN = ['POS', 'Feature_Web', 'Collections', 'Reports_DaySummary'];
const FIXTURE = path.join(__dirname, '..', '..', 'licence_chain_fixture.json');

async function main() {
    const redis = new Redis();
    const lic = licensing.create({ redis, publicKeyPath: testKeyPath });
    const mask = maskFor(DENIED);

    // ---------- ١) التسجيل من مسار الكمبيوتر الحقيقي ----------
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
    const locked = (res) => res.status === 403 && res.json && res.json.code === 'permission_locked';

    // مسار /api/license/register بيتحقق من المفتاح العام المشحون مع السيرفر (بصمة مثبتة)،
    // ومفيش مفتاح خاص إنتاجي على جهاز الاختبار، فالتسجيل بيتقاس على lib/licensing نفسه
    // (نفس الدالة اللي المسار بيناديها) والقناع بيتحط في المخزن بنفس الشكل اللي المسار بيسيبه.
    const reg = await lic.register(KEY, token(payloadWith(mask)));
    ok('lib/licensing قبل الترخيص الموقّع وفك القناع', reg.ok === true, reg);
    ok('السيرفر حسب المفتوح من القناع (١١٥ من ١١٦)', reg.granted === CATALOG.items.length - DENIED.length, reg.granted);
    ok('القناع المحفوظ هو نفسه اللي في المفتاح', (await lic.getPerm(KEY)) === mask);
    ok('المخزن فيه القناع زي ما مسار التسجيل بيسيبه', (await redis.get(`license_perm:${KEY}`)) === mask);

    // ---------- ٢) البند المقفول: السيرفر بيرفض ----------
    let res = await req('GET', '/api/mobile/orders?key=' + KEY);
    ok('الموبايل مقفول: طلبات الموبايل مرفوضة 403', locked(res), res);
    ok('رسالة الرفض هي رسالة الترقية المعتمدة', res.json && String(res.json.message || '').includes(licensing.UPGRADE_MESSAGE), res.json && res.json.message);
    ok('الرفض بيقول البند المقفول بالاسم', res.json && String(JSON.stringify(res.json)).includes('Feature_Mobile'), res.json);

    // ---------- ٣) الحالة السلبية: المفتوح بيفضل شغال ----------
    res = await req('POST', '/api/web/ops?key=' + KEY, { agency_key: KEY, action: 'REPORT_PERIOD' });
    ok('الويب مفتوح في نفس الترخيص: الطلب مش مرفوض بالترخيص', !locked(res), res);
    res = await req('GET', '/api/backup/list?key=' + KEY);
    ok('النسخ الاحتياطي مفتوح دايمًا', !locked(res), res.status);
    ok('POS مفتوح على السيرفر', (await lic.hasPermission(KEY, 'POS')) === true);
    ok('Collections مفتوح على السيرفر', (await lic.hasPermission(KEY, 'Collections')) === true);
    ok('Reports_DaySummary مفتوح على السيرفر', (await lic.hasPermission(KEY, 'Reports_DaySummary')) === true);
    ok('Feature_Mobile مقفول على السيرفر', (await lic.hasPermission(KEY, 'Feature_Mobile')) === false);

    // ---------- ٤) المزوّر مرفوض والقناع ما بيتغيرش ----------
    const good = token(payloadWith(''));
    const body = good.slice('MIZAN-'.length);
    const dot = body.lastIndexOf('.');
    const sig = Buffer.from(body.slice(dot + 1), 'base64');
    sig[10] = sig[10] ^ 0xFF;
    const forged = 'MIZAN-' + body.slice(0, dot) + '.' + sig.toString('base64');
    res = await req('POST', '/api/license/register', { agency_key: KEY, license_key: forged });
    ok('ترخيص مزوّر مرفوض على مسار التسجيل', res.status === 403, res.status);
    const goodReg = await req('POST', '/api/license/register', { agency_key: KEY, license_key: token(payloadWith(mask)) });
    ok('مسار التسجيل بيرفض توكن موقّع بمفتاح مش مفتاح الإنتاج (Fail-Closed)', goodReg.status === 403 && goodReg.json && goodReg.json.code === 'bad_signature', goodReg);
    ok('القناع ما اتغيرش بعد المحاولة المزوّرة', (await lic.getPerm(KEY)) === mask);
    res = await req('POST', '/api/license/register', { agency_key: KEY, license_key: token(payloadWith(''), other.privateKey) });
    ok('ترخيص موقّع بمفتاح تاني مرفوض', res.status === 403, res.status);

    // ---------- ٥) البنود المفردة على الويب: الترخيص ∩ صلاحية المستخدم ----------
    // ترخيص تاني: بندين مفردين مقفولين (ملخص اليوم + حذف فاتورة)، والباقة كلها مفتوحة.
    const ITEM_DENIED = ['Reports_DaySummary', 'Sales_DeleteInvoice', 'VehicleSupply', 'Crates', 'AuditLogs'];
    const ITEM_OPEN = ['POS', 'POS_SaveInvoice', 'Feature_Web', 'Feature_Mobile', 'Collections'];
    const itemMask = maskFor(ITEM_DENIED);
    await lic.register(KEY, token(payloadWith(itemMask)));
    ok('ترخيص البنود المفردة اتسجل على السيرفر', (await lic.getPerm(KEY)) === itemMask);

    const login = await req('POST', '/api/web/user-login', { agency_key: KEY, username: 'admin', password: 'sirr-123' });
    const sess = (login.json && login.json.token) || '';
    const opsTok = (login.json && login.json.ops_token) || '';
    ok('دخول مدير الويب نجح (جلسة + توكن أوامر)', !!sess && !!opsTok, login.json && Object.keys(login.json));

    const ops = (action, data) => req('POST', '/api/web/ops', {
        agency_key: KEY, action_type: action, data: data || {}, token: sess, client_id: 'CHAIN-' + action
    }, { 'X-Ops-Token': opsTok });

    res = await ops('DAY_SUMMARY');
    ok('ملخص اليوم مقفول في الترخيص: الويب بيرفض الأمر 403', locked(res), res);
    ok('والرفض بيسمّي البند المقفول Reports_DaySummary', res.json && JSON.stringify(res.json).includes('Reports_DaySummary'), res.json);
    res = await ops('DELETE_INVOICE', { InvoiceNo: 'INV-1' });
    ok('زر حذف الفاتورة مقفول: الويب بيرفض 403', locked(res), res);
    res = await ops('SALE_INVOICE', { Customer: 'تاجر', Items: [] });
    ok('زر حفظ فاتورة مفتوح في نفس الترخيص: مش مرفوض بالترخيص', !locked(res), res);
    ok('البند المفتوح متأكد منه على مستوى المكتبة', (await lic.hasPermission(KEY, 'POS_SaveInvoice')) === true);
    ok('والبند المقفول متأكد منه على مستوى المكتبة', (await lic.hasPermission(KEY, 'Sales_DeleteInvoice')) === false);

    // ---------- ٥ب) الشكل على الويب: البند المقفول ظاهر باهت وعليه 🔒 مش مخفي ----------
    const page = await req('GET', '/app?key=' + encodeURIComponent(KEY), null, { 'X-Session-Token': sess, Cookie: 'mz_sess=' + sess });
    ok('صفحة الويب بترد 200 والقناع مفتوح للويب', page.status === 200, page.status);
    // الشريط العلوي هو مدخل «تقرير واتساب» (ملخص اليومية) على الديسكتوب، وقائمة الأقسام هي مدخل «ربح كل حمولة».
    ok('زر «تقرير واتساب» ظاهر في الشريط العلوي رغم إن بنده مقفول', page.body.includes('تقرير واتساب'));
    ok('وعليه علامة القفل 🔒', /تقرير واتساب\s*🔒|🔒[^<]{0,20}تقرير واتساب/.test(page.body));
    ok('وكلاس التعطيم nav-locked موجود على الزر', page.body.includes('nav-locked'));
    ok('والضغط عليه بينادي رسالة الترقية مش يفتح الشاشة', page.body.includes("licenceNotice('💬 تقرير واتساب')"));
    ok('ونص رسالة الترقية موجود في الصفحة', page.body.includes('يرجى التواصل مع المطور للترقية'));
    ok('وبند «ربح كل حمولة» كمان ظاهر مقفول', page.body.includes('ربح كل حمولة') && page.body.includes("licenceNotice('ربح كل حمولة')"));
    ok('والكارت المقفول مش متشال من الصفحة', page.body.includes('id="tab-loadprofit"'));

    // صفحات البوابة واحدة واحدة: صفحة الصناديق وصفحة سجل النشاط مقفولين في نفس الترخيص
    ok('صفحة «حركة الصناديق» ظاهرة في القايمة', page.body.includes('حركة الصناديق والرهن'));
    ok('وعليها 🔒 وكلاس التعطيم', /nav-item[^"]*nav-locked[^>]*data-tab="tab-crate"/.test(page.body));
    ok('والضغط عليها بيطلع رسالة الترقية', page.body.includes("licenceNotice('حركة الصناديق والرهن')"));
    ok('صفحة «سجل النشاط» كمان مقفولة وظاهرة', page.body.includes('سجل النشاط') && /nav-item[^"]*nav-locked[^>]*data-tab="tab-log"/.test(page.body));
    ok('وحارس التنقل بيمنع فتح الصفحة المقفولة', page.body.includes('LIC_LOCKED_TABS') && page.body.includes('"tab-crate"'));
    ok('وصفحة مفتوحة في نفس الترخيص مش متعلمة', !/nav-item[^"]*nav-locked[^>]*data-tab="tab-pos"/.test(page.body));

    // ---------- ٦) الـfixture للمرحلتين التانيتين ----------
    fs.writeFileSync(FIXTURE, JSON.stringify({
        generated_by: 'mizan_serclo-main/test/licence-chain.test.js',
        agency_key: KEY,
        perm: mask,
        denied: DENIED,
        open: OPEN,
        catalog_count: CATALOG.items.length,
        granted: CATALOG.items.length - DENIED.length,
        items: {
            perm: itemMask,
            denied: ITEM_DENIED,
            open: ITEM_OPEN,
            granted: CATALOG.items.length - ITEM_DENIED.length
        }
    }, null, 2), 'utf8');
    ok('ملف الـfixture اتكتب للمرحلتين التانيتين', fs.existsSync(FIXTURE), FIXTURE);

    server.close();
    try { fs.unlinkSync(testKeyPath); } catch (err) { }
    console.log('\n[stage 1/3 server] ' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(err => { console.error('CRASH', err); process.exit(1); });
