'use strict';
/*
 * حماية رقم البناء عند نشر التحديث.
 *
 * ليه: العميل بيقارن رقم البناء (اسم الإصدار ثابت 1.0/1.0.0). لو اتنشر بناء أقل من أو يساوي المنشور،
 * مفيش جهاز هيلاقي التحديث — حصلت فعلًا (اتنشر بناء 1 والمنشور كان 21). السيرفر بقى يمنع النشر إلا
 * بتجاوز صريح، والفورم بيعبّي الرقم من اسم الملف (finalNN) أو (آخر بناء + 1).
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... ADMIN_TOKEN=... node test/update-build.test.js
 */
const http = require('http');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'test-admin-token-123';

const handler = require('../api/index.js');

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 300) : '')); } };

const SHA = 'c'.repeat(64);
const SIG = 'A'.repeat(80);
let server, base;
function req(method, path, body, headers = {}) {
    return new Promise(resolve => {
        const data = body === undefined ? null : JSON.stringify(body);
        const r = http.request(base + path, {
            method,
            headers: Object.assign({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.ADMIN_TOKEN }, headers, data ? { 'Content-Length': Buffer.byteLength(data) } : {})
        }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, body: s, json: j }); });
        });
        r.on('error', () => resolve({ status: 0, body: '' }));
        if (data) r.write(data);
        r.end();
    });
}
const publish = (version, build, extra) => req('POST', '/api/admin/update', Object.assign({
    action: 'publish', platform: 'desktop', version, version_code: build,
    download_url: 'https://example.test/Mizan_Setup_' + build + '.exe', sha256: SHA, signature: SIG,
    changelog: 'x', file_name: 'Mizan_Setup_final' + build + '.exe'
}, extra || {}));

(async () => {
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    const p1 = await publish('1.0.0', 22);
    ok('نشر أول إصدار ببناء 22 نجح', p1.status === 200 && p1.json && p1.json.success === true, p1.json);

    // ---------- نفس البناء ----------
    const p2 = await publish('1.1.0', 22);
    ok('نشر ببناء مساوي للمنشور: 409', p2.status === 409, p2.json);
    ok('الرد بيطلب تأكيد صريح', p2.json && p2.json.need_build_confirm === true && p2.json.previous_build === 22, p2.json);
    ok('الرسالة بتقول المنشور حالياً بناء 22', /المنشور حالياً بناء 22/.test(String(p2.json && p2.json.message)), p2.json && p2.json.message);

    // ---------- بناء أقل ----------
    const p3 = await publish('1.1.0', 21);
    ok('نشر ببناء أقل: 409', p3.status === 409 && p3.json && p3.json.need_build_confirm === true, p3.json);

    // ---------- بناء أعلى ----------
    const p4 = await publish('1.1.0', 23);
    ok('نشر ببناء أعلى (23) نجح', p4.status === 200 && p4.json.release.version_code === 23, p4.json && p4.json.release);

    // ---------- المنشور بقى 23 ----------
    const p5 = await publish('1.1.1', 23);
    ok('المقارنة بآخر منشور (23) مش الأول', p5.status === 409 && p5.json.previous_build === 23, p5.json);

    // ---------- تجاوز صريح ----------
    const p6 = await publish('1.1.2', 5, { allow_lower_build: true });
    ok('التجاوز الصريح بيسمح بالنشر', p6.status === 200 && p6.json.release.version_code === 5, p6.json && p6.json.release);

    // ---------- نفس الإصدار النصي لكن بناء أعلى: مسموح ----------
    const p7 = await publish('1.1.2', 6);
    ok('نفس اسم الإصدار ببناء أعلى: مسموح', p7.status === 200, p7.json);

    // ---------- نشر إصدار أقدم بتأكيده: البناء الأقدم معاه مقبول ----------
    const p8 = await publish('1.0.9', 3, { allow_downgrade: true });
    ok('إصدار أقدم بتأكيد صريح: البناء الأقدم بيعدّي معاه', p8.status === 200 && p8.json.release.version_code === 3, p8.json && p8.json.release);
    const p9 = await publish('1.2.0', 2);
    ok('ولكن إصدار أحدث ببناء أقل: لسه مرفوض', p9.status === 409 && p9.json.need_build_confirm === true && p9.json.previous_build === 3, p9.json);

    // ---------- الفورم ----------
    const page = await new Promise(resolve => {
        http.get(base + '/admin', res => { let s = ''; res.on('data', c => (s += c)); res.on('end', () => resolve(s)); }).on('error', () => resolve(''));
    });
    ok('الفورم بيقرا رقم البناء من اسم الملف (finalNN)', /final\[\s_\\-\]\?\(\\d\+\)/i.test(page) || page.indexOf('fileBuildNo') > 0, 'regex');
    ok('الفورم بينبّه لو رقم الملف مختلف عن الخانة', page.indexOf('اسم الملف بيقول بناء') > 0);
    ok('الفورم بيطلب تأكيد لو البناء مش أعلى', page.indexOf('need_build_confirm') > 0 && page.indexOf('allow_lower_build') > 0);
    ok('الافتراضي = آخر بناء منشور + 1', page.indexOf('version_code ? Number(cur.version_code) + 1 : 1') > 0);

    // ---------- تصحيح رقم البناء من اسم الملف على السيرفر (١٩ ديسمبر) ----------
    // اللي حصل فعلًا: ملف Mizan_Setup_final25-… اتنشر برقم 23 (آخر منشور + 1)، والتطبيق اللي على
    // بناء 25 قال «مفيش تحديث». السيرفر بقى يقرا الرقم من الاسم ويصححه قبل النشر.
    const p10 = await publish('1.3.0', 7, { file_name: 'Mizan_Setup_final25-1c6459fb.exe' });
    ok('اسم الملف بيصحح رقم البناء على السيرفر', p10.status === 200 && p10.json.release.version_code === 25, p10.json && p10.json.release);
    ok('البناء المأخوذ من الملف متعلَّم في الإصدار', p10.json.release.build_source === 'file_name', p10.json && p10.json.release);
    const p11 = await publish('1.3.1', 30, { file_name: 'Mizan_Setup_final26-x.exe', allow_file_build_ignore: true });
    ok('التجاوز الصريح بيسيب رقم الخانة زي ما هو', p11.status === 200 && p11.json.release.version_code === 30, p11.json && p11.json.release);
    const p12 = await publish('1.3.2', 24, { file_name: 'Mizan_Setup_final31-y.exe' });
    ok('اسم ملف برقم أعلى من الخانة: السيرفر بياخد رقم الملف', p12.status === 200 && p12.json.release.version_code === 31, p12.json && p12.json.release);

    server.close();
    console.log('\n' + pass + ' / ' + (pass + fail) + ' ناجح، ' + fail + ' فاشل');
    process.exit(fail ? 1 : 0);
})();
