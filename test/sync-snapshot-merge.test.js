'use strict';
/*
 * اختبار الرفع التفاضلي للقطة السحابية (body.partial + body.merge).
 *
 * اللي بيتقاس:
 *  - لقطة كاملة ١٠٠٠ فاتورة، وبعدها رفعة جزئية فيها فاتورة واحدة جديدة → السحابة ١٠٠١ مش ١.
 *  - رفعة جزئية فاضية → اللقطة ما تتفضّاش.
 *  - تعديل صف قديم في الرفعة الجزئية → الصف يتستبدل والعدد ما يتغيّرش.
 *  - مصفوفة مش في قائمة partial → تتفضّى زي الأول (السلوك القديم محفوظ).
 *  - /api/sync/head بيعلن snapshotMerge.
 *  - الحذف لسه بيوصل بأحداث المزامنة ويشيل الصف من اللقطة المدمجة.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/sync-snapshot-merge.test.js
 */
const http = require('http');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const KEY = 'AGENCY-MERGE-KEY';
const OWNER = 'owner-merge';

let pass = 0;
let fail = 0;
const out = [];
function check(name, cond, detail) {
    if (cond) { pass++; out.push(`PASS  ${name}`); }
    else { fail++; out.push(`FAIL  ${name}${detail !== undefined ? '  <- ' + JSON.stringify(detail).slice(0, 300) : ''}`); }
}

let server;
let base;

function call(method, p, body) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const req = http.request(base + p, {
            method,
            headers: Object.assign({ 'Content-Type': 'application/json', 'x-api-key': KEY }, data ? { 'Content-Length': Buffer.byteLength(data) } : {})
        }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(s); } catch { /* نص */ }
                resolve({ status: res.statusCode, json, text: s });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

const full = Array.from({ length: 1000 }, (_, i) => ({ Id: i + 1, Value: 100 + i, Date: '2026-12-01' }));

