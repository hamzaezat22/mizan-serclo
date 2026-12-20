'use strict';
/*
 * اختبار: فتح حفظ الفواتير من الويب + تعطيل اشتراك الويب (مفتاح واحد).
 * بيشتغل على السيرفر الحقيقي (api/index.js) من غير Vercel ومن غير Redis حقيقي.
 *
 * التشغيل:
 *   NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/web-invoice-open.test.js
 *
 * اللي بيتقاس:
 *  (١) فاتورة كل أصنافها متسعّرة: تتقبل من الويب، وتدخل نفس طابور الكمبيوتر (opsq) بنفس نوع الأمر
 *      اللي الفاتورة الصفرية بتدخله (sale.add)، والقيمة محسوبة من السطور مش من رقم الواجهة.
 *  (٢) الحذف والتحصيل والمصروفات لسه مقفولة بنفس الكود ونفس الرسالة.
 *  (٣) الفاتورة الصفرية لسه بتتقبل زي الأول (مفيش رجوع للخلف).
 *  (٤) الاشتراك السحابي مقفول افتراضيًا: /pay بيحوّل للبرنامج، /app مش بيتقفل، ومفيش تذكير تجديد.
 *  (٥) المفتاح الواحد (إعداد web_subscription في اللوحة) بيرجّع صفحة الدفع والقفل، والبيانات ما بتضيعش.
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'test-admin-token-123';
delete process.env.WEB_WRITES_ENABLED;          // عايزين بوابة القرار الحقيقية مش وضع التطوير
delete process.env.WEB_SUBSCRIPTION_ENABLED;

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');
const webops = require('../lib/webops');
const zero = require('../lib/zero-invoice');
const writeGate = require('../lib/write-gate');
const subscriptions = require('../lib/subscriptions');

const KEY = 'AGENCY-WEBINV-KEY';
const ADMIN = process.env.ADMIN_TOKEN;

const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

let pass = 0, fail = 0;
function ok(name, cond, detail) {
    if (cond) { pass++; console.log('PASS  ' + name); }
    else { fail++; console.log('FAIL  ' + name + (detail !== undefined ? '  <- ' + JSON.stringify(detail).slice(0, 300) : '')); }
}

function seed() {
    __store.clear();
    __store.set(`keyidx:${KEY}`, 'admin');
    __store.set(`terms_accepted:${KEY}`, '1');
    __store.set(`agency:${KEY}`, {
        agency_name: 'وكالة فاتورة الويب',
        users: [{ Id: 9, Username: 'mona', FullName: 'منى الكاشير', Role: 'cashier', IsActive: true, PasswordHash: pbkdf2('sirr-123'), ServerPermissions: 'POS_SaveInvoice' }]
    });
    // اشتراك منتهي من ٢٠٢٦/٦/١: قبل التغيير كان بيقفل /app ويطالب بالدفع.
    __store.set(`sub:${KEY}`, { status: 'active', trial: false, created_at: '2026-01-01T00:00:00.000Z', paid_until: '2026-06-01T00:00:00.000Z' });
}

const opsHash = key => __store.get(`opsq:${key}`);
const opsList = key => __store.get(`opsq:order:${key}`) || [];

let server, base;
function call(method, p, body, headers) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const req = http.request(base + p, {
            method,
            headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}, data ? { 'Content-Length': Buffer.byteLength(data) } : {})
        }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(s); } catch { /* صفحة HTML */ }
                resolve({ status: res.statusCode, json, text: s, headers: res.headers });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

const settingsPayload = webSubscription => ({
    settings: {
        company_name: 'ميزان', currency: 'ج', trial_days: 7, grace_days: 3,
        web_subscription: webSubscription,
        plans: {
            monthly: { enabled: true, label: 'شهري', months: 1, price: 100 },
            semi: { enabled: false, label: 'نصف سنوي', months: 6, price: 500 },
            yearly: { enabled: false, label: 'سنوي', months: 12, price: 900 }
        },
        methods: {
            instapay: { enabled: true, details: 'instapay@example' },
            vodafone: { enabled: true, details: '01000000000' },
            bank: { enabled: false, details: '' },
            card: { enabled: false }
        }
    }
});

