'use strict';
/*
 * رفع ملفات التحديث من صفحة المطور: من غير أي مكتبة في المتصفح.
 *
 * اللي بيتقاس هنا (على api/index.js و lib/billing.js الحقيقيين):
 *   1) POST /api/admin/update/upload بشكل blob.generate-client-token بيرجّع توكن عميل حقيقي
 *      (vercel_blob_client_<storeId>_...) + معرّف المخزن + عنوان الرفع الرسمي + access + api_version.
 *   2) معرّف المخزن اللي بيرجع هو نفسه اللي جوه التوكن (المتصفح ما بيفسّرش توكن).
 *   3) المسار/الامتداد الغلط بيترفض برسالة واضحة، ورسالة الخطأ بترجع للمتصفح زي ما هي.
 *   4) بلا BLOB_READ_WRITE_TOKEN الرد 501 برسالة مفهومة.
 *   5) سكربت لوحة المطور اللي بيتقدم للمتصفح مفيهوش أي import خارجي ولا رفع لدومين تالت (الرفع على أجزاء).
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/update-upload.test.js
 */
const http = require('http');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'test-admin-token-123';
// توكن قراءة/كتابة شكلي: المكتبة بتشتق منه معرّف المخزن محلياً (بدون أي شبكة).
process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_storeTEST1_secretvalue';

const handler = require('../api/index.js');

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
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, body: s, json: j }); });
        });
        r.on('error', () => resolve({ status: 0, body: '' }));
        if (data) r.write(data);
        r.end();
    });
}

(async () => {
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    // ---------- 1) توكن الرفع ----------
    const body = { type: 'blob.generate-client-token', payload: { pathname: 'updates/mizan_setup_final27.exe', clientPayload: null, multipart: false } };
    const r1 = await req('POST', '/api/admin/update/upload', body);
    ok('طلب التوكن نجح', r1.status === 200 && r1.json && r1.json.success === true, r1.json);
    const tok = (r1.json && r1.json.token) || '';
    ok('التوكن توكن عميل حقيقي من المكتبة', tok.startsWith('vercel_blob_client_storeTEST1_'), tok.slice(0, 40));
    ok('معرّف المخزن مطابق للتوكن', r1.json && r1.json.storeId === 'storeTEST1', r1.json && r1.json.storeId);
    ok('عنوان الرفع هو نفس مسار المكتبة الرسمي',
        r1.json && r1.json.upload_url === 'https://vercel.com/api/blob/?pathname=updates%2Fmizan_setup_final27.exe', r1.json && r1.json.upload_url);
    ok('الوصول public ونسخة الـAPI محددة', r1.json && r1.json.access === 'public' && r1.json.api_version === '13', r1.json && [r1.json.access, r1.json.api_version]);
    ok('الحد الأقصى للحجم 500 ميجا', r1.json && r1.json.max_size === 500 * 1024 * 1024, r1.json && r1.json.max_size);
    ok('الشكل القديم (type/clientToken) لسه موجود للتوافق', r1.json && r1.json.type === 'blob.generate-client-token' && r1.json.clientToken === tok);

    // ---------- 2) امتداد ممنوع ----------
    const r2 = await req('POST', '/api/admin/update/upload', { type: 'blob.generate-client-token', payload: { pathname: 'updates/evil.txt', multipart: false } });
    ok('امتداد غير مسموح بيترفض 400', r2.status === 400, r2.json);
    ok('ورسالة الرفض الحقيقية بترجع للمتصفح', !!(r2.json && /امتداد/.test(String(r2.json.message))), r2.json && r2.json.message);

    // ---------- 3) بلا توكن تخزين ----------
    const keep = process.env.BLOB_READ_WRITE_TOKEN;
    delete process.env.BLOB_READ_WRITE_TOKEN;
    const r3 = await req('POST', '/api/admin/update/upload', body);
    ok('بلا BLOB_READ_WRITE_TOKEN الرد 501 برسالة مفهومة', r3.status === 501 && !!(r3.json && /BLOB_READ_WRITE_TOKEN/.test(String(r3.json.message))), r3.json);
    process.env.BLOB_READ_WRITE_TOKEN = keep;

    // ---------- 4) سكربت المتصفح ----------
    const page = await req('GET', '/admin', undefined, { Authorization: '' });
    const html = page.body || '';
    ok('لوحة المطور بتتقدم للمتصفح', page.status === 200 && html.length > 5000, html.length);
    ok('مفيش أي استيراد من esm.sh في سكربت المتصفح', html.indexOf("import('https://esm.sh") < 0 && html.indexOf('import("https://esm.sh') < 0);
    ok('الرفع بقى على أجزاء من نفس الأصل (postChunk + uploadInChunks)', html.indexOf('function postChunk') > 0 && html.indexOf('async function uploadInChunks') > 0);
    ok('المتصفح ما بيروحش لدومين التخزين مباشرة', html.indexOf('vercel.com/api/blob') < 0 && html.indexOf('blob.vercel-storage.com') < 0);

    server.close();
    console.log('\n' + pass + ' / ' + (pass + fail) + ' ناجح، ' + fail + ' فاشل');
    process.exit(fail ? 1 : 0);
})();
