'use strict';
/*
 * تنبيهات التلاعب بالساعة: الجهاز بيكتشف إرجاع الساعة، بيسجل الحدث محليًا، وبيبعته للسيرفر
 * أول ما يتصل. صفحة المطوّر بتعرض العدد وآخر مرة على سطر العميل، والسجل العام بياخد سطر لكل حدث.
 *
 * اللي بيتقاس على السيرفر الحقيقي:
 *   - /api/license/tamper محمي بكود وكالة معروف (401 لغيره، 400 من غير كود).
 *   - كل حدث بيتحفظ على الوكالة، والعدد وآخر حدث بيظهروا في /api/admin/licences.
 *   - بيتسجل في السجل العام (audit) بسطر فيه عدد المرات.
 *   - التنبيه ما بيقفلش حاجة: الموبايل والويب بيفضلوا شغالين.
 *   - السجل محدود بـ 200 حدث للوكالة (ما بيكبرش بلا حد).
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/licence-tamper.test.js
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

const KEY = 'AGENCY-TAMPER-KEY';
const UNKNOWN = 'AGENCY-TAMPER-NOT-REGISTERED';
const TOKEN = process.env.ADMIN_TOKEN;
const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

__store.set(`keyidx:${KEY}`, 'owner-' + KEY);
__store.set(`terms_accepted:${KEY}`, '1');
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة اختبار التلاعب',
    users: [{ Id: 9, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }]
});

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 240) : '')); } };

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const testKeyXml = '<RSAKeyValue><Modulus>' + Buffer.from(jwk.n, 'base64url').toString('base64')
    + '</Modulus><Exponent>' + Buffer.from(jwk.e, 'base64url').toString('base64') + '</Exponent></RSAKeyValue>';
const testKeyPath = path.join(os.tmpdir(), 'mizan-tamper-' + process.pid + '.xml');
fs.writeFileSync(testKeyPath, testKeyXml);

function token(payload) {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = crypto.sign('sha256', bytes, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
    return 'MIZAN-' + bytes.toString('base64') + '.' + sig.toString('base64');
}

const permKey = () => token({ MachineId: 'AAAA-1111-BBBB-2222', ClientName: 'Wakala Tamper', Type: 'PERM', Expiry: '', Issued: '2026-11-01' });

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
    const postTamper = (body) => req('POST', '/api/license/tamper', body, { 'x-api-key': (body && body.agency_key) || '' });

    await lic.register(KEY, permKey());

    // ---------- ١) الحماية ----------
    let res = await postTamper({ machine_id: 'AAAA-1111-BBBB-2222', kind: 'clock_rollback' });
    ok('حدث بلا كود وكالة: 400', res.status === 400, res.status);
    res = await postTamper({ agency_key: UNKNOWN, machine_id: 'X', kind: 'clock_rollback' });
    ok('حدث بكود وكالة غير مسجل: 401', res.status === 401, res.status);
    const beforeAny = await lic.getTamper(KEY);
    ok('ومحاولة مرفوضة ما سجلتش حدث', beforeAny.count === 0, beforeAny);

    // ---------- ٢) أول حدث ----------
    const firstAt = new Date('2026-12-19T00:10:00.000Z').toISOString();
    res = await postTamper({ agency_key: KEY, machine_id: 'AAAA-1111-BBBB-2222', kind: 'clock_rollback', at: firstAt, detail: 'آخر بصمة: 2026-12-01' });
    ok('حدث صحيح: اتقبل', res.status === 200 && res.json && res.json.success === true, res);
    ok('والعدد بقى ١', res.json && res.json.count === 1, res.json && res.json.count);

    // ---------- ٣) حدث تاني (نوع مختلف) ----------
    const secondAt = new Date('2026-12-19T00:20:00.000Z').toISOString();
    res = await postTamper({ agency_key: KEY, machine_id: 'AAAA-1111-BBBB-2222', kind: 'key_issued_future', at: secondAt, detail: 'تاريخ الجهاز أقدم من إصدار المفتاح' });
    ok('حدث تاني: العدد ٢', res.json && res.json.count === 2, res.json && res.json.count);

    const summary = await lic.getTamper(KEY);
    ok('الملخص: العدد ٢', summary.count === 2, summary);
    ok('وآخر حدث هو الأحدث', summary.last_at === secondAt, summary.last_at);
    ok('وآخر حدث شايل نوعه', summary.last_kind === 'key_issued_future', summary.last_kind);
    ok('وآخر حدث شايل كود الجهاز', summary.last_machine === 'AAAA-1111-BBBB-2222', summary.last_machine);

    // ---------- ٤) صفحة المطوّر بتعرض التنبيه على سطر العميل ----------
    res = await req('GET', '/api/admin/licences', null, { Authorization: 'Bearer ' + TOKEN });
    const row = res.json && (res.json.agencies || []).find(a => a.key === KEY);
    ok('سطر العميل فيه عدّاد التلاعب', row && row.tamper_count === 2, row && row.tamper_count);
    ok('وفيه تاريخ آخر مرة', row && row.tamper_last_at === secondAt, row && row.tamper_last_at);
    ok('وفيه كود الجهاز', row && row.tamper_last_machine === 'AAAA-1111-BBBB-2222', row && row.tamper_last_machine);
    ok('والإجمالي فيه عدد العملاء اللي عليهم تنبيه', res.json && res.json.totals && res.json.totals.tampered >= 1, res.json && res.json.totals);

    // ---------- ٥) السجل العام ----------
    const audit = (__store.get('audit') || []).filter(x => x.action === 'licence_tamper');
    ok('السجل العام فيه سطر لكل حدث', audit.length === 2, audit.length);
    ok('والسطر فيه عدد المرات', audit.some(x => String(x.detail).includes('عدد المرات: 2')), audit.map(x => x.detail));

    // ---------- ٦) التنبيه ما بيقفلش حاجة ----------
    res = await req('GET', '/api/mobile/orders?key=' + KEY);
    ok('تنبيه التلاعب ما بيقفلش الموبايل', !(res.status === 403 && res.json && res.json.code === 'license_disabled'), res.status);
    res = await req('POST', '/api/web/ops?key=' + KEY, { agency_key: KEY, action: 'REPORT_PERIOD' });
    ok('ولا الويب', !(res.status === 403 && res.json && res.json.code === 'license_disabled'), res.status);
    const stateAfter = await lic.getState(KEY);
    ok('وحالة الترخيص فضلت شغالة', stateAfter.disabled === false, stateAfter);

    // ---------- ٧) السجل محدود: ٢٠٠ حدث للوكالة ----------
    for (let i = 0; i < 205; i++) {
        await lic.recordTamper(KEY, { machine_id: 'AAAA-1111-BBBB-2222', kind: 'clock_rollback', at: new Date(Date.now() + i).toISOString() });
    }
    const capped = await lic.getTamper(KEY);
    ok('السجل متقفل عند ٢٠٠ حدث', capped.count === 200, capped.count);

    server.close();
    try { fs.unlinkSync(testKeyPath); } catch { }
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('CRASH', e); process.exit(1); });