async function main() {
    // ---------- وحدة: المفتاح ----------
    ok('الافتراضي: الاشتراك مقفول (مفيش إعداد ومفيش متغير)', subscriptions.isEnabled({}) === false);
    ok('متغير البيئة بيشغّله من غير كود', subscriptions.parseFlag('1') === true && subscriptions.parseFlag('off') === false);
    ok('إعداد اللوحة بيسبق متغير البيئة', subscriptions.isEnabled({ web_subscription: false }) === false);

    seed();
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    const login = await call('POST', '/api/web/user-login', { agency_key: KEY, username: 'mona', password: 'sirr-123' });
    const session = login.json && login.json.token;
    const opsTok = login.json && login.json.ops_token;
    ok('دخول ويب نجح رغم إن الاشتراك منتهي (مفيش قفل)', !!session && !!opsTok, login.json);
    const hdr = { 'X-Ops-Token': opsTok || '' };

    // ---------- (٤) الاشتراك مقفول: مفيش صفحة دفع ولا قفل ----------
    let r = await call('GET', '/pay?key=' + encodeURIComponent(KEY));
    ok('صفحة الدفع بتتحوّل للبرنامج', r.status === 302 || r.status === 301, r.status);
    ok('ومفيش نص دفع في الرد', !/تجديد الاشتراك/.test(r.text), r.text.slice(0, 100));

    r = await call('GET', '/app?key=' + encodeURIComponent(KEY));
    ok('/app بتفتح لوكالة اشتراكها منتهي (مفيش تحويل لصفحة الدفع)', r.status === 200 && !/\/pay\?key/.test(String(r.headers.location || '')), r.status);
    ok('/app مش بتطالب بالدفع', !/انتهى الاشتراك/.test(r.text), r.text.slice(0, 100));

    r = await call('GET', '/api/cron/reminders', undefined, { Authorization: 'Bearer ' + ADMIN });
    ok('تذكير التجديد متوقف: صفر رسايل', r.status === 200 && r.json && r.json.sent === 0, r.json);
    ok('والسبب مكتوب: إيقاف اشتراك الويب', r.json && r.json.skipped === 'web_subscription_off', r.json);

    // ---------- (١) الفاتورة العادية من الويب ----------
    const priced = {
        Customer: 'عميل نقدي',
        PaymentMethod: 'نقدي (كاش)',
        Items: [{ Item: '222', Qty: 10, Weight: 0, Price: 4928.4, Discount: 0 }]
    };
    r = await call('POST', '/api/web/ops?key=' + encodeURIComponent(KEY), {
        agency_key: KEY, action_type: 'SALE_INVOICE', data: priced, token: session, client_id: 'W-PRICED-1'
    }, hdr);
    ok('فاتورة كل أصنافها متسعّرة: اتقبلت (200)', r.status === 200 && r.json && r.json.success === true, { status: r.status, json: r.json });
    ok('والقرار invoice_ok مش رفض', !(r.json && r.json.code), r.json && r.json.code);
    ok('الأمر دخل طابور الكمبيوتر (opsq)', !!(opsHash(KEY) && opsHash(KEY).get('W-PRICED-1')), [...(opsHash(KEY) || new Map()).keys()]);
    ok('ولا سطر في طابور المزامنة القديم', !__store.get(`orders_queue:${KEY}`), __store.get(`orders_queue:${KEY}`));

    const stored = JSON.parse((opsHash(KEY) || new Map()).get('W-PRICED-1') || '{}');
    ok('نوع الأمر sale.add (نفس أمر الفاتورة الصفرية)', stored.opType === 'sale.add', stored.opType);
    ok('متسجل باسم المستخدم الحقيقي (نفس مسار الصفرية)', stored.userId === 9, stored.userId);
    ok('الحمولة فيها السطر بسعره وكميته', stored.payload && stored.payload.items && stored.payload.items.length === 1
        && stored.payload.items[0].item === '222' && stored.payload.items[0].qty === 10 && stored.payload.items[0].price === 4928.4,
        stored.payload && stored.payload.items);
    ok('علم «السعر فاضي» مش مرفوع على سطر متسعّر', stored.payload.items[0].priceMissing === false, stored.payload.items[0]);
    ok('القيمة محسوبة من السطور = 10 × 4,928.40 = 49,284', Math.abs(zero.totalOf(stored.payload) - 49284) < 0.01, zero.totalOf(stored.payload));
    ok('مفيش رقم جاهز من الواجهة بيحكم', stored.payload.total === undefined && stored.payload.Total === undefined, Object.keys(stored.payload));

    // نفس client_id تاني → مفيش أمر مكرر
    r = await call('POST', '/api/web/ops?key=' + encodeURIComponent(KEY), {
        agency_key: KEY, action_type: 'SALE_INVOICE', data: priced, token: session, client_id: 'W-PRICED-1'
    }, hdr);
    ok('إعادة نفس client_id: duplicate مش أمر تاني', r.status === 200 && r.json.duplicates && r.json.duplicates.length === 1 && opsList(KEY).length === 1, r.json);

    // ---------- (٣) الفاتورة الصفرية لسه شغالة ----------
    r = await call('POST', '/api/web/ops?key=' + encodeURIComponent(KEY), {
        agency_key: KEY, action_type: 'SALE_INVOICE',
        data: { Customer: 'عميل نقدي', Items: [{ Item: 'طماطم', Qty: 3, Price: '' }] },
        token: session, client_id: 'W-ZERO-1'
    }, hdr);
    ok('الفاتورة الصفرية لسه بتتقبل', r.status === 200 && r.json.success === true, { status: r.status, json: r.json });
    const storedZero = JSON.parse((opsHash(KEY) || new Map()).get('W-ZERO-1') || '{}');
    ok('وعلم السعر الفاضي اتحفظ عليها', storedZero.payload && storedZero.payload.items[0].priceMissing === true, storedZero.payload && storedZero.payload.items[0]);

    // ---------- (٢) الباقي لسه مقفول ----------
    for (const [action, label] of [['DELETE_INVOICE', 'حذف فاتورة'], ['COLLECTION', 'سند تحصيل'], ['EXPENSE', 'مصروف'], ['PURCHASE', 'مشتريات'], ['SHIFT_OPEN', 'فتح وردية']]) {
        r = await call('POST', '/api/web/ops?key=' + encodeURIComponent(KEY), {
            agency_key: KEY, action_type: action,
            data: { Customer: 'عميل نقدي', Supplier: 'مورد', Amount: 100, InvoiceNo: '1', Item: 'طماطم', Qty: 1, Price: 10, OpeningCash: 500, Category: 'نثريات', Description: 'شاي' },
            token: session, client_id: 'W-' + action
        }, hdr);
        ok(label + ': لسه مرفوض من الويب', r.status === 403 && r.json && r.json.code === 'mobile_read_only', { status: r.status, code: r.json && r.json.code });
        ok(label + ': برسالة «هتبقى متاحة في التحديثات القادمة»', r.json && r.json.message === writeGate.LOCKED_MESSAGE, r.json && r.json.message);
        ok(label + ': ومفيش أمر اتكتب في الطابور', !(opsHash(KEY) && opsHash(KEY).get('W-' + action) !== undefined), [...(opsHash(KEY) || new Map()).keys()]);
    }

    // ---------- خريطة الأعلام اللي الشاشات بتقراها ----------
    r = await call('GET', '/api/web/write-flags');
    ok('الأعلام: sale.add مفتوح', r.json && r.json.flags['sale.add'] === true, r.json && r.json.flags && r.json.flags['sale.add']);
    ok('الأعلام: الحذف/التحصيل/المصروف مقفولين', r.json && r.json.flags['invoice.delete'] === false && r.json.flags['collection.add'] === false && r.json.flags['expense.add'] === false, r.json && r.json.flags);

    // ---------- (٥) المفتاح: تشغيل الاشتراك من اللوحة ----------
    const subBefore = JSON.stringify(__store.get(`sub:${KEY}`));
    r = await call('POST', '/api/admin/settings', settingsPayload(true), { Authorization: 'Bearer ' + ADMIN });
    ok('تشغيل الاشتراك من إعدادات اللوحة', r.status === 200 && r.json.success === true, r.json);

    r = await call('GET', '/api/admin/settings', undefined, { Authorization: 'Bearer ' + ADMIN });
    ok('الإعداد اتحفظ = true', r.json && r.json.settings && r.json.settings.web_subscription === true, r.json && r.json.settings && r.json.settings.web_subscription);

    r = await call('GET', '/pay?key=' + encodeURIComponent(KEY));
    ok('بعد التشغيل: صفحة الدفع رجعت (402)', r.status === 402 && /تجديد الاشتراك/.test(r.text), r.status);

    r = await call('GET', '/app?key=' + encodeURIComponent(KEY));
    ok('وبعد التشغيل: /app بترجّع لصفحة الدفع للاشتراك المنتهي', r.status === 302 && /\/pay\?key=/.test(String(r.headers.location || '')), { status: r.status, loc: r.headers.location });

    ok('بيانات الاشتراك ما اتغيرتش (مفيش فقد)', JSON.stringify(__store.get(`sub:${KEY}`)) === subBefore, __store.get(`sub:${KEY}`));

    r = await call('GET', '/api/cron/reminders', undefined, { Authorization: 'Bearer ' + ADMIN });
    ok('وبعد التشغيل: التذكير بيشتغل تاني (مش skipped)', r.status === 200 && !(r.json && r.json.skipped === 'web_subscription_off'), r.json);

    // ---------- رجّع الإيقاف (الحالة المطلوبة الآن) ----------
    r = await call('POST', '/api/admin/settings', settingsPayload(false), { Authorization: 'Bearer ' + ADMIN });
    ok('الإيقاف تاني من نفس الإعداد', r.status === 200 && r.json.success === true, r.json);
    r = await call('GET', '/pay?key=' + encodeURIComponent(KEY));
    ok('وبعد الإيقاف: مفيش صفحة دفع', r.status === 302, r.status);
    r = await call('GET', '/app?key=' + encodeURIComponent(KEY));
    ok('وبعد الإيقاف: /app بتفتح تاني', r.status === 200, r.status);
    ok('والبيانات لسه في الريديس', !!__store.get(`sub:${KEY}`), __store.get(`sub:${KEY}`));

    // ---------- اللوحة فيها المفتاح ----------
    r = await call('GET', '/admin');
    ok('لوحة المطوّر فيها مفتاح اشتراك الويب/السحابة', r.status === 200 && r.text.includes('web_subscription'), r.status);

    server.close();
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('CRASH', e); process.exit(1); });
