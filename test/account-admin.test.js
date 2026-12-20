'use strict';
/*
 * تبويب الإدارة جوه /account: للمطوّر بس (نفس سلطة لوحة المطوّر)، ومخفي تمامًا عن الوكالة.
 *
 * اللي بيتقاس على السيرفر الحقيقي:
 *  ١) /api/account/me بيرجّع is_admin=true بس لما ييجي رمز الإدارة الصح في X-Admin-Token،
 *     وجلسة الوكالة لوحدها = false.
 *  ٢) كل مسارات /api/admin/* بترفض جلسة الوكالة (401)، وبترفض الرمز الغلط، وبتشتغل بالرمز الصح.
 *  ٣) إيقاف/تشغيل وكالة، وإيقاف/تشغيل جهاز بعينه (وبيتنفّذ عند تسجيل الترخيص).
 *  ٤) طلبات التجديد: قايمة، تفعيل، رفض، ومبلغ التجديد لكل وكالة.
 *  ٥) صفحة الوكالة بعد إيقاف جهاز: الحالة «موقوف».
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/account-admin.test.js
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

const KEY = 'AGENCY-ADMIN-TAB';
const ADMIN = process.env.ADMIN_TOKEN;
const scryptHash = (password, salt) => new Promise((res, rej) =>
    crypto.scrypt(password, salt, 64, (e, k) => (e ? rej(e) : res(k.toString('hex')))));

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 260) : '')); } };

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const testKeyXml = '<RSAKeyValue><Modulus>' + Buffer.from(jwk.n, 'base64url').toString('base64')
    + '</Modulus><Exponent>' + Buffer.from(jwk.e, 'base64url').toString('base64') + '</Exponent></RSAKeyValue>';
const testKeyPath = path.join(os.tmpdir(), 'mizan-admintab-' + process.pid + '.xml');
fs.writeFileSync(testKeyPath, testKeyXml);

function token(payload) {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = crypto.sign('sha256', bytes, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
    return 'MIZAN-' + bytes.toString('base64') + '.' + sig.toString('base64');
}

const day = 86400000;
const iso = ms => new Date(ms).toISOString();
const dOnly = ms => iso(ms).slice(0, 10);

async function seed() {
    __store.clear();
    __store.set('user:owner', {
        username: 'owner', agency_name: 'شركة السعن', agency_key: KEY, salt: 'salt-adm-1',
        password_hash: await scryptHash('sirr-owner', 'salt-adm-1'), verified: true
    });
    __store.set(`keyidx:${KEY}`, 'owner');
    __store.set(`terms_accepted:${KEY}`, '1');
    __store.set(`agency:${KEY}`, { agency_name: 'شركة السعن', users: [] });
    __store.set(`license_info:${KEY}`, { perm: '', machine_id: 'PC-1', client_name: 'الفرع الأول', type: 'TRIAL', expiry: dOnly(Date.now() + 100 * day), devices_allowed: 2, registered_at: iso(Date.now() - 10 * day) });
    __store.set(`license_device:${KEY}:PC-1`, { machine_id: 'PC-1', client_name: 'الفرع الأول', platform: 'desktop', type: 'TRIAL', expiry: dOnly(Date.now() + 100 * day), registered_at: iso(Date.now() - 10 * day), last_seen: iso(Date.now() - 3600000) });
    __store.set(`license_device:${KEY}:PH-9`, { machine_id: 'PH-9', client_name: 'موبايل المالك', platform: 'mobile', type: 'TRIAL', expiry: dOnly(Date.now() + 5 * day), registered_at: iso(Date.now() - 9 * day), last_seen: iso(Date.now() - 7200000) });
    __store.set('config:settings', { company_name: 'ميزان', currency: 'ج', plans: { monthly: { enabled: true, label: 'شهري', months: 1, price: 300 } }, methods: {} });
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
                try { json = JSON.parse(s); } catch { }
                resolve({ status: res.statusCode, json, text: s });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

async function main() {
    const redis = new Redis();
    const lic = licensing.create({ redis, publicKeyPath: testKeyPath });
    await seed();
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    const login = await call('POST', '/api/login', { username: 'owner', password: 'sirr-owner' });
    const sess = login.json && login.json.token;
    ok('دخول الوكالة نجح', !!sess, login.json);
    const sessHdr = { Authorization: 'Bearer ' + sess };
    const admHdr = { 'X-Admin-Token': ADMIN };

    // ---------- ١) مين الأدمن ----------
    let r = await call('GET', '/api/account/me', undefined, sessHdr);
    ok('جلسة الوكالة لوحدها: is_admin=false', r.status === 200 && r.json.is_admin === false, r.json && r.json.is_admin);
    r = await call('GET', '/api/account/me', undefined, Object.assign({}, sessHdr, admHdr));
    ok('برمز الإدارة: is_admin=true', r.status === 200 && r.json.is_admin === true, r.json && r.json.is_admin);
    r = await call('GET', '/api/account/me', undefined, Object.assign({}, sessHdr, { 'X-Admin-Token': 'wrong-token-1234567890' }));
    ok('برمز غلط: is_admin=false', r.status === 200 && r.json.is_admin === false, r.json && r.json.is_admin);

    // ---------- ٢) المسارات الإدارية مقفولة على الوكالة ----------
    const adminGets = ['/api/admin/licences', '/api/admin/renewals'];
    for (const p of adminGets) {
        r = await call('GET', p, undefined, sessHdr);
        ok(p + ' بجلسة الوكالة: 401', r.status === 401, r.status);
        r = await call('GET', p, undefined, admHdr);
        ok(p + ' برمز الإدارة: 200', r.status === 200 && r.json.success !== false, r.status);
    }
    const adminPosts = [
        ['/api/admin/licences/state', { agency_key: KEY, disabled: true }],
        ['/api/admin/licences/device', { agency_key: KEY, machine_id: 'PC-1', disabled: true }],
        ['/api/admin/renewals/price', { agency_key: KEY, amount: 700 }],
        ['/api/admin/renewals/decide', { id: 'RXXX', action: 'approve' }]
    ];
    for (const [p, body] of adminPosts) {
        r = await call('POST', p, body, sessHdr);
        ok(p + ' بجلسة الوكالة: 401', r.status === 401, r.status);
    }

    // ---------- ٣) القايمة: وكالة وأجهزتها ----------
    r = await call('GET', '/api/admin/licences', undefined, admHdr);
    const ag = (r.json.agencies || []).find(a => a.key === KEY);
    ok('الوكالة ظاهرة في القايمة', !!ag, (r.json.agencies || []).map(a => a.key));
    ok('وفيها جهازين', ag && ag.devices.length === 2, ag && ag.devices.length);
    ok('والحالة شغالة', ag && ag.disabled === false && ag.state === 'active', ag && ag.state);

    // ---------- ٤) إيقاف جهاز بعينه ----------
    r = await call('POST', '/api/admin/licences/device', { agency_key: KEY, machine_id: 'PH-9', disabled: true, by: 'admin' }, admHdr);
    ok('إيقاف جهاز الموبايل اتنفّذ', r.status === 200 && r.json.disabled === true, r.json);

    r = await call('GET', '/api/account/me', undefined, sessHdr);
    const ph = (r.json.licences || []).find(x => x.machine_id === 'PH-9');
    const pc = (r.json.licences || []).find(x => x.machine_id === 'PC-1');
    ok('الوكالة تشوف الموبايل «موقوف»', ph && ph.state === 'disabled', ph && ph.state);
    ok('والكمبيوتر لسه شغال', pc && pc.state !== 'disabled', pc && pc.state);

    const phoneTok = token({ MachineId: 'PH-9', ClientName: 'موبايل المالك', Type: 'TRIAL', Expiry: dOnly(Date.now() + 30 * day), Issued: '2026-12-19' });
    const reg = await lic.register(KEY, phoneTok, { platform: 'mobile' });
    ok('تسجيل الترخيص للجهاز الموقوف مرفوض', reg.ok === false && reg.reason === 'device_disabled', reg);
    const pcTok = token({ MachineId: 'PC-1', ClientName: 'الفرع الأول', Type: 'TRIAL', Expiry: dOnly(Date.now() + 100 * day), Issued: '2026-12-19' });
    const reg2 = await lic.register(KEY, pcTok, { platform: 'desktop' });
    ok('وتسجيل جهاز شغال مقبول', reg2.ok === true, reg2);

    r = await call('POST', '/api/admin/licences/device', { agency_key: KEY, machine_id: 'PH-9', disabled: false }, admHdr);
    ok('إرجاع تشغيل الجهاز', r.status === 200 && r.json.disabled === false, r.json);
    ok('وبقى يسجّل تاني', (await lic.register(KEY, phoneTok, { platform: 'mobile' })).ok === true);

    // ---------- ٥) إيقاف الوكالة كلها ----------
    r = await call('POST', '/api/admin/licences/state', { agency_key: KEY, disabled: true, by: 'admin' }, admHdr);
    ok('إيقاف الوكالة اتنفّذ', r.status === 200 && r.json.disabled === true, r.json);
    r = await call('GET', '/api/account/me', undefined, sessHdr);
    ok('كل تراخيص الوكالة بقت «موقوف»', (r.json.licences || []).every(x => x.state === 'disabled'), (r.json.licences || []).map(x => x.state));
    await call('POST', '/api/admin/licences/state', { agency_key: KEY, disabled: false }, admHdr);

    // ---------- ٦) مبلغ التجديد وطلبات التجديد ----------
    r = await call('POST', '/api/admin/renewals/price', { agency_key: KEY, amount: 700 }, admHdr);
    ok('مبلغ التجديد اتحفظ = 700', r.status === 200 && r.json.amount === 700, r.json);

    r = await call('POST', '/api/renewal/request', { agency_key: KEY, machine_id: 'PH-9', platform: 'mobile' });
    ok('طلب تجديد من الموبايل اتسجل بمبلغ 700', r.status === 200 && r.json.amount === 700, r.json && r.json.amount);
    const reqId = r.json.request && r.json.request.id;

    r = await call('GET', '/api/admin/renewals', undefined, admHdr);
    const mine = (r.json.items || []).find(x => x.id === reqId);
    ok('الطلب ظاهر في تبويب الإدارة', !!mine, (r.json.items || []).map(x => x.id));
    ok('ومعه كود الجهاز والمنصة', mine && mine.machine_id === 'PH-9' && mine.platform === 'mobile', mine && [mine.machine_id, mine.platform]);

    r = await call('POST', '/api/admin/renewals/decide', { id: reqId, action: 'approve' }, admHdr);
    ok('تفعيل الطلب اتنفّذ', r.status === 200 && r.json.request && r.json.request.status === 'approved', r.json && r.json.request);
    r = await call('GET', '/api/admin/renewals', undefined, admHdr);
    ok('والحالة اتحدثت في القايمة', ((r.json.items || []).find(x => x.id === reqId) || {}).status === 'approved');

    r = await call('POST', '/api/admin/renewals/decide', { id: reqId, action: 'reject', reason: 'مرفوض للاختبار' }, admHdr);
    ok('الرفض كمان بيشتغل', r.status === 200 && r.json.request.status === 'rejected', r.json && r.json.request);

    // ---------- ٧) الصفحة ----------
    r = await call('GET', '/account');
    ok('صفحة /account فيها كود تبويب الإدارة', r.text.includes('adminTab') && r.text.includes('X-Admin-Token'), r.status);
    ok('والتبويب مشروط بـis_admin من السيرفر', r.text.includes('is_admin'), r.status);
    ok('ومفيش مدخل «دخول كأدمن» قدام العملاء في /account', !r.text.includes('دخول كأدمن') && !r.text.includes('adminLoginCard'), r.status);
    ok('وفيها قسم الحسابات والوكالات في تبويب الإدارة', r.text.includes('الحسابات والوكالات') && r.text.includes('accView'), r.status);
    // كارت «دخول كأدمن» اتشال من /account بقصد: العملاء مايشوفوش مدخل لوحة المطور.
    // الدخول للأدمن بقى من /admin بس، فصفحة /account ما بتحفظش رمز الإدارة في المتصفح.
    ok('وصفحة /account ما بتحفظش رمز الإدارة', !r.text.includes("sessionStorage.setItem('mz_admin'"), r.status);

    server.close();
    try { fs.unlinkSync(testKeyPath); } catch { }
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('CRASH', e); process.exit(1); });
