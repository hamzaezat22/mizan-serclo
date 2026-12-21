'use strict';
/*
 * اختبار: سعة لقطة السحابة بعد ما بقى الكمبيوتر يرفع الجداول كاملة (بدل «اليوم» فقط).
 *
 * اللي بيتقاس: الكمبيوتر يرفع 1000 فاتورة في اللقطة، ثم يوصل حدث واحد (فاتورة جديدة).
 * الحدث بيدخل على اللقطة (patchSnapshot) — والمفروض اللقطة تفضل 1001، مش تتقص لـRECENT_CAP.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/sync-snapshot-cap.test.js
 */
const http = require('http');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const KEY = 'AGENCY-CAP-KEY';
const OWNER = 'owner-cap';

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
                resolve({ status: res.statusCode, headers: res.headers, json, text: s });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

const sales = Array.from({ length: 1000 }, (_, i) => ({ Id: i + 1, Value: 100 + i, Date: '2026-12-01', CustomerName: 'عميل ' + (i + 1) }));

async function tests() {
    __store.clear();
    __store.set(`keyidx:${KEY}`, OWNER);
    __store.set(`terms_accepted:${KEY}`, '1');

    const push = await call('POST', '/api/sync/push', {
        agency_key: KEY,
        logical_date: '2026-12-20',
        customers: [{ Id: 1, Name: 'عميل' }],
        suppliers: [], items: [], loads: [],
        recent_sales: sales,
        collections: [], expenses: [], purchases: [], crates: [], weighbridge_tickets: []
    });
    check('رفع لقطة فيها 1000 فاتورة: نجح', push.status === 200, { status: push.status, json: push.json });

    const snap1 = await call('GET', '/api/sync/snapshot');
    check('قبل أي حدث: اللقطة فيها 1000 فاتورة',
        Array.isArray(snap1.json.Transactions) && snap1.json.Transactions.length === 1000,
        { got: Array.isArray(snap1.json.Transactions) ? snap1.json.Transactions.length : -1 });

    const ev = await call('POST', '/api/sync/events', {
        agency_key: KEY,
        epoch: 'cap-epoch',
        events: [
            { eventId: 'cap-1', entity: 'transactions', op: 'upsert', rowId: 1001, at: '2026-12-20T10:00:00Z', data: { Id: 1001, Value: 500, Date: '2026-12-20', CustomerName: 'عميل جديد' } }
        ]
    });
    check('رفع حدث فاتورة واحدة: مقبول', ev.status === 200 && ev.json.accepted === 1, ev.json);

    const snap2 = await call('GET', '/api/sync/snapshot');
    const count2 = Array.isArray(snap2.json.Transactions) ? snap2.json.Transactions.length : -1;
    check('بعد حدث واحد: اللقطة فيها 1001 فاتورة (الحدث ما بيقصّش الجدول)', count2 === 1001, { got: count2 });
    check('والفاتورة الجديدة موجودة فعلاً في اللقطة',
        Array.isArray(snap2.json.Transactions) && snap2.json.Transactions.some(t => Number(t.Id) === 1001),
        { found: Array.isArray(snap2.json.Transactions) && snap2.json.Transactions.some(t => Number(t.Id) === 1001) });

    // حذف: الصف يختفي، والعدد ينقص واحد بالظبط
    const del = await call('POST', '/api/sync/events', {
        agency_key: KEY,
        epoch: 'cap-epoch',
        events: [
            { eventId: 'cap-2', entity: 'transactions', op: 'delete', rowId: 1, at: '2026-12-20T10:05:00Z' }
        ]
    });
    check('رفع حدث حذف: مقبول', del.status === 200 && del.json.accepted === 1, del.json);

    const snap3 = await call('GET', '/api/sync/snapshot');
    const count3 = Array.isArray(snap3.json.Transactions) ? snap3.json.Transactions.length : -1;
    check('بعد الحذف: 1000 فاتورة بالظبط', count3 === 1000, { got: count3 });
    check('والمحذوفة اختفت', Array.isArray(snap3.json.Transactions) && !snap3.json.Transactions.some(t => Number(t.Id) === 1),
        { stillThere: Array.isArray(snap3.json.Transactions) && snap3.json.Transactions.some(t => Number(t.Id) === 1) });

    // نفس الشيء على جدول تحليلات (collections) — عشان التأكد إن التقص مش في transactions بس
    const many = Array.from({ length: 900 }, (_, i) => ({ Id: i + 1, Amount: 10 + i, Date: '2026-12-02' }));
    const push3 = await call('POST', '/api/sync/push', {
        agency_key: KEY,
        logical_date: '2026-12-20',
        customers: [{ Id: 1, Name: 'عميل' }],
        suppliers: [], items: [], loads: [],
        recent_sales: sales,
        collections: many, expenses: [], purchases: [], crates: [], weighbridge_tickets: []
    });
    check('رفع لقطة فيها 900 تحصيل: نجح', push3.status === 200, { status: push3.status });

    const ev2 = await call('POST', '/api/sync/events', {
        agency_key: KEY,
        epoch: 'cap-epoch',
        events: [
            { eventId: 'cap-3', entity: 'collections', op: 'upsert', rowId: 901, at: '2026-12-20T11:00:00Z', data: { Id: 901, Amount: 77, Date: '2026-12-20' } }
        ]
    });
    check('رفع حدث تحصيل: مقبول', ev2.status === 200 && ev2.json.accepted === 1, ev2.json);

    const snap4 = await call('GET', '/api/sync/snapshot');
    const colCount = Array.isArray(snap4.json.Collections) ? snap4.json.Collections.length : -1;
    check('بعد حدث تحصيل: 901 تحصيل (الحدث ما بيقصّش الجدول)', colCount === 901, { got: colCount });

    // الترتيب: الأحدث أولاً (الهاتف بيعرض بالقائمة من غير ترتيب إضافي)
    const first = Array.isArray(snap4.json.Collections) ? Number(snap4.json.Collections[0].Id) : -1;
    check('أحدث تحصيل في أول المصفوفة', first === 901, { first });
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
