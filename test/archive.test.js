'use strict';
/*
 * أرشيف الطباعة على السحابة — lib/archive.js على السيرفر الحقيقي (api/index.js).
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/archive.test.js
 *
 * اللي بيتقاس: تسجيل الفهرس وعدد الصفحات والحجم قبل/بعد، قايمة الأرشيف بالصلاحيات،
 * فتح صفحة بجلسة، الاحتفاظ 3/6/12، وسقف 5 جيجا اللي بيطلّع الأقدم مع سبب صريح.
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.BLOB_READ_WRITE_TOKEN = 'blob-test-token';

const handler = require('../api/index.js');
const { __store, Redis } = require('@upstash/redis');


const KEY = 'AGENCY-ARCHIVE-KEY';
const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

__store.set(`keyidx:${KEY}`, 'owner-archive');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة الأرشيف',
    users: [
        { Id: 5, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') },
        { Id: 6, Username: 'viewer', FullName: 'مشاهد', Role: 'viewer', IsActive: true, PasswordHash: pbkdf2('sirr-123') }
    ]
});

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 240) : '')); } };

// وحدة الأرشيف ببديل تخزين: نفس الكود، والتخزين بس هو اللي مستبدل.
function makeFakes() {
    const f = {
        dels: [], lastTokenOpts: null, lastUploaded: null,
        blobClient: () => ({
            handleUpload: async (opts) => {
                const pathname = (opts.body && opts.body.payload && opts.body.payload.pathname) || ('archive/' + KEY + '/2026-12/doc1-p1.jpg');
                f.lastTokenOpts = await opts.onBeforeGenerateToken(pathname); // بيرمي زي المكتبة الحقيقية لو المسار مرفوض
                return { clientToken: 'fake-token', pathname };
            }
        }),
        blob: () => ({
            del: async (p) => { f.dels.push(p); return true; },
            get: async () => ({ stream: (async function* () { yield Buffer.from('jpeg'); })() }),
            put: async () => ({ url: 'x' }), list: async () => ({ blobs: [] })
        })
    };
    return f;
}

let unitArch = null;
let currentSession = null;
let currentBody = null;
async function callUnit(fakes, fn, method, body, query, extra = {}) {
    currentSession = extra.session || null;
    currentBody = body || null;
    if (!unitArch) {
        const mod = require('../lib/archive');
        unitArch = mod.create({
            redis: (() => { const R = new Redis({}); return { get: (k) => R.get(k), set: (k, v) => R.set(k, v), del: (k) => R.del(k), lpush: (k, v) => R.lpush(k, v), lrange: (k, a, b) => R.lrange(k, a, b) }; })(),
            sendJson: (res, status, obj) => { res.status = status; res.body = obj; return res; },
            readJson: async () => currentBody || {},
            requireKnownAgencyKey: async () => true,
            verifySession: () => currentSession,
            sessionTokenFromRequest: () => 'tok',
            env: { BLOB_READ_WRITE_TOKEN: 'blob-test-token' },
            blobClient: fakes.blobClient,
            blob: fakes.blob
        });
    }
    const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end() { return this; } };
    await unitArch[fn]({ headers: (extra && extra.headers) || {} }, res, query || {});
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

const page = (n) => `archive/${KEY}/2026-12/doc${n}-p1.jpg`;

(async () => {
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    const login = await req('POST', '/api/web/user-login', { agency_key: KEY, username: 'admin', password: 'sirr-123' });
    const token = (login.json && login.json.token) || '';
    const hdr = { 'X-Session-Token': token };
    ok('دخول المدير نجح', !!token, login.body.slice(0, 120));

    // ---------- رفع موقّت (ببديل التخزين) ----------
    const fakes = makeFakes();
    const up = await callUnit(fakes, 'postUploadToken', 'POST', { type: 'blob.generate-client-token', payload: { pathname: page(1) } }, { key: KEY });
    ok('مسار رفع موقّت بيرد 200', up.status === 200, up.body);
    ok('والرفع مسموح بحد 2 ميجا وJPEG بس', fakes.lastTokenOpts && fakes.lastTokenOpts.maximumSizeInBytes === 2 * 1024 * 1024, fakes.lastTokenOpts);
    const upBad = await callUnit(fakes, 'postUploadToken', 'POST', { type: 'blob.generate-client-token', payload: { pathname: 'other/' + KEY + '/x.jpg' } }, { key: KEY });
    ok('مسار بره مجلد الوكالة مرفوض', upBad.status === 400, upBad.body);

    // ---------- تسجيل فهرس: الحجم والصفحات قبل/بعد ----------
    const e1 = { id: 'doc1', date: '2026-12-10', kind: 'فاتورة مبيعات', title: 'فاتورة', party: 'تاجر', doc_no: 'INV-1', bytes: 220000, files: [page(1), page(2)] };
    const before = await req('GET', '/api/archive/list?key=' + encodeURIComponent(KEY), null, hdr);
    ok('القايمة فاضية قبل أي تسجيل', before.status === 200 && before.json.documents === 0 && before.json.bytes === 0, before.json);

    const r1 = await req('POST', '/api/archive/index?key=' + encodeURIComponent(KEY), { entry: e1 });
    ok('تسجيل مستند بصفحتين نجح', r1.status === 200 && r1.json.pages === 2, r1.json);
    ok('والحجم اتسجل 220 كيلو', r1.json.bytes === 220000, r1.json.bytes);

    const e2 = { id: 'doc2', date: '2026-12-12', kind: 'سند تحصيل', title: 'سند', party: 'تاجر2', doc_no: 'R-9', bytes: 110000, files: [page(3)] };
    const r2 = await req('POST', '/api/archive/index?key=' + encodeURIComponent(KEY), { entry: e2 });
    ok('بعد المستند التاني: 3 صفحات', r2.json.pages === 3, r2.json.pages);
    ok('والحجم بقى 330 كيلو', r2.json.bytes === 330000, r2.json.bytes);

    const again = await req('POST', '/api/archive/index?key=' + encodeURIComponent(KEY), { entry: e2 });
    ok('إعادة تسجيل نفس المستند ما بتكررش السطور', again.json.documents === 2, again.json.documents);

    // ---------- القايمة والفلترة ----------
    const list = await req('GET', '/api/archive/list?key=' + encodeURIComponent(KEY), null, hdr);
    ok('القايمة فيها مستندين', list.json.documents === 2, list.json.documents);
    ok('والفلترة بالاسم بتشتغل', (await req('GET', '/api/archive/list?key=' + encodeURIComponent(KEY) + '&q=' + encodeURIComponent('تاجر2'), null, hdr)).json.documents === 1);
    ok('والفلترة بالتاريخ بتشتغل', (await req('GET', '/api/archive/list?key=' + encodeURIComponent(KEY) + '&from=2026-12-11', null, hdr)).json.documents === 1);

    // ---------- الصلاحيات ----------
    ok('قايمة الأرشيف من غير جلسة = 401', (await req('GET', '/api/archive/list?key=' + encodeURIComponent(KEY))).status === 401);
    const vlogin = await req('POST', '/api/web/user-login', { agency_key: KEY, username: 'viewer', password: 'sirr-123' });
    const vhdr = { 'X-Session-Token': (vlogin.json && vlogin.json.token) || '' };
    ok('دور المشاهد مرفوض من الأرشيف = 403', (await req('GET', '/api/archive/list?key=' + encodeURIComponent(KEY), null, vhdr)).status === 403);

    // ---------- فتح صفحة ----------
    const f = await callUnit(fakes, 'getFile', 'GET', null, { key: KEY, id: 'doc1', page: '0' }, { session: { r: 'admin', k: KEY } });
    ok('فتح صفحة بجلسة بيرجّع صورة', f.status === 200 && String(f.headers['content-type']).includes('image/jpeg'), f.status + ' ' + f.headers['content-type']);
    ok('صفحة بره المدى = 404', (await req('GET', '/api/archive/file?key=' + encodeURIComponent(KEY) + '&id=doc1&page=9', null, hdr)).status === 404);
    ok('فتح صفحة من غير جلسة = 401', (await req('GET', '/api/archive/file?key=' + encodeURIComponent(KEY) + '&id=doc1&page=0')).status === 401);

    // ---------- شاشة الأرشيف على الويب ----------
    const pageHtml = await req('GET', '/archive?key=' + encodeURIComponent(KEY), null, hdr);
    ok('شاشة الأرشيف بترد 200 وفيها العنوان', pageHtml.status === 200 && pageHtml.body.includes('أرشيف الطباعة'), pageHtml.status);
    ok('وفيها روابط الـAPI الصح', pageHtml.body.includes('/api/archive/list') && pageHtml.body.includes('/api/archive/file'));
    ok('ومافيش توكن جلسة مكتوب في الصفحة', !pageHtml.body.includes('X-Session-Token') && !/mz_sess=/.test(pageHtml.body));
    ok('المشاهد مايفتحش شاشة الأرشيف = 403', (await req('GET', '/archive?key=' + encodeURIComponent(KEY), null, vhdr)).status === 403);
    ok('من غير جلسة بتروح للدخول', [302, 301].includes((await req('GET', '/archive?key=' + encodeURIComponent(KEY))).status));

    // ---------- الموبايل: مفتاح الوكالة يقرأ، ومايكتبش ----------
    const kh = { 'x-api-key': KEY };
    const kl = await req('GET', '/api/archive/list?key=' + encodeURIComponent(KEY), null, kh);
    ok('الموبايل (مفتاح الوكالة) يقرأ القايمة', kl.status === 200 && kl.json.documents === 2, kl.status + ' ' + JSON.stringify(kl.json).slice(0, 120));
    // فتح الصفحة بيتقاس على الوحدة ببديل التخزين (المسار الحقيقي محتاج تخزين)
    const kf = await callUnit(fakes, 'getFile', 'GET', null, { key: KEY, id: 'doc1', page: '0' }, { headers: { 'x-api-key': KEY } });
    ok('والموبايل يفتح صفحة', kf.status === 200, kf.status);
    ok('مفتاح غلط مرفوض 401', (await req('GET', '/api/archive/list?key=' + encodeURIComponent(KEY), null, { 'x-api-key': 'WRONG' })).status === 401);
    // مسارات الكتابة بمفتاح الوكالة: الكمبيوتر هو اللي بيرفع وماعندوش جلسة ويب. الموبايل مش بينادي عليها.
    const kw = await req('POST', '/api/archive/index?key=' + encodeURIComponent(KEY), { entry: { id: 'x1', date: '2026-12-13', bytes: 1000, files: [page(5)] } }, kh);
    ok('رفع الكمبيوتر بمفتاح الوكالة مقبول', kw.status === 200, kw.status);
    ok('وكود وكالة غير معروف مايرفعش 401', (await req('POST', '/api/archive/index?key=NOPE-KEY', { entry: { id: 'x2', date: '2026-12-13', files: [page(6)] } })).status === 401);

    // ---------- الاحتفاظ: 3 شهور ----------
    const cfg = await req('POST', '/api/archive/config?key=' + encodeURIComponent(KEY), { months: 3 });
    ok('تغيير الاحتفاظ لـ3 شهور', cfg.status === 200 && cfg.json.months === 3, cfg.json);
    ok('مدة غير مسموحة مرفوضة', (await req('POST', '/api/archive/config?key=' + encodeURIComponent(KEY), { months: 9 })).status === 400);

    const old = new Date(); old.setMonth(old.getMonth() - 13);
    const oldDate = old.toISOString().slice(0, 10);
    fakes.dels.length = 0;
    const oldEntry = { id: 'docOld', date: oldDate, kind: 'فاتورة', title: 'قديمة', party: 'تاجر', doc_no: 'INV-OLD', bytes: 50000, files: [page(9)] };
    const rOld = await req('POST', '/api/archive/index?key=' + encodeURIComponent(KEY), { entry: oldEntry });
    ok('المستند الأقدم من 3 شهور اتشال', rOld.json.removed_documents === 1, rOld.json.removed_documents);
    ok('والسبب مكتوب صريح (تحذير ظاهر)', /أقدم من 3 شهر/.test(rOld.json.warning || ''), rOld.json.warning);
    // المسح من التخزين بيتقاس على الوحدة ببديل التخزين: نفس الكود اللي بيرفع/بيمسح.
    fakes.dels.length = 0;
    const rOldUnit = await callUnit(fakes, 'postIndex', 'POST', { entry: { id: 'docOld2', date: oldDate, kind: 'فاتورة', title: 'قديمة', party: 'تاجر', doc_no: 'INV-OLD2', bytes: 40000, files: [page(8)] } }, { key: KEY });
    ok('واتمسح من التخزين فعلاً', fakes.dels.length === 1 && fakes.dels[0] === page(8), fakes.dels);

    // ---------- السقف: 5 جيجا ----------
    const mk = (id, bytes, date) => ({ id, date, kind: 'k', title: 't', party: 'p', doc_no: id, bytes, files: [page(id)] });
    const big = [mk('a', 3 * 1024 * 1024 * 1024, '2026-12-01'), mk('b', 3 * 1024 * 1024 * 1024, '2026-12-02')];
    const trim = handler.__archive ? null : null; // البوابة الداخلية تُقاس من الوحدة مباشرة تحت
    const mod = require('../lib/archive');
    const probe = mod.create({ redis: { get: async () => ({}), set: async () => 1, del: async () => 1, lpush: async () => 1, lrange: async () => [] }, sendJson: () => 1, readJson: async () => ({}), requireKnownAgencyKey: async () => true, verifySession: () => null, sessionTokenFromRequest: () => '', env: {} });
    const plan = probe._planTrim(big, { months: 12, cap: 5 * 1024 * 1024 * 1024 });
    ok('السقف بيطلّع الأقدم الأول', plan.drop.length === 1 && plan.drop[0].entry.id === 'a', plan.drop.map(d => d.entry.id));
    ok('والسبب cap مش retention', plan.drop[0].reason === 'cap', plan.drop[0].reason);
    ok('والباقي تحت السقف', plan.total <= 5 * 1024 * 1024 * 1024, plan.total);

    console.log(`\n${pass} passed, ${fail} failed`);
    server.close();
    process.exit(fail === 0 ? 0 : 1);
})();
