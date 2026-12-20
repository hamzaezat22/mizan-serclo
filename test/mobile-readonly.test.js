'use strict';
/*
 * قرار صاحب العمل: الموبايل عرض فقط.
 * الاختبار ده بيقيس الحجب على السيرفر نفسه (api/index.js الحقيقي): أي أمر كتابة من الهاتف يترفض 403،
 * والقراءة تفضل شغالة. الاختبارات الداخلية للـrelay بتشتغل بـ MOBILE_WRITES_ENABLED=1،
 * وده الاختبار اللي بيثبت إن الوضع الافتراضي (الإنتاج) مقفول.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/mobile-readonly.test.js
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
delete process.env.MOBILE_WRITES_ENABLED; // الوضع الافتراضي = مقفول

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const KEY = 'AGENCY-READONLY-KEY';

const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

__store.set(`keyidx:${KEY}`, 'owner-ro');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة عرض فقط',
    users: [{ Id: 3, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }]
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

    // 1) أمر كتابة (فاتورة) من الهاتف → 403
    const sale = await req('POST', '/api/mobile/ops?key=' + encodeURIComponent(KEY), {
        opId: 'ro-op-1',
        opType: 'sale.add',
        payload: { customer: 'عميل', items: [{ item: 'طماطم', qty: 1, price: 10 }] }
    }, keyHeader);
    ok('أمر كتابة من الهاتف اترفض بكود 403', sale.status === 403);
    ok('الرد فيه code=mobile_read_only', sale.body.includes('mobile_read_only'));

    // 2) نوع أمر تاني (سند قبض) → 403 برضه
    const collect = await req('POST', '/api/mobile/ops?key=' + encodeURIComponent(KEY), {
        opId: 'ro-op-2',
        opType: 'collection.add',
        payload: { customer: 'عميل', amount: 50 }
    }, keyHeader);
    ok('سند قبض من الهاتف اترفض كمان', collect.status === 403);

    // 3) التوأم السلبي: القراءة شغالة
    const pull = await req('GET', '/api/mobile/ops/pull?key=' + encodeURIComponent(KEY) + '&limit=5', null, keyHeader);
    ok('السحب (قراءة) لسه شغال', pull.status === 200);

    const status = await req('GET', '/api/mobile/ops/status?key=' + encodeURIComponent(KEY), null, keyHeader);
    ok('حالة الطابور (قراءة) لسه شغالة', status.status === 200);

    // 4) ولما نتأكد إن الطابور مفيهوش أي أمر اتقبل
    const queue = __store.get('opsq:' + KEY);
    const queued = queue && typeof queue.size === 'number' ? queue.size : 0;
    ok('مفيش أي أمر اتخزن في الطابور', queued === 0);

    console.log(`\n${pass} passed, ${fail} failed`);
    server.close();
    process.exit(fail === 0 ? 0 : 1);
})();
