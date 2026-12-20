'use strict';
/*
 * توقيع الإصدار على السيرفر: لو MIZAN_UPDATE_SIGNING_KEY متسجّل، النشر من صفحة الأدمن
 * بيوقّع البصمة بنفسه (بدون أداة PowerShell على جهاز حد)، والتوقيع لازم يتحقق بالمفتاح العام
 * اللي جوه البرنامج (update_public.xml) — نفس اللي العميل بيتحقق بيه قبل التثبيت.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... MIZAN_UPDATE_SIGNING_KEY="$(cat key.pem)" node test/updates-sign.test.js
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'admin-token-test-123';
const KEY = process.env.MIZAN_UPDATE_SIGNING_KEY || '';

const handler = require('../api/index.js');
let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 260) : '')); } };

const SHA = 'c'.repeat(64);
const PUB_XML = fs.readFileSync(path.join(__dirname, '..', '..', 'MizanDesktop_audited_v2', 'update_public.xml'), 'utf8');
const xmlPublicKey = () => {
    const m = PUB_XML.match(/<Modulus>([^<]+)<\/Modulus>/)[1];
    const e = PUB_XML.match(/<Exponent>([^<]+)<\/Exponent>/)[1];
    return crypto.createPublicKey({ key: { kty: 'RSA', n: Buffer.from(m, 'base64').toString('base64url'), e: Buffer.from(e, 'base64').toString('base64url') }, format: 'jwk' });
};

(async () => {
    if (!KEY) { console.log('SKIP  مفيش MIZAN_UPDATE_SIGNING_KEY'); process.exit(0); }
    let server, base;
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });
    const req = (method, url, body, headers) => new Promise(resolve => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + url, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers || {}) }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, json: j, body: s }); });
        });
        r.on('error', () => resolve({ status: 0 }));
        if (data) r.write(data);
        r.end();
    });
    const admin = { Authorization: 'Bearer ' + process.env.ADMIN_TOKEN };

    const g = await req('GET', '/api/admin/update?platform=desktop', null, admin);
    ok('شاشة الأدمن بتقول إن التوقيع على السيرفر مفعّل', g.status === 200 && g.json.sign_ready === true, g.json && g.json.sign_ready);

    const pub = await req('POST', '/api/admin/update', {
        platform: 'desktop', version: '1.0.0', version_code: 21, download_url: 'https://example.com/mizan.exe',
        sha256: SHA, signature: '', size: 12345, file_name: 'MizanSetup.exe', changelog: '- تجربة'
    }, admin);
    ok('نشر ديسك توب بلا توقيع من الشاشة: نجح', pub.status === 200 && pub.json.success === true, pub.json);
    const sig = pub.json && pub.json.release && pub.json.release.signature;
    ok('السيرفر حط توقيع في الإصدار', !!(sig && sig.length > 64), sig && sig.slice(0, 20));
    let verified = false;
    try { verified = crypto.verify('sha256', Buffer.from(SHA, 'utf8'), { key: xmlPublicKey(), padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(sig, 'base64')); } catch (e) { verified = false; }
    ok('التوقيع يتحقق بالمفتاح العام اللي جوه البرنامج', verified);

    const chk = await req('GET', '/api/system/check-update?platform=desktop&version=1.0&build=20');
    ok('العميل القديم يلاقي التحديث + التوقيع + البصمة', chk.status === 200 && chk.json.has_update === true && chk.json.signature === sig && chk.json.sha256 === SHA, chk.json && { has_update: chk.json.has_update, sig: !!chk.json.signature });

    server.close();
    console.log('\n' + pass + ' نجح / ' + fail + ' فشل');
    process.exit(fail ? 1 : 0);
})();
