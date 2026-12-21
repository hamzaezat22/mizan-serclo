'use strict';
/*
 * طلب تجديد الترخيص من الشاشة المقفولة.
 *
 * اللي بيتقاس على السيرفر الحقيقي:
 *   - العميل المقفول (ترخيص منتهي) بيبعت طلب من /api/renewal/request وياخد 200 بكل بياناته.
 *   - الطلب بيظهر في /api/admin/renewals (رمز الإدارة بس) بكل الحقول: الوكالة وكودها،
 *     كود الجهاز، المنصة، التاريخ، الملاحظة، تاريخ الانتهاء.
 *   - ما بيتكررش: نفس الجهاز خلال ٢٤ ساعة = 429 برسالة فيها رقم المطور؛ وجهاز تاني = مسموح.
 *   - تصدير/نسخ البيانات لسه مفتوح للعميل المقفول (الطلب ما بيمنعوش).
 *   - صفحة القفل على الويب فيها زرار طلب التجديد ورقم الواتساب (لو النت مقطوع).
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/renewal-request.test.js
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'test-admin-token-123';

const handler = require('../api/index.js');
const licensing = require('../lib/licensing');
const { __store, Redis } = require('@upstash/redis');

const KEY = 'AGENCY-RENEW-KEY';
const OTHER = 'AGENCY-RENEW-OTHER';
const TOKEN = process.env.ADMIN_TOKEN;
const MACHINE = 'AAAA-1111-BBBB-2222';
const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

for (const [k, name] of [[KEY, 'وكالة النور للنقل'], [OTHER, 'وكالة تانية']]) {
    __store.set(`keyidx:${k}`, 'owner-' + k);
    __store.set(`terms_accepted:${k}`, '1');
    __store.set(`agency:${k}`, {
        agency_name: name,
        users: [{ Id: 9, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }]
    });
}

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 240) : '')); } };

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const testKeyXml = '<RSAKeyValue><Modulus>' + Buffer.from(jwk.n, 'base64url').toString('base64')
    + '</Modulus><Exponent>' + Buffer.from(jwk.e, 'base64url').toString('base64') + '</Exponent></RSAKeyValue>';
const testKeyPath = path.join(os.tmpdir(), 'mizan-renew-' + process.pid + '.xml');
fs.writeFileSync(testKeyPath, testKeyXml);

function token(payload) {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = crypto.sign('sha256', bytes, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
    return 'MIZAN-' + bytes.toString('base64') + '.' + sig.toString('base64');
}

const trialKey = (expiry) => token({ MachineId: MACHINE, ClientName: 'وكالة النور للنقل', Type: 'TRIAL', Expiry: expiry, Issued: '2026-11-01' });

async function main() {
    const redis = new Redis();
    const lic = licensing.create({ redis, publicKeyPath: testKeyPath });

    let server, base;
    await new Promise(res => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; res(); }); });
    const req = (method, url, body, extraHeaders) => new Promise(resolve => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + url, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, extraHeaders || {}) }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, json: j, body: s }); });
        });
        r.on('error', () => resolve({ status: 0 }));
        if (data) r.write(data);
        r.end();
    });

    // ---------- ٠) ترخيص منتهي ----------
    await lic.register(KEY, trialKey('2026-12-01'));
    let res = await req('GET', '/api/mobile/orders?key=' + KEY);
    ok('الأساس: الترخيص منتهي والموبايل مقفول', res.status === 403 && res.json && res.json.code === 'license_expired', res.status);

    // ---------- ١) الحماية ----------
    res = await req('POST', '/api/renewal/request', { machine_id: MACHINE, platform: 'web' });
    ok('طلب بلا كود وكالة: 400', res.status === 400, res.status);
    res = await req('POST', '/api/renewal/request', { agency_key: 'NOPE-NOT-REGISTERED', machine_id: MACHINE, platform: 'web' });
    ok('طلب بكود وكالة غير مسجل: 401', res.status === 401, res.status);

    // ---------- ٢) الطلب من الشاشة المقفولة ----------
    res = await req('POST', '/api/renewal/request', { agency_key: KEY, machine_id: MACHINE, platform: 'desktop', note: 'الترخيص خلص ومحتاج تجديد' });
    ok('طلب من الكمبيوتر المقفول: اتقبل', res.status === 200 && res.json && res.json.success === true, res);
    const reqId = res.json && res.json.request && res.json.request.id;
    ok('الطلب له رقم', !!reqId, res.json && res.json.request);
    ok('وفيه اسم الوكالة', res.json.request.agency_name === 'وكالة النور للنقل', res.json.request.agency_name);
    ok('وفيه كود الوكالة', res.json.request.agency_key === KEY);
    ok('وفيه كود الجهاز', res.json.request.machine_id === MACHINE, res.json.request.machine_id);
    ok('وفيه المنصة', res.json.request.platform === 'desktop' && res.json.request.platform_label === 'كمبيوتر', res.json.request.platform);
    ok('وفيه التاريخ', !!Date.parse(res.json.request.at), res.json.request.at);
    ok('وفيه الملاحظة', res.json.request.note === 'الترخيص خلص ومحتاج تجديد', res.json.request.note);
    ok('وفيه تاريخ الانتهاء', res.json.request.expiry === '2026-12-01', res.json.request.expiry);
    ok('والرد فيه رقم الدعم والواتساب', res.json.support && res.json.support.phone === '01553340404' && res.json.support.whatsapp === 'https://wa.me/201553340404', res.json.support);

    // ---------- ٣) دبل كليك: دقيقتين بس، مش ٢٤ ساعة ----------
    res = await req('POST', '/api/renewal/request', { agency_key: KEY, machine_id: MACHINE, platform: 'web' });
    ok('نفس الجهاز في نفس اللحظة: 429 (منع دبل كليك)', res.status === 429 && res.json && res.json.code === 'renewal_duplicate', res);
    ok('والرسالة بتقول استنى دقيقتين وفيها رقم المطور', res.json && res.json.message.includes('دقيقتين') && res.json.message.includes('01553340404'), res.json && res.json.message);

    // بعد الدقيقتين والطلب لسه مفتوح: بيرجعله نفس الطلب — مفيش طلب جديد ومفيش قفل للعميل
    const lastKey = `renewal_last:${KEY}:${MACHINE}`;
    const lastRec = __store.get(lastKey);
    __store.set(lastKey, { id: lastRec.id, at: new Date(Date.now() - 3 * 60 * 1000).toISOString() });
    res = await req('POST', '/api/renewal/request', { agency_key: KEY, machine_id: MACHINE, platform: 'web' });
    ok('طلب لسه مفتوح: نفس الرقم ومفيش طلب جديد', res.status === 200 && res.json.success === true && res.json.reused === true && res.json.request.id === reqId, res);
    ok('والرسالة بتقول الطلب لسه مفتوح', String(res.json.message).includes('لسه مفتوح'), res.json.message);

    // ---------- ٤) جهاز تاني: مسموح ----------
    res = await req('POST', '/api/renewal/request', { agency_key: KEY, machine_id: 'ZZZZ-9999-YYYY-8888', platform: 'mobile', note: 'من الموبايل' });
    ok('جهاز تاني: اتقبل', res.status === 200 && res.json && res.json.success === true, res);
    ok('والمنصة اتسجلت موبايل', res.json.request.platform === 'mobile' && res.json.request.platform_label === 'موبايل');

    // ---------- ٥) الطلب المرفوض ما بيقفلش العميل: طلب جديد فوراً ----------
    res = await req('POST', '/api/admin/renewals/decide', { id: reqId, action: 'reject', reason: 'محتاج بيانات' }, { Authorization: 'Bearer ' + TOKEN });
    ok('رفض الطلب الأول', res.status === 200 && res.json.request.status === 'rejected', res);
    res = await req('POST', '/api/renewal/request', { agency_key: KEY, machine_id: MACHINE, platform: 'desktop', note: 'طلب تاني بعد الرفض' });
    ok('بعد الرفض: طلب جديد فوراً برقم جديد', res.status === 200 && res.json.success === true && !res.json.reused && res.json.request.id !== reqId, res);
    const reqC = res.json.request.id;

    // معتمد جديد: بيرجعله نفس الطلب (مش طلب مكرر)
    await req('POST', '/api/admin/renewals/decide', { id: reqC, action: 'approve' }, { Authorization: 'Bearer ' + TOKEN });
    __store.set(lastKey, { id: reqC, at: new Date(Date.now() - 3 * 60 * 1000).toISOString() });
    res = await req('POST', '/api/renewal/request', { agency_key: KEY, machine_id: MACHINE, platform: 'desktop' });
    ok('طلب معتمد جديد: نفس الرقم', res.status === 200 && res.json.reused === true && res.json.request.id === reqC, res);

    // معتمد من زمان: ما يمنعش طلب جديد لما الترخيص يخلص تاني
    __store.set(lastKey, { id: reqC, at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString() });
    res = await req('POST', '/api/renewal/request', { agency_key: KEY, machine_id: MACHINE, platform: 'desktop', note: 'طلب جديد بعد سنة' });
    ok('معتمد قديم: طلب جديد مسموح', res.status === 200 && !res.json.reused && res.json.request.id !== reqC, res);

    // الموافقة بتمدّ الترخيص فعلاً (قرار ١٩ ديسمبر) — نرجّعه منتهي عشان اختبار شاشة القفل تحت.
    const infoAfterApprove = __store.get(`license_info:${KEY}`);
    if (infoAfterApprove) {
        __store.set(`license_info:${KEY}`, Object.assign({}, infoAfterApprove, { expiry: '2026-12-01' }));
    }

    // ---------- ٦) الطلبات في لوحة المطوّر ----------
    res = await req('GET', '/api/admin/renewals');
    ok('لقطة الطلبات محمية: بلا رمز إدارة = 401', res.status === 401, res.status);
    res = await req('GET', '/api/admin/renewals', null, { Authorization: 'Bearer ' + TOKEN });
    ok('لقطة الطلبات بترجع', res.status === 200 && res.json && res.json.success === true, res.status);
    ok('وفيها الطلبات الأربعة', res.json.count === 4, res.json && res.json.count);
    const first = (res.json.items || [])[res.json.items.length - 1];
    ok('وأقدم طلب فيه كل الحقول', first && first.id === reqId && first.agency_name === 'وكالة النور للنقل' && first.machine_id === MACHINE && first.platform === 'desktop', first);
    ok('والتاريخ والملاحظة موجودين', first && !!first.at && first.note === 'الترخيص خلص ومحتاج تجديد', first && [first.at, first.note]);
    ok('والترتيب الأحدث الأول', res.json.items[0].note === 'طلب جديد بعد سنة', res.json.items[0].note);

    // ---------- ٧) السجل العام ----------
    const audit = (__store.get('audit') || []).filter(x => x.action === 'renewal_request');
    ok('كل طلب ليه سطر في السجل العام (والمكرر مش طلب)', audit.length === 4, audit.length);

    // ---------- ٨) الطلب ما بيمنعش تصدير البيانات ----------
    res = await req('GET', '/api/backup/list?key=' + KEY);
    ok('النسخ الاحتياطي لسه مفتوح للعميل المقفول', res.status !== 403 || (res.json && res.json.code !== 'license_expired'), res.status);

    // ---------- ٩) شاشة الويب المقفولة فيها زرار التجديد ----------
    res = await req('GET', '/screens?key=' + KEY + '&screen=invoices');
    ok('صفحة القفل 403', res.status === 403, res.status);
    ok('وفيها زرار «طلب تجديد»', res.body.includes('طلب تجديد'), res.body.slice(0, 80));
    ok('وفيها تاريخ الانتهاء', res.body.includes('2026-12-01'));
    ok('وفيها رقم المطور للواتساب', res.body.includes('201553340404') && res.body.includes('01553340404'));
    ok('وفيها مسار الطلب نفسه', res.body.includes('/api/renewal/request'));
    ok('وفيها رسالة النت المقطوع', res.body.includes('النت مقطوع'));

    // ---------- ١٠) أرقام الدعم ----------
    res = await req('GET', '/api/renewal/info');
    ok('مسار أرقام الدعم بيرجع الرقم والواتساب', res.status === 200 && res.json.phone === '01553340404' && res.json.whatsapp === 'https://wa.me/201553340404', res.json);

    // ---------- ١١) المبلغ وطرق الدفع ----------
    __store.set('config:settings', {
        company_name: 'ميزان',
        renewal_price: 300,
        methods: {
            vodafone: { enabled: true, label: 'فودافون كاش', details: '01000000000' },
            instapay: { enabled: true, label: 'إنستاباي', details: 'mizan@instapay' },
            card: { enabled: false, label: 'كارت' }
        }
    });

    res = await req('GET', '/api/renewal/info?key=' + KEY);
    ok('معلومات الدفع: السعر الافتراضي', res.json && res.json.amount === 300, res.json && res.json.amount);
    ok('وفيها رقم فودافون كاش', res.json.pay.vodafone === '01000000000', res.json.pay);
    ok('وفيها إنستاباي', res.json.pay.instapay === 'mizan@instapay', res.json.pay);
    ok('والكارت لسه مش مفعّل', res.json.pay.card_enabled === false, res.json.pay);

    res = await req('POST', '/api/admin/renewals/price', { agency_key: KEY, amount: 750 }, { Authorization: 'Bearer ' + TOKEN });
    ok('حفظ مبلغ مخصص للوكالة', res.status === 200 && res.json.amount === 750, res.json);
    res = await req('GET', '/api/renewal/info?key=' + KEY);
    ok('والمبلغ المخصص هو اللي بيظهر', res.json.amount === 750, res.json.amount);

    // ---------- ١٢) طلب جديد بالمبلغ + رفع صورة التحويل ----------
    res = await req('POST', '/api/renewal/request', { agency_key: KEY, machine_id: 'PAY-0001', platform: 'web', note: 'حوّلت فودافون كاش' });
    ok('طلب جديد جاي معاه المبلغ', res.status === 200 && res.json.request.amount === 750, res.json && res.json.request && res.json.request.amount);
    const payId = res.json.request.id;

    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    res = await req('POST', '/api/renewal/receipt', { agency_key: KEY, request_id: payId, image: 'data:image/png;base64,' + png });
    ok('صورة التحويل اترفعت', res.status === 200 && res.json && res.json.success === true, res);

    res = await req('POST', '/api/renewal/receipt', { agency_key: KEY, request_id: payId, image: 'data:text/plain;base64,aGVsbG8=' });
    ok('ملف مش صورة: مرفوض', res.status === 400, res);

    res = await req('POST', '/api/renewal/receipt', { agency_key: OTHER, request_id: payId, image: 'data:image/png;base64,' + png });
    ok('صورة على طلب وكالة تانية: مرفوضة', res.status === 404 || res.status === 401, res.status);

    // ---------- ١٣) الصورة والقرار في لوحة المطوّر ----------
    res = await req('GET', '/api/admin/renewals', null, { Authorization: 'Bearer ' + TOKEN });
    const payRow = (res.json.items || []).find(x => x.id === payId);
    ok('الطلب في اللوحة ومعه صورة', payRow && payRow.has_receipt === true, payRow && payRow.has_receipt);
    ok('والصورة بترجع كـdata URL تفتح بالضغط', payRow && String(payRow.receipt).startsWith('data:image/png;base64,'), payRow && String(payRow.receipt).slice(0, 30));
    ok('والمبلغ ظاهر على الطلب', payRow && payRow.amount === 750, payRow && payRow.amount);

    res = await req('POST', '/api/admin/renewals/decide', { id: payId, action: 'approve' }, { Authorization: 'Bearer ' + TOKEN });
    ok('التفعيل اتنفّذ', res.status === 200 && res.json.request.status === 'approved', res.json);
    ok('واتسجل مين قرر', res.json.request.decided_by === 'admin', res.json.request.decided_by);

    res = await req('GET', '/api/admin/renewals', null, { Authorization: 'Bearer ' + TOKEN });
    ok('والحالة اتحدثت في اللوحة', (res.json.items.find(x => x.id === payId) || {}).status === 'approved');

    res = await req('POST', '/api/admin/renewals/decide', { id: payId, action: 'reject', reason: 'صورة غلط' }, { Authorization: 'Bearer ' + TOKEN });
    ok('الرفض اتنفّذ بسبب', res.status === 200 && res.json.request.status === 'rejected' && res.json.request.reason === 'صورة غلط', res.json);

    res = await req('POST', '/api/admin/renewals/decide', { id: payId, action: 'approve' });
    ok('قرار بلا رمز إدارة: 401', res.status === 401, res.status);

    // ---------- ١٤) الكارت: المكان جاهز ومش مفعّل ----------
    res = await req('POST', '/api/renewal/card/intent', { agency_key: KEY });
    ok('الكارت: 501 ومش مفعّل', res.status === 501 && res.json.code === 'card_not_enabled', res.json);
    ok('ورسالته بتحوّل على فودافون كاش/إنستاباي', String(res.json.message).includes('فودافون كاش'), res.json.message);

    // ---------- ١٥) شاشة القفل فيها الدفع ----------
    // قرار ١٩ ديسمبر: الموافقة على التجديد بقت بتمدّ الترخيص فعلاً (بقت سارية)، فبنرجّع
    // تاريخ الانتهاء لورا هنا عشان نختبر شاشة القفل نفسها.
    const infoBefore = __store.get(`license_info:${KEY}`);
    if (infoBefore) {
        __store.set(`license_info:${KEY}`, Object.assign({}, infoBefore, { expiry: '2020-01-01' }));
    }

    res = await req('GET', '/screens?key=' + KEY + '&screen=invoices');
    ok('شاشة القفل فيها بند رفع صورة التحويل', res.body.includes('ارفع صورة التحويل'));
    ok('وفيها مسار رفع الصورة', res.body.includes('/api/renewal/receipt'));
    ok('وفيها مسار معلومات الدفع', res.body.includes('/api/renewal/info'));

    server.close();
    try { fs.unlinkSync(testKeyPath); } catch { }
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('CRASH', e); process.exit(1); });
