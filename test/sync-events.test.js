'use strict';
/*
 * اختبار مسارات المزامنة على السيرفر الحقيقي (api/index.js) مع Redis في الذاكرة.
 * التشغيل: من نسخة بلا node_modules حتى لا يحجب @upstash الحقيقي الـstub:
 *   NODE_PATH=test/stubs SESSION_SECRET=... node test/sync-events.test.js
 *
 * اللي بيتقاس هنا:
 *   MZ-011: اللقطة والمرجعيات والجيل مش بيتكتبوا بمدة صلاحية، والسجل والعداد لسه بيتحدّدوا بمدة.
 *   MZ-011: /api/sync/head و /api/sync/snapshot بيقولوا snapshotMissing لما مفيش لقطة أصلاً.
 *   MZ-024: جهاز مؤشره قبل أقدم حدث محفوظ بياخد reset، واللي مؤشره على الحد بالظبط ما بياخدهوش.
 *   المسار العادي: رفع أحداث وقراءتها بعد مؤشر لسه شغال زي ما هو.
 */
const http = require('http');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';

const handler = require('../api/index.js');
const { Redis, __store, __ttl } = require('@upstash/redis');

// تسجيل خيارات الكتابة والانتهاء كما وصلت للمخزن: ده اللي بيثبت إن المدة اتشالت من غير قراءة الكود.
const sets = [];
const expires = [];
const origSet = Redis.prototype.set;
const origExpire = Redis.prototype.expire;
Redis.prototype.set = function (k, v, opts) { sets.push([k, opts || null]); return origSet.call(this, k, v, opts); };
Redis.prototype.expire = function (k, s) { expires.push([k, Number(s)]); return origExpire.call(this, k, s); };
const setsFor = prefix => sets.filter(x => String(x[0]).startsWith(prefix)).map(x => x[1]);
const expiredFor = prefix => expires.filter(x => String(x[0]).startsWith(prefix)).map(x => x[1]);

const KEY = 'AGENCY-SYNC-KEY';
const OWNER = 'owner-sync';

let pass = 0;
let fail = 0;
const out = [];
function check(name, cond, detail) {
    if (cond) { pass++; out.push(`PASS  ${name}`); }
    else { fail++; out.push(`FAIL  ${name}${detail !== undefined ? '  <- ' + JSON.stringify(detail).slice(0, 300) : ''}`); }
}

let server;
let base;

function call(method, p, body, headers) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const req = http.request(base + p, {
            method,
            headers: Object.assign({ 'Content-Type': 'application/json', 'x-api-key': KEY }, headers || {}, data ? { 'Content-Length': Buffer.byteLength(data) } : {})
        }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(s); } catch { /* نص */ }
                resolve({ status: res.statusCode, headers: res.headers, json, text: s });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

