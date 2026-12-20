'use strict';
/*
 * قياس تكلفة المزامنة بالأوامر الفعلية: بيشغّل معالج السيرفر الحقيقي (api/index.js) على
 * Redis في الذاكرة مع عدّاد أوامر، وبيطبع كم أمر كل مسار بيستهلك.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=test-secret-0123456789-0123456789-abcdef node test/redis-cost-harness.js
 */
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const stub = require('@upstash/redis');
const handler = require('../api/index.js');

const KEY = 'AGENCY-COST-1';
function seed() {
    stub.__store.set(`keyidx:${KEY}`, 'owner@test');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
    stub.__store.set(`agency:${KEY}`, { agency_name: 'وكالة قياس', customers: [], recent_sales: [] });
}

function fakeRes() {
    const r = new EventEmitter();
    r.statusCode = 200; r.headersSent = false; r.body = '';
    r.writeHead = (c) => { r.statusCode = c; r.headersSent = true; return r; };
    r.setHeader = () => r;
    r.write = (b) => { r.body += b; return true; };
    r.end = (b) => { if (b) r.body += b; r.emit('done'); return r; };
    return r;
}

async function call(method, path, body) {
    // req لازم يكون Readable حقيقي: readJson في السيرفر بيقرأ بـ for await
    const req = new Readable({ read() {} });
    req.method = method;
    req.url = path;
    req.headers = { host: 'test', 'x-agency-key': KEY };
    const res = fakeRes();
    const done = new Promise(resolve => res.once('done', resolve));
    handler(req, res);
    req.push(body === undefined ? null : JSON.stringify(body));
    req.push(null);
    await done;
    let json = null;
    try { json = JSON.parse(res.body); } catch (e) { json = null; }
    return { status: res.statusCode, json };
}

async function measure(label, fn) {
    stub.__resetCommands();
    const out = await fn();
    const n = stub.__commands();
    console.log(`${label.padEnd(46)} ${String(n).padStart(5)} أمر Redis   ${out && out.status ? 'HTTP ' + out.status + ' ' : ''}${JSON.stringify(out).slice(0, 90)}`);
    return n;
}

