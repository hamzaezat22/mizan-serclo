'use strict';
/*
 * اختبار مسار الدخول السحابي على السيرفر الحقيقي (api/index.js) بدون Vercel وبدون Redis حقيقي.
 * التشغيل: من نسخة بلا node_modules حتى لا يحجب @upstash الحقيقي الـstub:
 *   NODE_PATH=test/stubs SESSION_SECRET=... node test/login-flow.test.js
 *
 * اللي بيتقاس هنا:
 *  1) /api/verify بعد الكود الصحيح يرجع رابط البوابة ولا يرجع مفتاح الوكالة كحقل مستقل.
 *  2) الكود الغلط يُرفض.
 *  3) شاشة /login موجودة، و/app بلا كود وكوكي ما بتفتحش بوابة.
 *  4) تسجيل دخول مستخدم الويب يضبط كوكي الجلسة، والكوكي بيفتح /app.
 *  5) /app بلا كوكي ما بيسرّبش بيانات الوكالة (العميل التجريبي مش في الصفحة).
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const KEY = 'AGENCY-LOGIN-KEY';
const OWNER = 'owner-login';
const SALT = 'salt-login-0001';
const SECRET_NAME = 'عميل-سري-لا-يظهر';

const otpHash = (salt, code) => crypto.createHmac('sha256', salt).update(String(code)).digest('hex');
const scryptHash = (password, salt) => new Promise((res, rej) =>
    crypto.scrypt(password, salt, 64, (e, k) => (e ? rej(e) : res(k.toString('hex')))));
const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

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
            headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}, data ? { 'Content-Length': Buffer.byteLength(data) } : {})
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

async function seed() {
    __store.clear();
    __store.set(`keyidx:${KEY}`, OWNER);
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
    __store.set(`agency:${KEY}`, {
        agency_name: 'وكالة الدخول',
        users: [{
            Id: 7, Username: 'ali', FullName: 'علي المحاسب', Role: 'accountant',
            IsActive: true, PasswordHash: pbkdf2('sirr-123'),
            ServerPermissions: 'POS_SaveInvoice'
        }, {
            Id: 8, Username: 'khalid', FullName: 'خالد الموقوف', Role: 'accountant',
            IsActive: false, PasswordHash: pbkdf2('sirr-khalid'),
            ServerPermissions: ''
        }],
        customers: [{ Name: SECRET_NAME, Balance: 999 }],
        suppliers: [], items: [], loads: [], recent_sales: [], collections: []
    });
    __store.set(`user:${OWNER}`, {
        username: OWNER,
        agency_name: 'وكالة الدخول',
        agency_key: KEY,
        salt: SALT,
        password_hash: await scryptHash('sirr-owner', SALT),
        verified: false
    });
    __store.set(`otp:${OWNER}`, { hash: otpHash(SALT, '123456'), expires: Date.now() + 5 * 60 * 1000 });
}

async function serverTests() {
    // 1) الكود الصحيح: رابط بوابة، وبلا حقل مفتاح وكالة مستقل
    let r = await call('POST', '/api/verify', { username: OWNER, code: '123456' });
    check('/api/verify بالكود الصحيح يرجع success', r.status === 200 && r.json && r.json.success === true, r.json);
    check('/api/verify يرجع رابط بوابة /app?key=', !!(r.json && typeof r.json.link === 'string' && r.json.link.includes('/app?key=')), r.json && r.json.link);
    check('/api/verify لا يرجع agency_key كحقل مستقل', !!(r.json && !Object.prototype.hasOwnProperty.call(r.json, 'agency_key')), r.json);

    // 2) الكود الغلط مرفوض
    __store.set(`otp:${OWNER}`, { hash: otpHash(SALT, '999999'), expires: Date.now() + 5 * 60 * 1000 });
    r = await call('POST', '/api/verify', { username: OWNER, code: '123456' });
    check('/api/verify بالكود الغلط مرفوض', r.status === 400, { status: r.status, json: r.json });

    // 2ب) سقف المحاولات: خمس محاولات خاطئة تُقفل الكود، والسادسة تُرفض حتى لو جاءت صحيحة
    __store.set(`otp:${OWNER}`, { hash: otpHash(SALT, '123456'), attempts: 0, expires: Date.now() + 5 * 60 * 1000 });
    let last;
    for (let i = 0; i < 5; i++) last = await call('POST', '/api/verify', { username: OWNER, code: '000000' });
    check('خمس محاولات خاطئة تُرفض ككود غير صحيح', last.status === 400, { status: last.status, json: last.json });
    const otpAfter = __store.get(`otp:${OWNER}`);
    check('عدّاد المحاولات يُحفظ على الكود', !!(otpAfter && Number(otpAfter.attempts) === 5), otpAfter);
    r = await call('POST', '/api/verify', { username: OWNER, code: '123456' });
    check('بعد السقف الكود الصحيح نفسه مرفوض (429)', r.status === 429, { status: r.status, json: r.json });

    // 3) شاشة الدخول موجودة، و/app بلا كود ما بيفتحش بوابة
    r = await call('GET', '/login');
    check('/login شاشة الدخول موجودة', r.status === 200 && r.text.includes('تسجيل الدخول'), { status: r.status });
    // /app بلا كود: السلوك الحالي ص200 بشاشة «بانتظار المزامنة» لا شاشة دخول. لا يسرّب شيئاً (الفحص الأخير)،
    // لكنه ليس ما يفترضه الشرط. يُثبت هنا كما هو، والفرق مُبلَّغ عنه لا مخفي في اختبار أخضر.
    // مقصود: /app بلا كود وبلا جلسة بقى شاشة دخول، مش "بانتظار المزامنة" (البند الذي طُلب إصلاحه).
    r = await call('GET', '/app');
    check('/app بلا كود وبلا جلسة يعرض شاشة الدخول ولا بيانات', r.status === 200 && r.text.includes('دخول بوابة الوكالة') && !r.text.includes(SECRET_NAME), { status: r.status });

    // 4) تسجيل دخول مستخدم الويب يضبط كوكي الجلسة، والكوكي بيفتح /app
    r = await call('POST', '/api/web/user-login', { agency_key: KEY, username: 'ali', password: 'sirr-123' });
    const setCookie = (r.headers && r.headers['set-cookie'] || []).join(';');
    check('/api/web/user-login يضبط كوكي الجلسة', r.status === 200 && r.json && r.json.success === true && /mz_sess|session/i.test(setCookie), { status: r.status, cookie: setCookie.slice(0, 120), json: r.json });
    const cookie = setCookie.split(';')[0];
    r = await call('GET', '/app?key=' + encodeURIComponent(KEY), undefined, { Cookie: cookie });
    check('/app بالكوكي يفتح البوابة', r.status === 200 && r.text.includes('ميزان'), { status: r.status });

    // 4ب) /app بلا كود في الرابط لكن بكوكي الجلسة: تفتح بوابة وكالة الجلسة نفسها
    r = await call('GET', '/app', undefined, { Cookie: cookie });
    check('/app بلا كود يفتح البوابة من الجلسة', r.status === 200 && r.text.includes('handleUserLogin') && !r.text.includes('دخول بوابة الوكالة'), { status: r.status });

    // 4ج) كود وكالة غريبة في الرابط لا يقلب هوية الجلسة
    r = await call('GET', '/app?key=' + encodeURIComponent('OTHER-KEY-9999'), undefined, { Cookie: cookie });
    check('/app بكود غريب لا يقلب هوية الجلسة', r.status === 200 && r.text.includes('handleUserLogin'), { status: r.status });

    // 4د) موظف موقوف على الكمبيوتر (IsActive=false): البوابة بترفضه بكوكي ولا بغيره،
    //     والرفض صريح (403 برسالة «موقوف») مش 200 بكوكي جلسة. ده البند اللي كان مفتوح.
    r = await call('POST', '/api/web/user-login', { agency_key: KEY, username: 'khalid', password: 'sirr-khalid' });
    const offCookie = (r.headers && r.headers['set-cookie'] || []).join(';');
    check('موظف IsActive=false: بوابة الويب ترفضه (403)', r.status === 403, { status: r.status, json: r.json });
    check('موظف IsActive=false: الرفض بيقول إنه موقوف', !!(r.json && String(r.json.message || '').includes('موقوف')), r.json);
    check('موظف IsActive=false: ما فيش كوكي جلسة', !/mz_sess|session/i.test(offCookie), offCookie.slice(0, 120));

    // 4هـ) نفس الموظف لو اللقطة كتبت العلم بالشكل التاني (is_active: 0) يفضل مرفوض
    const agencySnap = __store.get(`agency:${KEY}`);
    __store.set(`agency:${KEY}`, Object.assign({}, agencySnap, {
        users: [
            { Id: 7, Username: 'ali', FullName: 'علي المحاسب', Role: 'accountant', IsActive: true, PasswordHash: pbkdf2('sirr-123'), ServerPermissions: 'POS_SaveInvoice' },
            { Id: 8, Username: 'khalid', FullName: 'خالد الموقوف', Role: 'accountant', is_active: 0, PasswordHash: pbkdf2('sirr-khalid'), ServerPermissions: '' }
        ]
    }));
    r = await call('POST', '/api/web/user-login', { agency_key: KEY, username: 'khalid', password: 'sirr-khalid' });
    check('موظف is_active=0: بوابة الويب ترفضه (403)', r.status === 403, { status: r.status, json: r.json });

    // 4و) ونفس الموظف على مسار دخول الهاتف مرفوض (401)
    r = await call('POST', '/api/mobile/ops/login', { agency_key: KEY, username: 'khalid', password: 'sirr-khalid' });
    check('موظف موقوف: /api/mobile/ops/login مرفوض (401)', r.status === 401, { status: r.status, json: r.json });

    // 4ز) والشاهد: نفس الموظف لو العلم اتشال من اللقطة (نسخة قديمة) بيتقبل، فالرفض سببه العلم مش المسار
    __store.set(`agency:${KEY}`, Object.assign({}, agencySnap, {
        users: [
            { Id: 7, Username: 'ali', FullName: 'علي المحاسب', Role: 'accountant', IsActive: true, PasswordHash: pbkdf2('sirr-123'), ServerPermissions: 'POS_SaveInvoice' },
            { Id: 8, Username: 'khalid', FullName: 'خالد الموقوف', Role: 'accountant', PasswordHash: pbkdf2('sirr-khalid'), ServerPermissions: '' }
        ]
    }));
    r = await call('POST', '/api/web/user-login', { agency_key: KEY, username: 'khalid', password: 'sirr-khalid' });
    check('نفس الموظف بلا علم IsActive: يتقبل (200) — الرفض سببه العلم', r.status === 200 && !!(r.json && r.json.success === true), { status: r.status, json: r.json });
    __store.set(`agency:${KEY}`, agencySnap);

    // 5) بلا كوكي: الصفحة تفتح لكن بلا بيانات وكالة
    const anon = await call('GET', '/app?key=' + encodeURIComponent(KEY));
    check('/app بلا كوكي لا يسرّب بيانات العميل', !anon.text.includes(SECRET_NAME), { status: anon.status });
}

(async () => {
    await seed();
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
