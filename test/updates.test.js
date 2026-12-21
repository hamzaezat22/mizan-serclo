'use strict';
/*
 * مسار التحديث على السيرفر: النشر والفحص.
 *
 * اللي بيتقاس على السيرفر الحقيقي (api/index.js + lib/billing.js):
 *   - النشر بيرفض: بلا بصمة، بلا توقيع، رابط مش https، وإصدار أقدم من غير تأكيد.
 *   - النشر الصح بيحفظ رقم الإصدار والبصمة والتوقيع والحجم، والفحص بيرجّعهم للعميل.
 *   - الفحص بيقارن رقم البيلد (مش الاسم الظاهر)، والقنوات منفصلة (ديسك توب / أندرويد).
 *   - طلب ناقص أو غريب ما بيكسرش السيرفر.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/updates.test.js
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'admin-token-test-123';

const handler = require('../api/index.js');

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 260) : '')); } };

const SHA = 'b'.repeat(64);
const SIG = Buffer.from(crypto.randomBytes(300)).toString('base64');

async function main() {
    let server, base;
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });
    const req = (method, url, body, headers) => new Promise(resolve => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + url, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers || {}) }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, json: j, body: s }); });
        });
        r.on('error', () => resolve({ status: 0 }));
        if (data) r.write(data);
        r.end();
    });
    const admin = { Authorization: 'Bearer ' + process.env.ADMIN_TOKEN };
    const publish = (b) => req('POST', '/api/admin/update', Object.assign({
        platform: 'desktop', version: '1.0.0', version_code: 22, download_url: 'https://example.com/mizan.exe',
        sha256: SHA, signature: SIG, size: 12345, file_name: 'MizanSetup.exe', changelog: '- إصلاح'
    }, b), admin);
    const check = (q) => req('GET', '/api/system/check-update?' + q);

    // مفتاح التحديثات: مقفول افتراضياً، والفحص بيقول «مفيش تحديث» مهما كان المنشور.
    const toggle = (on) => req('POST', '/api/admin/update', { action: 'toggle', enabled: on }, admin);
    let sw = await check('version=1.0.0&build=1&platform=desktop');
    ok('المفتاح مقفول افتراضياً: مفيش تحديث', sw.json && sw.json.has_update === false, sw.json && sw.json.has_update);
    let on = await toggle(true);
    ok('تفعيل مفتاح التحديثات', on.status === 200 && on.json && on.json.updates_enabled === true, on.json);

    // عميل Upstash الحقيقي بيفكّ القيمة تلقائيًا، فالنص '1' بيرجع رقم 1. الـstub بيرجّع النص زي ما هو،
    // فالاختبار ده بيكتب القيمة زي ما العميل الحقيقي بيقراها (رقم) ويتأكد إن المفتاح بيتقري صح —
    // ده الباج اللي كان بيخلّي المفتاح يرجع مقفول بعد ما يتفتح على السيرفر.
    const { Redis: RawRedis } = require('@upstash/redis');
    const rawStore = new RawRedis({});
    await rawStore.set('config:update:enabled', 1);
    let st = await req('GET', '/api/admin/update?platform=desktop', null, admin);
    ok('المفتاح بيتقري مفعّل لو المخزن رجّع رقم 1 (سلوك Upstash الحقيقي)', st.json && st.json.updates_enabled === true, st.json && st.json.updates_enabled);
    await rawStore.set('config:update:enabled', '1');
    st = await req('GET', '/api/admin/update?platform=desktop', null, admin);
    ok('وبيتقري مفعّل برضه لو رجّع نص 1', st.json && st.json.updates_enabled === true, st.json && st.json.updates_enabled);
    const offRes = await toggle(false);
    st = await req('GET', '/api/admin/update?platform=desktop', null, admin);
    ok('الإطفاء بيردّ بالقيمة اللي اتخزنت فعلًا والقراءة بعدها مقفولة', offRes.json && offRes.json.updates_enabled === false && st.json && st.json.updates_enabled === false, { off: offRes.json, read: st.json });
    on = await toggle(true);
    ok('والتفعيل تاني بيثبت (قراءة بعد كتابة)', on.json && on.json.updates_enabled === true, on.json);

    // ---------- الحماية ----------
    ok('النشر بلا رمز إدارة مرفوض', (await req('POST', '/api/admin/update', { platform: 'desktop', version: '1.0.0' })).status === 401);

    // ---------- قواعد النشر ----------
    let r = await publish({ sha256: '' });
    ok('نشر بلا بصمة ورابط مش متاح: مرفوض 400', r.status === 400, r);
    r = await publish({ sha256: '', download_url: 'https://127.0.0.1:1/mizan.exe' });
    ok('نشر بلا بصمة ورابط لا يُقرأ: مرفوض 400', r.status === 400, r.status);
    r = await publish({ sha256: 'xyz' });
    ok('بصمة مش 64 hex: مرفوض', r.status === 400, r.status);
    r = await publish({ signature: '' });
    // لو مفتاح التوقيع متسجّل على السيرفر، السيرفر بيوقّع بنفسه والنشر ينجح؛ غير كده لازم يترفض.
    if (process.env.MIZAN_UPDATE_SIGNING_KEY) {
        ok('نشر بلا توقيع من الشاشة ومفتاح السيرفر مفعّل: ينجح ويوقّع', r.status === 200 && !!(r.json && r.json.release && r.json.release.signature), r.json && r.status);
    } else {
        ok('نشر بلا توقيع (ديسك توب): مرفوض', r.status === 400, r.json && r.json.message);
    }
    r = await publish({ download_url: 'http://example.com/mizan.exe' });
    ok('رابط مش https: مرفوض', r.status === 400, r.status);
    r = await publish({ version: 'abc' });
    ok('رقم إصدار غير صالح: مرفوض', r.status === 400, r.status);
    r = await publish({ version_code: 0 });
    ok('نشر ديسك توب بلا رقم بيلد: مرفوض (وإلا العميل ما بيلاقيش تحديث)', r.status === 400 && /البيلد/.test(r.json.message || ''), r.json);

    // ---------- نشر صح ----------
    r = await publish({ version: '1.0.0', version_code: 22, size: 19807818 });
    ok('نشر إصدار ديسك توب صح: 200', r.status === 200 && r.json && r.json.success, r);
    const rel = (r.json && r.json.release) || {};
    ok('السيرفر حفظ رقم الإصدار', rel.version === '1.0.0', rel.version);
    ok('وحفظ البصمة', rel.sha256 === SHA, rel.sha256);
    ok('وحفظ التوقيع', rel.signature === SIG, (rel.signature || '').slice(0, 20));
    ok('وحفظ الحجم واسم الملف', rel.size === 19807818 && rel.file_name === 'MizanSetup.exe', rel);

    // ---------- الفحص ----------
    r = await check('version=1.0.0&build=20&platform=desktop');
    ok('عميل ببيلد أقدم: فيه تحديث', r.status === 200 && r.json.has_update === true, r.json);
    ok('والرد فيه البصمة والتوقيع والحجم والرابط',
        r.json.sha256 === SHA && r.json.signature === SIG && r.json.size === 19807818 && /^https:\/\//.test(r.json.download_url), r.json);
    ok('والبيلد الأحدث ظاهر في الرد', r.json.latest_build === 22, r.json.latest_build);

    r = await check('version=1.0.0&build=22&platform=desktop');
    ok('نفس البيلد: مفيش تحديث', r.json.has_update === false, r.json);
    r = await check('version=1.0.0&build=25&platform=desktop');
    ok('بيلد أحدث من المنشور: مفيش تحديث (ما ينزلش نسخة قديمة)', r.json.has_update === false, r.json);

    // ---------- قناة الموبايل منفصلة ----------
    r = await check('version=1.0&build=10&platform=android');
    ok('أندرويد بلا إصدار منشور: مفيش تحديث من غير ما يقع', r.status === 200 && r.json.has_update === false, r.json);
    ok('والرد بيقول القناة أندرويد', r.json.platform === 'android', r.json.platform);

    // نشر أندرويد بيقرا الرقم من جوه الـAPK نفسه؛ رابط مش متاح = رفض واضح (مش رقم مكتوب بالإيد).
    r = await req('POST', '/api/admin/update', {
        platform: 'android', version: '1.0', version_code: 30, download_url: 'https://example.com/mizan.apk',
        sha256: SHA, size: 58410724, file_name: 'Mizan_Mobile.apk'
    }, admin);
    ok('نشر أندرويد برابط مش متاح: مرفوض برسالة واضحة (الرقم من الملف مش من الشاشة)', r.status === 400 && /APK/.test(r.json.message || ''), r.json);

    r = await check('version=1.0&build=22&platform=android');
    ok('الموبايل لسه من غير إصدار: مفيش تحديث', r.json.has_update === false, r.json);
    r = await check('version=1.0.0&build=22&platform=desktop');
    ok('والكمبيوتر على إصداره (القنوات ما بتختلطش)', r.json.platform === 'desktop' && r.json.latest_build === 22, r.json);

    // ---------- إصدار أقدم ----------
    r = await publish({ version: '0.9.0', version_code: 19 });
    ok('نشر إصدار أقدم: مرفوض 409 محتاج تأكيد', r.status === 409 && r.json && r.json.need_confirm === true, r.json);
    r = await publish({ version: '0.9.0', version_code: 19, allow_downgrade: true });
    ok('وبتأكيد صريح: مقبول', r.status === 200, r.json);

    // ---------- طلبات غريبة ----------
    r = await check('');
    ok('فحص بلا أي باراميتر: بيردّ عادي مش بيقع', r.status === 200 && typeof r.json.has_update === 'boolean', r.status);
    r = await check('version=%%%&build=abc&platform=windows');
    ok('باراميترات غريبة: بيردّ عادي', r.status === 200 && r.json.platform === 'desktop', r.status);

    server.close();
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('CRASH', e); process.exit(1); });
