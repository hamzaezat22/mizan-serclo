'use strict';
/*
 * النسخة الاحتياطية السحابية — lib/backups.js على السيرفر الحقيقي (api/index.js).
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/backup.test.js
 *
 * اللي بيتقاس: الرفع الموقّت (نوع الملف والمسار والحد)، تسجيل النسخة، الاحتفاظ 30 يوم،
 * سقف 2 جيجا بالأقدم يخرج الأول مع سبب صريح، القايمة، التنزيل للاسترجاع،
 * وتحذير الفشل اللي بيتسجل بدل ما يضيع.
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.BLOB_READ_WRITE_TOKEN = 'blob-test-token';

const handler = require('../api/index.js');
const { __store, Redis } = require('@upstash/redis');

const KEY = 'AGENCY-BACKUP-KEY';
const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

__store.set(`keyidx:${KEY}`, 'owner-backup');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة النسخ',
    users: [{ Id: 5, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }]
});

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 240) : '')); } };

// بديل التخزين: نفس كود الوحدة، والتخزين بس هو اللي مستبدل.
function makeFakes() {
    const f = {
        dels: [], lastTokenOpts: null, lastPath: null,
        blobClient: () => ({
            handleUpload: async (opts) => {
                const pathname = (opts.body && opts.body.payload && opts.body.payload.pathname) || (f.lastPath || '');
                f.lastTokenOpts = await opts.onBeforeGenerateToken(pathname);
                return { clientToken: 'fake-token', pathname };
            }
        }),
        blob: () => ({
            del: async (p) => { f.dels.push(p); return true; },
            get: async () => ({ stream: (async function* () { yield Buffer.from('MZBK2-cipher'); })() })
        })
    };
    return f;
}

let unitBk = null, fakes = null;
let currentBody = null;
function unit() {
    if (!unitBk) {
        fakes = makeFakes();
        const R = new Redis({});
        unitBk = require('../lib/backups').create({
            redis: { get: (k) => R.get(k), set: (k, v) => R.set(k, v), del: (k) => R.del(k), lpush: (k, v) => R.lpush(k, v), lrange: (k, a, b) => R.lrange(k, a, b) },
            sendJson: (res, status, obj) => { res.status = status; res.body = obj; return res; },
            readJson: async () => currentBody || {},
            requireKnownAgencyKey: async () => true,
            env: { BLOB_READ_WRITE_TOKEN: 'blob-test-token' },
            blobClient: fakes.blobClient,
            blob: fakes.blob
        });
    }
    return unitBk;
}

async function callUnit(fn, body, query, headers = {}) {
    currentBody = body || null;
    const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end() { return this; } };
    await unit()[fn]({ headers }, res, query || {});
    if (res.status === undefined && res.statusCode !== undefined) res.status = res.statusCode;
    return res;
}

let server, base;
function req(method, path, body, headers = {}) {
    return new Promise(resolve => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + path, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers) }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, body: s, json: j, headers: res.headers }); });
        });
        r.on('error', () => resolve({ status: 0, body: '' }));
        if (data) r.write(data);
        r.end();
    });
}

const fileOf = (n) => `backups/${KEY}/mizan-backup-${n}.mzbak`;
const isoDaysAgo = (d) => new Date(Date.now() - d * 86400000).toISOString();

(async () => {
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });
    const hdr = { 'x-api-key': KEY };
    const q = '?key=' + encodeURIComponent(KEY);

    // ---------- (1) رفع موقّت ----------
    const up = await callUnit('postUploadToken', { type: 'blob.generate-client-token', payload: { pathname: fileOf('2026-12-18') } }, { key: KEY });
    ok('مسار رفع موقّت للنسخة بيرد 200', up.status === 200, up.body);
    ok('والحد 512 ميجا للنسخة الواحدة', fakes.lastTokenOpts && fakes.lastTokenOpts.maximumSizeInBytes === 512 * 1024 * 1024, fakes.lastTokenOpts);
    const upExt = await callUnit('postUploadToken', { type: 'blob.generate-client-token', payload: { pathname: `backups/${KEY}/x.zip` } }, { key: KEY });
    ok('ملف مش .mzbak مرفوض (السحابة بتخزّن المشفّر بس)', upExt.status === 400, upExt.body);
    const upPath = await callUnit('postUploadToken', { type: 'blob.generate-client-token', payload: { pathname: 'other/x.mzbak' } }, { key: KEY });
    ok('مسار بره مجلد الوكالة مرفوض', upPath.status === 400, upPath.body);

    // ---------- (2) تسجيل نسخة ----------
    const before = await req('GET', '/api/backup/list' + q, null, hdr);
    ok('القايمة فاضية قبل أي نسخة', before.status === 200 && before.json.count === 0 && before.json.bytes === 0, before.json);
    ok('والاحتفاظ 30 يوم والسقف 2 جيجا', before.json.keep_days === 30 && before.json.cap_bytes === 2 * 1024 * 1024 * 1024, before.json);

    const c1 = await req('POST', '/api/backup/commit' + q, { entry: { id: 'b1', file: fileOf('2026-12-18'), bytes: 41_000_000, sha256: 'abc', tables: 42, rows: 90000, created_at: isoDaysAgo(0) } }, hdr);
    ok('تسجيل نسخة نجح ومعاه الحجم', c1.status === 200 && c1.json.count === 1 && c1.json.bytes === 41_000_000, c1.json);
    ok('ومفيش تحذير مسح في أول نسخة', c1.json.warning === '', c1.json.warning);

    const c2 = await req('POST', '/api/backup/commit' + q, { entry: { id: 'b2', file: fileOf('2026-12-17'), bytes: 40_000_000, created_at: isoDaysAgo(1) } }, hdr);
    ok('نسختين ببعض: العدد 2 والحجم 81 ميجا', c2.json.count === 2 && c2.json.bytes === 81_000_000, c2.json);

    const again = await req('POST', '/api/backup/commit' + q, { entry: { id: 'b2', file: fileOf('2026-12-17'), bytes: 40_000_000, created_at: isoDaysAgo(1) } }, hdr);
    ok('إعادة تسجيل نفس النسخة ما بتكررش السطر', again.json.count === 2, again.json.count);

    // ---------- (3) احتفاظ 30 يوم ----------
    const old = await callUnit('postCommit', { entry: { id: 'b-old', file: fileOf('2026-11-01'), bytes: 39_000_000, created_at: isoDaysAgo(47) } }, { key: KEY });
    ok('نسخة أقدم من 30 يوم اتشالت', old.body && old.body.count === 2, old.body && old.body.count);
    ok('والتحذير بيقول السبب: أقدم من 30 يوم', /30 يوم/.test((old.body && old.body.warning) || ''), old.body && old.body.warning);
    ok('والملف نفسه اتمسح من التخزين', fakes.dels.includes(fileOf('2026-11-01')), fakes.dels);

    // ---------- (4) سقف 2 جيجا ----------
    // ٤٠٠ ميجا × ٦ = ٢.٤ جيجا: الحد الأقصى للملف الواحد ٥١٢ ميجا، فالسقف بيتخطاه عدد النسخ.
    const big = 400 * 1024 * 1024;
    for (let i = 1; i <= 5; i++) {
        await req('POST', '/api/backup/commit' + q, { entry: { id: 'big' + i, file: fileOf('big' + i), bytes: big, created_at: isoDaysAgo(6 - i) } }, hdr);
    }
    const over = await callUnit('postCommit', { entry: { id: 'big6', file: fileOf('big6'), bytes: big, created_at: isoDaysAgo(0) } }, { key: KEY });
    ok('فوق 2 جيجا: الأقدم خرج الأول', over.body && over.body.count >= 1 && over.body.bytes <= 2 * 1024 * 1024 * 1024, over.body);
    ok('والتحذير بيقول «فوق سقف 2 جيجا»', /2 جيجا/.test((over.body && over.body.warning) || ''), over.body && over.body.warning);
    ok('واتمسح من التخزين فعلاً مش من الفهرس بس', over.body && over.body.removed >= 1 && fakes.dels.some((f) => /big\d/.test(f)), fakes.dels.slice(-3));

    // ---------- (5) فشل الرفع بيتسجل ----------
    const fl = await req('POST', '/api/backup/failed' + q, { message: 'تعذّر الاتصال بالسحابة' }, hdr);
    ok('تسجيل فشل الرفع بيرد 200', fl.status === 200, fl.body);
    const withErr = await req('GET', '/api/backup/list' + q, null, hdr);
    ok('والفشل ظاهر في القايمة مع وقته', withErr.json.last_error === 'تعذّر الاتصال بالسحابة' && !!withErr.json.last_error_at, withErr.json.last_error);
    const cleared = await req('POST', '/api/backup/commit' + q, { entry: { id: 'b3', file: fileOf('2026-12-16'), bytes: 10_000_000, created_at: isoDaysAgo(0) } }, hdr);
    const afterOk = await req('GET', '/api/backup/list' + q, null, hdr);
    ok('نجاح نسخة بعد الفشل بيمسح التحذير', cleared.status === 200 && afterOk.json.last_error === '', afterOk.json.last_error);

    // ---------- (6) التنزيل للاسترجاع ----------
    const f1 = await callUnit('getFile', null, { key: KEY, id: 'b3' });
    ok('تنزيل نسخة للاسترجاع بيرجّع بايتات', f1.status === 200 && String(f1.headers['content-type']).includes('octet-stream'), f1.status + ' ' + f1.headers['content-type']);
    ok('ونسخة مش موجودة = 404', (await req('GET', '/api/backup/file' + q + '&id=nope', null, hdr)).status === 404);

    // ---------- (7) المفتاح ----------
    ok('قايمة من غير كود وكالة = 400', (await req('GET', '/api/backup/list')).status === 400);
    ok('وكود وكالة غير معروف = 401', (await req('GET', '/api/backup/list?key=NOPE', null, { 'x-api-key': 'NOPE' })).status === 401);
    ok('وهيدر مفتاح مخالف للكود = 401', (await req('GET', '/api/backup/list' + q, null, { 'x-api-key': 'OTHER' })).status === 401);
    ok('وتسجيل نسخة من غير كود = 400', (await req('POST', '/api/backup/commit', { entry: { file: 'x' } })).status === 400);

    // ---------- (8) حجم صفر أو ملف بره المسار ----------
    ok('نسخة بحجم صفر مرفوضة', (await req('POST', '/api/backup/commit' + q, { entry: { file: fileOf('z'), bytes: 0 } }, hdr)).status === 400);
    ok('وملف بره مجلد الوكالة مرفوض', (await req('POST', '/api/backup/commit' + q, { entry: { file: 'backups/OTHER/x.mzbak', bytes: 100 } }, hdr)).status === 400);

    console.log(`\n== BackupCloud: pass=${pass} fail=${fail}`);
    server.close();
    process.exit(fail ? 1 : 0);
})();
