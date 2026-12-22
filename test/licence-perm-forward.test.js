'use strict';
/*
 * صلاحيات الوكالة: الكتابة للأمام بس، ودفع الصلاحيات من أداة الترخيص.
 *
 * بيغطي:
 *  ١. مفتاح أقدم بيسجّل (كل تشغيل) ما بيرجّعش صلاحيات الوكالة لورا — كان بيرجّعها.
 *  ٢. مفتاح أقدم بتاريخ ثابت ما بيغيّرش تاريخ انتهاء الوكالة — كان بيغيّره.
 *  ٣. GET /api/license/perm بيرجّع القناع وتاريخه للجهاز.
 *  ٤. POST /api/admin/licences/perm بيدفع صلاحيات بكود الجهاز (من غير كود الوكالة)،
 *     وبيترفض لو المفتاح اللي بيتبعت أقدم من المحفوظ.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/licence-perm-forward.test.js
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'admin-token-for-tests-0123456789';

const handler = require('../api/index.js');
const licensing = require('../lib/licensing');
const { __store, Redis } = require('@upstash/redis');

const KEY = 'AGENCY-PERM-KEY';
__store.set(`keyidx:${KEY}`, 'owner-perm');
__store.set(`terms_accepted:${KEY}`, '1');
__store.set(`agency:${KEY}`, { agency_name: 'وكالة الصلاحيات', users: [] });

let pass = 0, fail = 0;
const ok = (what, cond, detail) => {
    if (cond) { pass++; console.log('PASS  ' + what); }
    else { fail++; console.log('FAIL  ' + what + (detail !== undefined ? ' → ' + JSON.stringify(detail).slice(0, 240) : '')); }
};

const CATALOG = require('../license_catalog.json');
const INDEX = new Map(CATALOG.items.map(it => [it.key, it.i]));

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const testKeyXml = '<RSAKeyValue><Modulus>' + Buffer.from(jwk.n, 'base64url').toString('base64')
    + '</Modulus><Exponent>' + Buffer.from(jwk.e, 'base64url').toString('base64') + '</Exponent></RSAKeyValue>';
const testKeyPath = path.join(os.tmpdir(), 'mizan-perm-' + process.pid + '.xml');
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

function token(payload) {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = crypto.sign('sha256', bytes, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
    return 'MIZAN-' + bytes.toString('base64') + '.' + sig.toString('base64');
}

async function main() {
    const redis = new Redis();
    const lic = licensing.create({ redis, publicKeyPath: testKeyPath });

    let server, base;
    await new Promise(res => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; res(); }); });
    const req = (method, url, body, extraHeaders) => new Promise(resolve => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + url, {
            method,
            headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, extraHeaders || {})
        }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (e) { j = null; } resolve({ status: res.statusCode, json: j, body: s }); });
        });
        r.on('error', () => resolve({ status: 0 }));
        if (data) r.write(data);
        r.end();
    });

    // ===== ١) مفتاح جديد بيسجّل، وبعده مفتاح أقدم =====
    const newMask = maskFor(['AuditLogs']);
    const oldMask = maskFor(['AuditLogs', 'Crates', 'Feature_Mobile']);

    const regNew = await lic.register(KEY, token({
        MachineId: 'AAAA-0001-BBBB-0001', ClientName: 'وكالة الصلاحيات', Type: 'TRIAL',
        Expiry: '', Issued: '2026-12-22', Perm: newMask, Devices: 3, Months: 1
    }), { platform: 'desktop' });
    ok('تسجيل المفتاح الجديد نجح', regNew.ok === true, regNew);
    ok('قناع الوكالة بقى قناع المفتاح الجديد', (await lic.getPerm(KEY)) === newMask);

    const infoAfterNew = await redis.get(`license_info:${KEY}`);
    ok('تاريخ الوكالة اتسجل من أول تفعيل + شهر', /^\d{4}-\d{2}-\d{2}$/.test(String(infoAfterNew.expiry || '')), infoAfterNew);

    const regOld = await lic.register(KEY, token({
        MachineId: 'AAAA-0002-BBBB-0002', ClientName: 'وكالة الصلاحيات', Type: 'TRIAL',
        Expiry: '2028-12-31', Issued: '2026-12-20', Perm: oldMask, Devices: 3, Months: 0
    }), { platform: 'mobile' });
    ok('تسجيل المفتاح الأقدم مقبول للجهاز نفسه', regOld.ok === true, regOld);
    ok('قناع الوكالة ما رجعش لورا بعد المفتاح الأقدم', (await lic.getPerm(KEY)) === newMask);
    ok('تاريخ انتهاء الوكالة ما اتغيّرش بالمفتاح الأقدم', String((await redis.get(`license_info:${KEY}`)).expiry) === String(infoAfterNew.expiry));

    // ===== ٢) قراءة الصلاحيات للجهاز =====
    let res = await req('GET', '/api/license/perm?key=' + encodeURIComponent(KEY));
    ok('GET /api/license/perm بيرجّع 200', res.status === 200, res);
    ok('بيرجّع نفس القناع', res.json && res.json.perm === newMask, res.json);
    ok('بيرجّع تاريخ المفتاح اللي كتبه', res.json && res.json.issued === '2026-12-22', res.json);

    res = await req('GET', '/api/license/perm?key=UNKNOWN-KEY');
    ok('كود وكالة غير معروف بيترفض 401', res.status === 401, res.status);

    // ===== ٣) دفع الصلاحيات من أداة الترخيص بكود الجهاز =====
    const pushed = maskFor(['Crates']);
    res = await req('POST', '/api/admin/licences/perm', { machine_ids: ['AAAA-0002-BBBB-0002'], perm: pushed, issued: '2026-12-23' }, { 'X-Admin-Token': process.env.ADMIN_TOKEN });
    ok('دفع الصلاحيات من غير رمز إدارة بيترفض', (await req('POST', '/api/admin/licences/perm', { machine_ids: ['AAAA-0002-BBBB-0002'], perm: pushed })).status === 401);
    ok('دفع الصلاحيات بكود الجهاز نجح', res.status === 200 && res.json && res.json.results && res.json.results.length === 1, res.json);
    ok('الوكالة اتلاقت من كود الجهاز', res.json && res.json.results[0].agency_key === KEY, res.json);
    ok('القناع اتغيّر في الوكالة', (await lic.getPerm(KEY)) === pushed);
    ok('تاريخ القناع بقى تاريخ الدفع', (await lic.getPermRecord(KEY)).issued === '2026-12-23');

    // دفع أقدم = مرفوض
    res = await req('POST', '/api/admin/licences/perm', { machine_ids: ['AAAA-0001-BBBB-0001'], perm: oldMask, issued: '2026-12-19' }, { 'X-Admin-Token': process.env.ADMIN_TOKEN });
    ok('دفع بتاريخ أقدم بيترفض كتابةً', res.status === 200 && res.json && res.json.results[0].changed === false, res.json);
    ok('القناع فضل زي ما هو', (await lic.getPerm(KEY)) === pushed);

    // نفس اليوم = مقبول (تصحيح في نفس اليوم)
    const sameDay = maskFor(['Feature_Mobile']);
    const same = await lic.setPermForward(KEY, sameDay, '2026-12-23', 'admin');
    ok('نفس اليوم بيتقبل (تصحيح في نفس اليوم)', same.changed === true && (await lic.getPerm(KEY)) === sameDay, same);

    // كود جهاز مش مسجّل
    res = await req('POST', '/api/admin/licences/perm', { machine_ids: ['ZZZZ-9999-ZZZZ-9999'], perm: newMask }, { 'X-Admin-Token': process.env.ADMIN_TOKEN });
    ok('كود جهاز مش مسجّل بيرجّع 404 مفهوم', res.status === 404 && res.json && res.json.code === 'device_not_registered', res.json);

    // ===== ٤) القناع الفاضي (كل الصلاحيات) بيتكتب زي أي قناع =====
    const cleared = await lic.setPermForward(KEY, '', '2026-12-24', 'admin');
    ok('فتح كل الصلاحيات بيتكتب', cleared.changed === true && (await lic.getPerm(KEY)) === '', cleared);

    server.close();
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(err => { console.error('CRASH', err); process.exit(1); });