async function tests() {
    __store.clear();
    __store.set(`keyidx:${KEY}`, OWNER);
    __store.set(`terms_accepted:${KEY}`, '1');

    // السيرفر بيعلن إنه بيفهم الرفع التفاضلي
    const head = await call('GET', '/api/sync/head');
    check('head بيعلن snapshotMerge = true', head.status === 200 && head.json.snapshotMerge === true, head.json);

    // ١) لقطة كاملة
    const push1 = await call('POST', '/api/sync/push', {
        agency_key: KEY, logical_date: '2026-12-20',
        customers: [{ Id: 1, Name: 'عميل' }], suppliers: [], items: [{ Id: 1, Name: 'صنف' }], loads: [],
        recent_sales: full, collections: [], expenses: [], purchases: [], crates: [], weighbridge_tickets: []
    });
    check('لقطة كاملة ١٠٠٠ فاتورة: نجح', push1.status === 200 && push1.json.success !== false, push1.json);

    let snap = await call('GET', '/api/sync/snapshot');
    check('اللقطة فيها ١٠٠٠ فاتورة', snap.json.Transactions.length === 1000, { got: snap.json.Transactions.length });

    // ٢) رفعة تفاضلية: فاتورة واحدة جديدة
    const delta = await call('POST', '/api/sync/push', {
        agency_key: KEY, logical_date: '2026-12-20',
        partial: ['recent_sales'],
        recent_sales: [{ Id: 1001, Value: 5, Date: '2026-12-20' }]
    });
    check('الرفعة الجزئية نجحت والسيرفر قال إنه دمج recent_sales',
        delta.status === 200 && Array.isArray(delta.json.merged) && delta.json.merged.includes('recent_sales'), delta.json);

    snap = await call('GET', '/api/sync/snapshot');
    check('بعد الرفعة الجزئية: ١٠٠١ فاتورة (مفيش صف قديم ضاع)',
        snap.json.Transactions.length === 1001, { got: snap.json.Transactions.length });
    check('والجديدة موجودة', snap.json.Transactions.some(t => Number(t.Id) === 1001));
    check('والقديمة لسه موجودة (Id=1)', snap.json.Transactions.some(t => Number(t.Id) === 1));

    // ٣) رفعة جزئية فاضية: ما تمسحش حاجة
    const empty = await call('POST', '/api/sync/push', {
        agency_key: KEY, logical_date: '2026-12-20', partial: ['recent_sales'], recent_sales: []
    });
    check('رفعة جزئية فاضية: نجحت', empty.status === 200, empty.json);
    snap = await call('GET', '/api/sync/snapshot');
    check('رفعة جزئية فاضية ما بتفضّيش اللقطة (١٠٠١)', snap.json.Transactions.length === 1001, { got: snap.json.Transactions.length });

    // ٤) تعديل صف قديم جوه الرفعة الجزئية
    const upd = await call('POST', '/api/sync/push', {
        agency_key: KEY, logical_date: '2026-12-20', partial: ['recent_sales'],
        recent_sales: [{ Id: 5, Value: 999, Date: '2026-12-20' }]
    });
    check('رفعة تعديل صف قديم: نجحت', upd.status === 200, upd.json);
    snap = await call('GET', '/api/sync/snapshot');
    const row5 = snap.json.Transactions.find(t => Number(t.Id) === 5);
    check('الصف القديم اتحدّث والعدد زي ما هو',
        snap.json.Transactions.length === 1001 && row5 && Number(row5.Value) === 999,
        { count: snap.json.Transactions.length, row5 });

    // ٥) مصفوفة مش في partial: السلوك القديم (استبدال)
    const repl = await call('POST', '/api/sync/push', {
        agency_key: KEY, logical_date: '2026-12-20', items: [{ Id: 2, Name: 'صنف تاني' }]
    });
    check('رفعة بدون partial: نجحت', repl.status === 200, repl.json);
    snap = await call('GET', '/api/sync/snapshot');
    check('items اتستبدلت زي الأول (صف واحد)', Array.isArray(snap.json.Items) && snap.json.Items.length === 1, snap.json.Items);
    check('والفواتير ما اتلمستش (١٠٠١)', snap.json.Transactions.length === 1001, { got: snap.json.Transactions.length });

    // ٦) الحذف لسه بيوصل بالأحداث
    const del = await call('POST', '/api/sync/events', {
        agency_key: KEY, epoch: 'merge-epoch',
        events: [{ eventId: 'm-1', entity: 'transactions', op: 'delete', rowId: 5, at: '2026-12-20T12:00:00Z' }]
    });
    check('حدث حذف: مقبول', del.status === 200 && del.json.accepted === 1, del.json);
    snap = await call('GET', '/api/sync/snapshot');
    check('المحذوف اتشال من اللقطة المدمجة (١٠٠٠)',
        snap.json.Transactions.length === 1000 && !snap.json.Transactions.some(t => Number(t.Id) === 5),
        { got: snap.json.Transactions.length });

    // ٧) الترتيب: الأحدث أولاً بعد الدمج
    const firstId = Number(snap.json.Transactions[0].Id);
    check('أحدث فاتورة في أول المصفوفة', firstId === 1001, { firstId });

    // ٨) عميل جزئي في وضع الدمج: القايمة ما تتفضّاش
    const cust = await call('POST', '/api/sync/push', {
        agency_key: KEY, logical_date: '2026-12-20', partial: ['customers'],
        customers: [{ Id: 2, Name: 'عميل تاني' }]
    });
    check('رفعة عميل جزئية: نجحت', cust.status === 200, cust.json);
    snap = await call('GET', '/api/sync/snapshot');
    check('العملاء اتدموا (٢ مش ١)', Array.isArray(snap.json.Customers) && snap.json.Customers.length === 2, snap.json.Customers);
}

(async () => {
    server = http.createServer((req, res) => handler(req, res));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
    try {
        await tests();
    } catch (e) {
        fail++;
        out.push('FAIL  استثناء: ' + (e && e.stack ? e.stack.split('\n')[0] : e));
    }
    server.close();
    console.log(out.join('\n'));
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})();
