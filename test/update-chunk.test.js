'use strict';
/*
 * رفع ملفات التحديث على أجزاء من نفس الأصل (المتصفح → سيرفرنا → Vercel Blob multipart).
 *
 * القيد اللي شكّل التصميم: جسم طلب الفنكشن ≤ 4.5MB، وكل part في Vercel Blob لازم ≥ 5MB ما عدا الأخير.
 * فالمتصفح يبعت 4MB، والسيرفر يجمّع كل جزئين (8MB) في part واحد. الاختبار هنا بيثبت ده بالترتيب
 * الفعلي للنداءات: مفيش part بيتعمل بجزء فردي غير الأخير، والأجزاء الزوجية بتطلع 8MB مجموع جزئين.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/update-chunk.test.js
 */
const http = require('http');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'test-admin-token-123';
process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_storeTEST1_secretvalue';

// ===== بديل مكتبة التخزين: بنسجّل كل نداء وبنرجّع ردود معقولة =====
const blobMod = require('@vercel/blob');
const calls = { create: [], part: [], complete: [] };
blobMod.createMultipartUpload = async (pathname, opts) => {
    calls.create.push({ pathname, opts });
    return { key: 'key-' + pathname, uploadId: 'upload-1' };
};
blobMod.uploadPart = async (pathname, body, opts) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    calls.part.push({ pathname, len: buf.length, partNumber: opts.partNumber, head: buf.slice(0, 4).toString('latin1'), tail: buf.slice(-4).toString('latin1') });
    return { etag: 'etag-' + opts.partNumber, partNumber: opts.partNumber };
};
blobMod.completeMultipartUpload = async (pathname, parts, opts) => {
    calls.complete.push({ pathname, parts, opts });
    return { url: 'https://store1.public.blob.vercel-storage.com/' + pathname, downloadUrl: 'https://store1.public.blob.vercel-storage.com/' + pathname + '?download=1', pathname };
};

const handler = require('../api/index.js');
const { __store, __ttl } = require('@upstash/redis');

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 300) : '')); } };

let server, base;
function send(headers, body) {
    return new Promise(resolve => {
        const r = http.request(base + '/api/admin/update/chunk', {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/octet-stream', 'Content-Length': body ? body.length : 0 }, headers)
        }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, body: s, json: j }); });
        });
        r.on('error', () => resolve({ status: 0, body: '' }));
        if (body) r.write(body);
        r.end();
    });
}
const TOK = process.env.ADMIN_TOKEN;
const chunkHeaders = (id, n, total, name) => ({
    'x-admin-token': TOK, 'x-upload-id': id, 'x-part-number': String(n), 'x-total-parts': String(total), 'x-file-name': encodeURIComponent(name || 'Mizan_Setup.exe')
});
const bufOf = (ch, size) => Buffer.alloc(size, ch);