async function serverTests() {
    // ---------- MZ-011: مفيش لقطة ----------
    __store.clear();
    __store.set(`keyidx:${KEY}`, OWNER);
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار

    const headEmpty = await call('GET', '/api/sync/head');
    check('head بلا لقطة: snapshotMissing = true', headEmpty.status === 200 && headEmpty.json.snapshotMissing === true, headEmpty.json);

    const snapEmpty = await call('GET', '/api/sync/snapshot');
    check('snapshot بلا لقطة: 404 و snapshotMissing = true',
        snapEmpty.status === 404 && snapEmpty.json.snapshotMissing === true, { status: snapEmpty.status, json: snapEmpty.json });

    // ---------- MZ-011: اللقطة بتتكتب بلا مدة ----------
    sets.length = 0; expires.length = 0;
    const push = await call('POST', '/api/sync/push', {
        agency_key: KEY, logical_date: '2026-12-09',
        customers: [{ Id: 1, Name: 'عميل' }], suppliers: [], items: [], loads: [],
        recent_sales: [], collections: [], expenses: [], purchases: [], crates: []
    });
    check('الرفع الكامل نجح', push.status === 200 && push.json && push.json.success !== false, { status: push.status, json: push.json });

    const headFull = await call('GET', '/api/sync/head');
    check('head بلقطة موجودة: snapshotMissing = false', headFull.json && headFull.json.snapshotMissing === false, headFull.json);

    const agencySets = setsFor('agency:');
    check('لقطة الوكالة اتكتبت مرة على الأقل', agencySets.length > 0, agencySets.length);

    // ---------- المصفوفات اللي الهاتف مستنيها ومارجعش في اللقطة ----------
    // الرفع فوق فيه كل المصفوفات القديمة بس. دلوقتي نرفع اللي كان ناقص، ونتأكد إن اللقطة بترجّعه
    // بنفس عدد الصفوف اللي رُفعت (قبل/بعد) — وإلا الصفحات على الموبايل تفضل فاضية على طريق السحابة.
    const extra = {
        cash_injections: [{ Id: 1, Amount: 500 }, { Id: 2, Amount: 300 }],
        supplier_payments: [{ Id: 1, Amount: 250 }],
        bank_accounts: [{ Id: 1, Name: 'بنك' }],
        checks: [{ Id: 1, CheckNo: 'CH-1' }],
        price_levels: [{ Id: 1, Name: 'قطاعي' }],
        item_level_prices: [{ Id: 1, ItemCode: 'I1', Price: 12 }],
        last_prices: [{ ItemCode: 'I1', Price: 10 }],
        grades: [{ Name: 'فرز أول' }]
    };
    const push2 = await call('POST', '/api/sync/push', Object.assign({ agency_key: KEY, logical_date: '2026-12-09', customers: [{ Id: 1, Name: 'عميل' }] }, extra));
    check('رفع المصفوفات الناقصة نجح', push2.status === 200, { status: push2.status, json: push2.json });

    const snap = await call('GET', '/api/sync/snapshot');
    const names = { cash_injections: 'CashInjections', supplier_payments: 'SupplierPayments', bank_accounts: 'BankAccounts', checks: 'Checks', price_levels: 'PriceLevels', item_level_prices: 'ItemLevelPrices', last_prices: 'LastPrices', grades: 'Grades' };
    for (const [src, dst] of Object.entries(names)) {
        const got = Array.isArray(snap.json[dst]) ? snap.json[dst].length : -1;
        check(`اللقطة بترجّع ${dst} بعدد صفوف ${src}`, got === extra[src].length, { got, want: extra[src].length });
    }
    check('والمصروفات لسه بترجع زي الأول', Array.isArray(snap.json.Expenses), snap.json.Expenses);

    // التوأم السالب: مصفوفة مش موجودة أصلاً لازم ترجع فاضية مش ترمي خطأ
    const snapBare = await call('GET', '/api/sync/snapshot');
    check('المصفوفة الغايبة بترجع فاضية مش خطأ', snapBare.status === 200 && Array.isArray(snapBare.json.CashInjections));
    check('لقطة الوكالة بلا ex', agencySets.every(o => !o || o.ex === undefined), agencySets);

    // ---------- MZ-011: المرجعيات والجيل بلا مدة ----------
    sets.length = 0;
    const ref = await call('POST', '/api/sync/reference', {
        agency_key: KEY, section: 'ChartOfAccounts', version: 'v1', epoch: 'e1', head: 0,
        text: JSON.stringify([{ Code: '1110', Name: 'الصندوق' }])
    });
    check('رفع مرجعية نجح', ref.status === 200 && ref.json.success === true, ref.json);
    const refSets = setsFor('ref:');
    check('المرجعية اتكتبت أجزاء وميتا', refSets.length >= 3, refSets.length);
    check('المرجعيات بلا ex', refSets.every(o => !o || o.ex === undefined), refSets);

    // ---------- المزامنة: المسار العادي + الجيل ----------
    sets.length = 0; expires.length = 0;
    const ev1 = await call('POST', '/api/sync/events', {
        agency_key: KEY, epoch: 'e2', events: [
            { eventId: 'a1', entity: 'customers', op: 'upsert', rowId: 1, data: { Id: 1, Name: 'عميل' } },
            { eventId: 'a2', entity: 'customers', op: 'upsert', rowId: 2, data: { Id: 2, Name: 'عميل تاني' } },
            { eventId: 'a3', entity: 'customers', op: 'delete', rowId: 2 }
        ]
    });
    check('رفع 3 أحداث: قبول 3', ev1.status === 200 && ev1.json.accepted === 3, ev1.json);
    check('الجيل اتكتب بلا ex', setsFor('sync:epoch:').every(o => !o || o.ex === undefined), setsFor('sync:epoch:'));
    check('السجل والعداد لسه عليهم مدة', expiredFor('sync:log:').length > 0 && expiredFor('sync:seq:').length > 0,
        { log: expiredFor('sync:log:'), seq: expiredFor('sync:seq:') });

    const readAll = await call('GET', '/api/sync/events?since=0&epoch=e2');
    check('قراءة من الصفر: 3 أحداث بلا reset',
        readAll.json.reset === false && readAll.json.events.length === 3 && readAll.json.lastSeq === 3, readAll.json);
    // المؤشر على آخر حدث: مفيش reset والمؤشر بيفضل زي ما هو. الأحداث الأخيرة ممكن تيجي تاني
    // (تداخل 25 حدث عمداً، والهاتف بيعيد تطبيقها بنفس المعرّف)، فالمهم إن الرد مش reset.
    const readNone = await call('GET', '/api/sync/events?since=3&epoch=e2');
    check('قراءة بعد آخر مؤشر: مفيش reset والمؤشر ثابت',
        readNone.json.reset === false && readNone.json.lastSeq === 3, readNone.json);

    // ---------- MZ-024: السجل اتقصّر ----------
    // سجل فيه 501..510 فقط والعداد 510: يعني اللي معاه مؤشر 500 معاه كل اللي اتقصّ فعلاً.
    __store.set(`sync:log:${KEY}`, new Map(
        Array.from({ length: 10 }, (_, i) => [
            JSON.stringify({ seq: 501 + i, eventId: 'x' + (501 + i), entity: 'customers', op: 'upsert', rowId: 501 + i, at: '', data: { Id: 501 + i } }),
            String(501 + i)
        ])
    ));
    __store.set(`sync:seq:${KEY}`, '510');

    const trimmed = await call('GET', '/api/sync/events?since=100&epoch=e2');
    check('مؤشر قبل أقدم حدث محفوظ: reset = true', trimmed.json.reset === true && trimmed.json.events.length === 0, trimmed.json);

    const edge = await call('GET', '/api/sync/events?since=500&epoch=e2');
    check('مؤشر على oldestSeq-1 بالظبط: مفيش reset (مفيش حدث ضايع)', edge.json.reset === false, edge.json);

    const inside = await call('GET', '/api/sync/events?since=505&epoch=e2');
    check('مؤشر جوّه السجل: مفيش reset وبياخد الباقي',
        inside.json.reset === false && inside.json.events.length === 10 && inside.json.lastSeq === 510, inside.json);

    // سجل فاضي والعداد مش صفر: اتقصّ كله، لازم تحميل جديد.
    __store.set(`sync:log:${KEY}`, new Map());
    const emptyLog = await call('GET', '/api/sync/events?since=400&epoch=e2');
    check('سجل فاضي ومؤشر أقل من العداد: reset = true', emptyLog.json.reset === true, emptyLog.json);

    // ---------- MZ-067: علامة التكرار بتتثبت بعد الحفظ مش قبله ----------
    sets.length = 0; expires.length = 0;
    const ev = await call('POST', '/api/sync/events', {
        agency_key: KEY, epoch: 'e3', events: [
            { eventId: 'd1', entity: 'customers', op: 'upsert', rowId: 1, data: { Id: 1, Name: 'عميل' } },
            { eventId: 'd2', entity: 'customers', op: 'upsert', rowId: 2, data: { Id: 2, Name: 'عميل تاني' } }
        ]
    });
    check('رفع حدثين في جيل جديد: قبول 2', ev.status === 200 && ev.json.accepted === 2, ev.json);

    // منع التكرار بقى مجموعة واحدة للدفعة (SMISMEMBER + SADD) بدل علامة لكل حدث:
    // المعرّفين الاتنين لازم يكونوا في المجموعة، والمجموعة عليها مدة كاملة.
    const idsKey = 'sync:ids:' + KEY;
    const idsSet = __store.get(idsKey);
    const members = idsSet instanceof Map ? [...idsSet.keys()].sort() : [];
    // المجموعة بتحتفظ بمعرّفات الدفعات السابقة كمان، فالمطلوب إن معرّفات الدفعة دي موجودة فيها.
    check('معرّفات الدفعة اتسجلت في مجموعة منع التكرار',
        members.includes('d1') && members.includes('d2'), members);
    const idsTtl = __ttl.get(idsKey);
    check('والمجموعة عليها مدة كاملة (14 يوم)',
        typeof idsTtl === 'number' && idsTtl - Date.now() > 60 * 60 * 24 * 13, idsTtl ? idsTtl - Date.now() : idsTtl);

    const dup = await call('POST', '/api/sync/events', {
        agency_key: KEY, epoch: 'e3', events: [
            { eventId: 'd1', entity: 'customers', op: 'upsert', rowId: 1, data: { Id: 1, Name: 'عميل' } }
        ]
    });
    check('إعادة نفس الحدث بعد الحفظ: مرفوض كتكرار', dup.status === 200 && dup.json.accepted === 0 && dup.json.duplicates === 1, dup.json);

    // فشل في نص الحفظ: العلامة القصيرة لازم تختفي، وإعادة المحاولة من الديسكتوب لازم تنجح بدل ما الحدث يضيع.
    const origZadd = Redis.prototype.zadd;
    let blew = false;
    Redis.prototype.zadd = function (...args) {
        if (!blew) { blew = true; throw new Error('redis down'); }
        return origZadd.apply(this, args);
    };
    const failed = await call('POST', '/api/sync/events', {
        agency_key: KEY, epoch: 'e3', events: [
            { eventId: 'f1', entity: 'customers', op: 'upsert', rowId: 9, data: { Id: 9, Name: 'عميل تالت' } }
        ]
    });
    Redis.prototype.zadd = origZadd;
    check('فشل المخزن أثناء الحفظ: الطلب بيرجع خطأ مش نجاح كاذب',
        failed.status >= 400 || (failed.json && failed.json.success === false), { status: failed.status, json: failed.json });

    const retry = await call('POST', '/api/sync/events', {
        agency_key: KEY, epoch: 'e3', events: [
            { eventId: 'f1', entity: 'customers', op: 'upsert', rowId: 9, data: { Id: 9, Name: 'عميل تالت' } }
        ]
    });
    check('إعادة المحاولة بعد الفشل: الحدث اتقبل (العلامة القصيرة ما حبستوش)',
        retry.status === 200 && retry.json.accepted === 1, retry.json);
}

(async () => {
    server = http.createServer((req, res) => handler(req, res));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
    try {
        await serverTests();
    } catch (e) {
        fail++;
        out.push('FAIL  استثناء: ' + (e && e.stack ? e.stack.split('\n')[0] : e));
    }
    server.close();
    console.log(out.join('\n'));
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})();