(async () => {
    seed();
    const epoch = 'ep-1';

    // 1) دفعة أوامر من الكمبيوتر (5 أحداث) — نفس مسار الرفع الحقيقي
    const push = await measure('دفعة رفع من الكمبيوتر (5 أحداث)', async () => {
        const r = await call('POST', '/api/sync/events', {
            epoch,
            events: Array.from({ length: 5 }, (_, i) => ({ eventId: 'e' + i, entity: 'transactions', op: 'upsert', rowId: i + 1, data: { Id: i + 1, Value: 10 } })),
        });
        return { status: r.status, accepted: r.json && r.json.accepted, cursor: r.json && r.json.cursor };
    });

    // 2) الاستطلاع الرخيص الجديد (بعد أول دفعة، المفتاح موجود)
    const cheap = await measure('استطلاع رخيص /api/sync/head/cheap', async () => {
        const r = await call('GET', `/api/sync/head/cheap?since=5&epoch=${encodeURIComponent(epoch)}`);
        return { status: r.status, changed: r.json && r.json.changed, head: r.json && r.json.head };
    });

    // 3) أول استطلاع لوكالة قديمة بلا مفتاح حالة (bootstrap)
    stub.__store.delete(`sync:state:${KEY}`);
    const boot = await measure('أول استطلاع (bootstrap، مرة واحدة)', async () => {
        const r = await call('GET', `/api/sync/head/cheap?since=5&epoch=${encodeURIComponent(epoch)}`);
        return { status: r.status, changed: r.json && r.json.changed, boot: r.json && r.json.bootstrapped };
    });

    // 4) الاستطلاع القديم الطويل (wait=1) بمهلة قصيرة — نفس المسار اللي كان شغال
    const longPoll = await measure('استطلاع طويل قديم (wait=1, timeout=1.2s)', async () => {
        const r = await call('GET', `/api/sync/head?wait=1&since=5&epoch=${encodeURIComponent(epoch)}&timeout=1200`);
        return { status: r.status, changed: r.json && r.json.changed };
    });

    // 5) سحب الأحداث بعد التغيّر
    const pull = await measure('سحب أحداث /api/sync/events?since=0', async () => {
        const r = await call('GET', `/api/sync/events?since=0&epoch=${encodeURIComponent(epoch)}`);
        return { status: r.status, events: r.json && r.json.events && r.json.events.length };
    });

    // 6) سحب اللقطة (بعد التغيّر، نادر)
    const snap = await measure('سحب لقطة /api/sync/snapshot', async () => {
        const r = await call('GET', `/api/sync/snapshot?key=${KEY}`);
        return { status: r.status, ok: r.json && r.json.success };
    });

    // ---------------- الحساب اليومي/الشهري ----------------
    const HOURS = 10;                 // ساعات العمل اللي التطبيق فيها مفتوح
    const changesPerDay = 60;         // حركات فعلية في اليوم
    const pushesPerDay = 60;          // دفعات من الكمبيوتر (كل نبضة 45 ثانية بتفرّغ المعلّق)
    const snapshotsPerDay = 4;        // تحميل كامل نادر (إعادة تشغيل/تصفير جلسة)
    const perDay = (pollSec) => Math.round((HOURS * 3600) / pollSec) * cheap + pushesPerDay * push + changesPerDay * pull + snapshotsPerDay * snap;

    const newPerDay = perDay(40);
    const new60 = perDay(60);
    const new120 = perDay(120);
    const oldPerDay = (HOURS * 3600 / 20) * longPoll + pushesPerDay * push + changesPerDay * pull + snapshotsPerDay * snap;

    const f = n => n.toLocaleString('en-US');
    console.log('\nالافتراضات: تطبيق مفتوح ' + HOURS + ' ساعات/يوم، ' + changesPerDay + ' حركة/يوم، '
        + pushesPerDay + ' دفعة من الكمبيوتر/يوم، ' + snapshotsPerDay + ' تحميل كامل/يوم.');
    console.log('الاستطلاع الطويل القديم كل 20 ثانية: ' + f(Math.round(HOURS * 3600 / 20)) + ' استطلاع/يوم.');
    console.log('\nالتصميم الجديد (استطلاع 40 ثانية): ' + f(newPerDay) + ' أمر/يوم للوكالة = ' + f(newPerDay * 30) + ' أمر/شهر، عشر وكالات = ' + f(newPerDay * 30 * 10));
    console.log('نفس التصميم باستطلاع 60 ثانية: ' + f(new60) + ' أمر/يوم = ' + f(new60 * 30) + ' أمر/شهر، عشر وكالات = ' + f(new60 * 30 * 10));
    console.log('نفس التصميم باستطلاع 120 ثانية: ' + f(new120) + ' أمر/يوم = ' + f(new120 * 30) + ' أمر/شهر، عشر وكالات = ' + f(new120 * 30 * 10));
    console.log('التصميم القديم: ' + f(oldPerDay) + ' أمر/يوم للوكالة = ' + f(oldPerDay * 30) + ' أمر/شهر');
    console.log('عشر وكالات بالجديد: ' + f(newPerDay * 30 * 10) + ' أمر/شهر مقابل حد مجاني 500,000');
    const fits = newPerDay * 30 * 10 <= 500000;
    console.log(fits ? 'النتيجة: عشر وكالات بتسع في الحد المجاني.' : 'النتيجة: عشر وكالات ما بتسعش في الحد المجاني.');
    console.log('الهوامش: استطلاع رخيص=' + cheap + '، bootstrap=' + boot + '، دفعة رفع=' + push + '، سحب أحداث=' + pull + '، لقطة=' + snap + '، طويل قديم=' + longPoll);
})().catch(e => { console.error('HARNESS FAIL', e); process.exit(1); });