(async () => {
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    // ---------- الحراسة ----------
    const noTok = await send({ 'x-upload-id': 'abcdefgh', 'x-part-number': '1', 'x-total-parts': '1', 'x-file-name': 'a.exe' }, bufOf(1, 10));
    ok('بلا توكن أدمن: 401', noTok.status === 401, noTok.json);
    const badTok = await send(Object.assign(chunkHeaders('abcdefgh', 1, 1), { 'x-admin-token': 'wrong-token-123' }), bufOf(1, 10));
    ok('توكن غلط: 401', badTok.status === 401, badTok.json);
    const badExt = await send(chunkHeaders('abcdefgh', 1, 1, 'evil.txt'), bufOf(1, 10));
    ok('امتداد ممنوع: 400 برسالته', badExt.status === 400 && /امتداد/.test(String(badExt.json && badExt.json.message)), badExt.json);
    const badNums = await send(chunkHeaders('abcdefgh', 3, 2), bufOf(1, 10));
    ok('رقم جزء أكبر من الإجمالي: 400', badNums.status === 400, badNums.json);
    const tooMany = await send(chunkHeaders('abcdefgh', 1, 200), bufOf(1, 10));
    ok('عدد أجزاء أكبر من حد 500 ميجا: 400', tooMany.status === 400, tooMany.json);
    const noBlobTok = (() => { const k = process.env.BLOB_READ_WRITE_TOKEN; delete process.env.BLOB_READ_WRITE_TOKEN; return k; })();
    const noBlob = await send(chunkHeaders('abcdefgh', 1, 1), bufOf(1, 10));
    ok('بلا BLOB_READ_WRITE_TOKEN: 501', noBlob.status === 501 && /BLOB_READ_WRITE_TOKEN/.test(String(noBlob.json && noBlob.json.message)), noBlob.json);
    process.env.BLOB_READ_WRITE_TOKEN = noBlobTok;

    // ---------- ملف 3 أجزاء: فردي، زوجي، وأخير فردي ----------
    calls.create.length = 0; calls.part.length = 0; calls.complete.length = 0;
    const id3 = 'upload-3-chunks-0001';
    const A = bufOf(0x41, 1000), B = bufOf(0x42, 1000), C = bufOf(0x43, 700);

    const r1 = await send(chunkHeaders(id3, 1, 3), A);
    ok('الجزء 1: 200 ومفيش part لسه', r1.status === 200 && r1.json && r1.json.success && calls.part.length === 0, { status: r1.status, parts: calls.part.length });
    ok('الجزء 1: بدأ multipart على updates/ باسم الملف', calls.create.length === 1 && calls.create[0].pathname === 'updates/Mizan_Setup.exe', calls.create[0] && calls.create[0].pathname);
    ok('الجزء 1: الوصول private (المخزن خاص) والتوكن متبعت', calls.create[0] && calls.create[0].opts.access === 'private' && calls.create[0].opts.token === process.env.BLOB_READ_WRITE_TOKEN, calls.create[0] && calls.create[0].opts.access);
    const holdTtl = __ttl.get(`upchunk:${id3}:hold:1`);
    ok('الجزء 1: الجزء اتحفظ مؤقتًا بمدة ساعة', __store.get(`upchunk:${id3}:hold:1`) !== undefined && Math.abs(Number(holdTtl) - (Date.now() + 3600 * 1000)) < 120000, holdTtl);

    const r2 = await send(chunkHeaders(id3, 2, 3), B);
    ok('الجزء 2: 200 واتعمل part واحد', r2.status === 200 && calls.part.length === 1, { status: r2.status, parts: calls.part.length });
    ok('الجزء 2: الـpart الأول = الجزء 1 + الجزء 2 (مش 4MB لوحدهم)', calls.part[0] && calls.part[0].len === 2000 && calls.part[0].head === 'AAAA' && calls.part[0].tail === 'BBBB', calls.part[0]);
    ok('الجزء 2: رقم الـpart = 1', calls.part[0] && calls.part[0].partNumber === 1);
    ok('الجزء 2: الجزء المؤقت اتمسح بعد الدمج', __store.get(`upchunk:${id3}:hold:1`) === undefined);

    const r3 = await send(chunkHeaders(id3, 3, 3), C);
    ok('الجزء 3 (الأخير): 200 ورجّع رابط', r3.status === 200 && r3.json && /^https:\/\//.test(String(r3.json.url)), r3.json);
    ok('الجزء 3: الجزء الأخير اترفع لوحده (مسموح أصغر من 5MB)', calls.part.length === 2 && calls.part[1].len === 700 && calls.part[1].partNumber === 2, calls.part[1]);
    ok('الجزء 3: الإكمال اتعمل بالـparts بالترتيب', calls.complete.length === 1 && calls.complete[0].parts.length === 2 && calls.complete[0].parts[0].partNumber === 1 && calls.complete[0].parts[1].partNumber === 2, calls.complete[0] && calls.complete[0].parts);
    ok('الجزء 3: الحجم الكلي اتجمّع صح', r3.json && r3.json.size === 2700, r3.json && r3.json.size);
    ok('الجزء 3: حالة الرفع اتمسحت', __store.get(`upchunk:${id3}`) === undefined);

    // ---------- ملف 4 أجزاء: آخر part = زوج كامل ----------
    calls.create.length = 0; calls.part.length = 0; calls.complete.length = 0;
    const id4 = 'upload-4-chunks-0002';
    await send(chunkHeaders(id4, 1, 4, 'Mizan_Mobile.apk'), bufOf(0x44, 500));
    await send(chunkHeaders(id4, 2, 4, 'Mizan_Mobile.apk'), bufOf(0x45, 500));
    await send(chunkHeaders(id4, 3, 4, 'Mizan_Mobile.apk'), bufOf(0x46, 500));
    const r4 = await send(chunkHeaders(id4, 4, 4, 'Mizan_Mobile.apk'), bufOf(0x47, 500));
    ok('4 أجزاء: 200 ورابط', r4.status === 200 && r4.json && /^https:\/\//.test(String(r4.json.url)), r4.json);
    ok('4 أجزاء: part واحدة لكل جزئين (2 parts)', calls.part.length === 2 && calls.part[0].len === 1000 && calls.part[1].len === 1000, calls.part);
    ok('4 أجزاء: نوع ملف الـAPK متبعت للتخزين', calls.create[0] && calls.create[0].opts.contentType === 'application/vnd.android.package-archive', calls.create[0] && calls.create[0].opts.contentType);

    // ---------- جزء فاضي / جزء تايه ----------
    calls.part.length = 0; calls.create.length = 0;
    const empty = await send(chunkHeaders('upload-empty-00003', 1, 2), Buffer.alloc(0));
    ok('جزء فاضي: 400', empty.status === 400, empty.json);
    const lost = await send(chunkHeaders('upload-lost-000004', 2, 3), bufOf(0x48, 100));
    ok('رفع مش موجود (انتهت صلاحيته): 409', lost.status === 409, lost.json);
    const orphan = await send(chunkHeaders('upload-orphan-0005', 1, 2), bufOf(0x49, 100));
    const orphan2 = await send(chunkHeaders('upload-orphan-0005', 2, 2), bufOf(0x4a, 100));
    ok('رفع جزئين متسلسل عادي', orphan.status === 200 && orphan2.status === 200 && !!orphan2.json.url, orphan2.json);

    // ---------- التبديل التلقائي للوصول: مخزن خاص + إعداد public ----------
    const realCreate = blobMod.createMultipartUpload;
    const seenAccess = [];
    blobMod.createMultipartUpload = async (pathname, opts) => {
        seenAccess.push(opts.access);
        if (opts.access === 'public') throw new Error('Vercel Blob: Cannot use public access on a private store. The store is configured with private access.');
        return realCreate(pathname, opts);
    };
    const oldAccess = process.env.BLOB_ACCESS;
    process.env.BLOB_ACCESS = 'public';
    const sw1 = await send(chunkHeaders('upload-switch-0006', 1, 1, 'Mizan_Setup.exe'), bufOf(0x4b, 300));
    process.env.BLOB_ACCESS = oldAccess;
    blobMod.createMultipartUpload = realCreate;
    ok('لو الإعداد public والمخزن خاص: بيتبدّل private ويكمّل', sw1.status === 200 && !!sw1.json.url, sw1.json);
    ok('التبديل جرّب public الأول وبعدها private', seenAccess.length === 2 && seenAccess[0] === 'public' && seenAccess[1] === 'private', seenAccess);

    // ---------- سكربت المتصفح ----------
    const page = await new Promise(resolve => {
        http.get(base + '/admin', res => { let s = ''; res.on('data', c => (s += c)); res.on('end', () => resolve(s)); }).on('error', () => resolve(''));
    });
    ok('سكربت لوحة المطور فيه postChunk وuploadInChunks', page.indexOf('function postChunk') > 0 && page.indexOf('async function uploadInChunks') > 0);
    ok('بيرفع على /api/admin/update/chunk بنفس الأصل', page.indexOf("'/api/admin/update/chunk'") > 0);
    ok('بيقسّم على 4 ميجا', page.indexOf('4 * 1024 * 1024') > 0);
    ok('مفيش أي طلب لدومين تالت (esm.sh/vercel.com/api/blob)', page.indexOf('esm.sh') < 0 && page.indexOf('vercel.com/api/blob') < 0);

    server.close();
    console.log('\n' + pass + ' / ' + (pass + fail) + ' ناجح، ' + fail + ' فاشل');
    process.exit(fail ? 1 : 0);
})();
