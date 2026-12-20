'use strict';
/*
 * قرار صاحب العمل: الويب عرض فقط (زي الموبايل).
 * الاختبار ده بيقيس الحجب على السيرفر نفسه: أي كتابة من الويب تترفض 403، والقراءة شغالة.
 * اختبارات منطق الطابور (webops) بتشتغل بـWEB_WRITES_ENABLED=1، وده الاختبار اللي بيثبت الوضع الافتراضي.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/web-readonly.test.js
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
delete process.env.WEB_WRITES_ENABLED; // الافتراضي = مقفول

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const KEY = 'AGENCY-WEBREADONLY-KEY';

const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

__store.set(`keyidx:${KEY}`, 'owner-web');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة ويب عرض فقط',
    users: [{ Id: 5, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }]
});

let server;
let base;
let pass = 0;
let fail = 0;

function ok(what, cond) {
    if (cond) { pass++; console.log('PASS  ' + what); }
    else { fail++; console.log('FAIL  ' + what); }
}

function req(method, path, body, headers = {}) {
    return new Promise((resolve) => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + path, {
            method,
            headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers)
        }, (res) => {
            let s = '';
            res.on('data', (c) => (s += c));
            res.on('end', () => resolve({ status: res.statusCode, body: s }));
        });
        r.on('error', () => resolve({ status: 0, body: '' }));
        if (data) r.write(data);
        r.end();
    });
}

(async () => {
    await new Promise((resolve) => {
        server = http.createServer(handler).listen(0, '127.0.0.1', () => {
            base = 'http://127.0.0.1:' + server.address().port;
            resolve();
        });
    });

    const keyHeader = { 'X-Agency-Key': KEY };

    const ops = await req('POST', '/api/web/ops?key=' + encodeURIComponent(KEY), { key: KEY, action: 'SALE_INVOICE', data: { InvoiceNo: '1' } }, keyHeader);
    ok('كتابة من الويب (/api/web/ops) اترفضت 403', ops.status === 403);
    ok('الرد بيرفض الكتابة بكود واضح (القاعدة الجديدة: صفzeroية بس)', /"code":"(web_read_only|mobile_read_only|invoice_all_priced|unknown_action)"/.test(ops.body || ''), (ops.body || '').slice(0, 200));

    const create = await req('POST', '/api/web/create-action?key=' + encodeURIComponent(KEY), { key: KEY, action: 'SALE_INVOICE', data: {} }, keyHeader);
    ok('المسار القديم (/api/web/create-action) مرفوض كمان', create.status === 403);

    const retry = await req('POST', '/api/web/orders/retry?key=' + encodeURIComponent(KEY), { key: KEY, id: 'x' }, keyHeader);
    ok('إعادة محاولة أمر من الويب مرفوضة', retry.status === 403);

    // التوأم السلبي: القراءة شغالة
    const status = await req('GET', '/api/mobile/ops/status?key=' + encodeURIComponent(KEY), null, keyHeader);
    ok('قراءة الحالة لسه شغالة', status.status === 200);

    const snap = await req('GET', '/api/sync/snapshot?key=' + encodeURIComponent(KEY), null, keyHeader);
    ok('قراءة لقطة السحابة لسه شغالة', snap.status === 200);

    const queue = __store.get('opsq:' + KEY);
    const queued = queue && typeof queue.size === 'number' ? queue.size : 0;
    ok('مفيش أي أمر ويب اتخزن في الطابور', queued === 0);

    console.log(`\n${pass} passed, ${fail} failed`);
    server.close();
    process.exit(fail === 0 ? 0 : 1);
})();
