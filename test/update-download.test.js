'use strict';
/*
 * تحميل ملفات التحديث من مخزن خاص: راوت عام على دوميننا (/api/update/download).
 *
 * ليه: مخزن Vercel Blob عند العميل private، فمفيش رابط عام للملف. الراوت بيقرا الملف من التخزين
 * بالتوكن ويرجّعه للعميل بـContent-Type/Length واسم الملف، ورابط التحميل اللي بيتحفظ في الإصدار
 * بيبقى الراوت ده — للديسك توب وللهاتف. والبصمة (SHA-256) بتتحسب على السيرفر من بايتات الملف.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/update-download.test.js
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'test-admin-token-123';
process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_storeTEST1_secretvalue';

const BYTES = Buffer.alloc(4096);
for (let i = 0; i < BYTES.length; i++) BYTES[i] = i % 251;
const SHA = crypto.createHash('sha256').update(BYTES).digest('hex');
const BLOB_URL = 'https://storeTEST1.private.blob.vercel-storage.com/updates/Mizan_Setup_final31.exe';

// ===== بديل مكتبة التخزين =====
const blobMod = require('@vercel/blob');
const getCalls = [];
blobMod.get = async (url, opts) => {
    getCalls.push({ url, opts });
    if (url !== BLOB_URL) return null;
    return {
        statusCode: 200,
        stream: new ReadableStream({
            start(c) { c.enqueue(new Uint8Array(BYTES)); c.close(); }
        })
    };
};

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 300) : '')); } };

let server, base;
function req(method, path, body, headers = {}) {
    return new Promise(resolve => {
        const data = body === undefined ? null : JSON.stringify(body);
        const r = http.request(base + path, {
            method,
            headers: Object.assign({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.ADMIN_TOKEN }, headers, data ? { 'Content-Length': Buffer.byteLength(data) } : {})
        }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const buf = Buffer.concat(chunks);
                let j = null; try { j = JSON.parse(buf.toString('utf8')); } catch { }
                resolve({ status: res.statusCode, buf, body: buf.toString('utf8'), json: j, headers: res.headers });
            });
        });
        r.on('error', () => resolve({ status: 0, buf: Buffer.alloc(0), body: '' }));
        if (data) r.write(data);
        r.end();
    });
}

(async () => {
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    // مفتاح التحديثات لازم يتفتح عشان التحميل يشتغل (مقفول افتراضياً).
    await req('POST', '/api/admin/update', { action: 'toggle', enabled: true });

    // ---------- 1) نشر إصدار من ملف في مخزن خاص ----------
    const pub = await req('POST', '/api/admin/update', {
        action: 'publish', platform: 'desktop', version: '1.0.0', version_code: 22,
        download_url: BLOB_URL, source_url: BLOB_URL, file_name: 'Mizan_Setup_final22.exe',
        changelog: 'تجربة', signature: 'A'.repeat(80)
    });
    ok('النشر نجح', pub.status === 200 && pub.json && pub.json.success === true, pub.json);
    const rel = (pub.json && pub.json.release) || {};
    ok('رابط التحميل المحفوظ بقى راوت على دوميننا', /^https:\/\/[^/]+\/api\/update\/download\?platform=desktop$/.test(String(rel.download_url)), rel.download_url);
    ok('رابط التخزين محفوظ في source_url', rel.source_url === BLOB_URL, rel.source_url);
    ok('البصمة اتحسبت من بايتات الملف نفسه', rel.sha256 === SHA, { got: rel.sha256, want: SHA });
    ok('الحجم اتقرا من الملف', rel.size === BYTES.length, rel.size);
    ok('القراءة من التخزين استخدمت التوكن و access private', getCalls.length > 0 && getCalls[0].opts.access === 'private' && getCalls[0].opts.token === process.env.BLOB_READ_WRITE_TOKEN, getCalls[0] && getCalls[0].opts);

    // ---------- 2) التحميل من الراوت ----------
    const dl = await req('GET', '/api/update/download?platform=desktop', undefined, { Authorization: '' });
    ok('التحميل رجع 200', dl.status === 200, dl.status);
    ok('الملف رجع بنفس البايتات بالظبط', dl.buf.length === BYTES.length && crypto.createHash('sha256').update(dl.buf).digest('hex') === SHA, dl.buf.length);
    ok('Content-Type صح', String(dl.headers['content-type']).indexOf('application/octet-stream') === 0, dl.headers['content-type']);
    ok('Content-Length = حجم الملف', Number(dl.headers['content-length']) === BYTES.length, dl.headers['content-length']);
    ok('اسم الملف في Content-Disposition', /filename="Mizan_Setup_final22.exe"/.test(String(dl.headers['content-disposition'])), dl.headers['content-disposition']);

    // ---------- 3) قناة الهاتف ----------
    const dlApk = await req('GET', '/api/update/download?platform=android', undefined, { Authorization: '' });
    ok('مفيش إصدار هاتف: 404 مفهوم', dlApk.status === 404 && /مفيش/.test(String(dlApk.json && dlApk.json.message)), dlApk.json);

    // ---------- 4) إصدار قديم برابط خارجي: تحويل ----------
    __store.set('config:update:android', { version: '9.9.9', platform: 'android', download_url: 'https://example.test/app.apk', sha256: SHA, size: BYTES.length });
    const legacy = await req('GET', '/api/update/download?platform=android', undefined, { Authorization: '' });
    ok('إصدار قديم برابط خارجي: تحويل 302', legacy.status === 302 && legacy.headers.location === 'https://example.test/app.apk', { status: legacy.status, loc: legacy.headers.location });

    // ---------- 5) ملف مش موجود في التخزين ----------
    __store.set('config:update:android', { version: '9.9.9', platform: 'android', download_url: 'https://x/y.apk', source_url: 'https://storeTEST1.private.blob.vercel-storage.com/updates/missing.apk', sha256: SHA, size: 10 });
    const missing = await req('GET', '/api/update/download?platform=android', undefined, { Authorization: '' });
    ok('ملف مش موجود في التخزين: 404', missing.status === 404, missing.json);

    // ---------- 6) البصمة السيرفر هي الحقيقة ----------
    const pub2 = await req('POST', '/api/admin/update', {
        action: 'publish', platform: 'desktop', version: '1.0.1', version_code: 23,
        download_url: BLOB_URL, source_url: BLOB_URL, file_name: 'Mizan_Setup.exe',
        changelog: 'x', signature: 'B'.repeat(80), sha256: 'f'.repeat(64), allow_downgrade: false
    });
    ok('بصمة المتصفح الغلط بتتصحح من الملف', pub2.status === 200 && pub2.json.release.sha256 === SHA, pub2.json && pub2.json.release && pub2.json.release.sha256);

    server.close();
    console.log('\n' + pass + ' / ' + (pass + fail) + ' ناجح، ' + fail + ' فاشل');
    process.exit(fail ? 1 : 0);
})();
