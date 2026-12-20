'use strict';
/*
 * شروط الاستخدام على الويب — terms_ar.txt واحد لكل المنصات.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/terms.test.js
 *
 * اللي بيتقاس:
 *  ١. وكالة جديدة: /app و/screens و/reports بيعرضوا صفحة الشروط بالنص الكامل، مش البرنامج.
 *  ٢. زرار واحد «أوافق» بيسجل القبول على السيرفر، وبعده البرنامج بيفتح.
 *  ٣. القبول بيغطي كل مستخدمي نفس الوكالة (مستخدم تاني بيدخل على طول).
 *  ٤. رفع رقم النسخة في الملف بيرجّع السؤال من جديد.
 *  ٥. ملف الشروط ناقص = مفيش بوابة (مايتقفلش المحل على صاحبه).
 *  ٦. النص المعروض هو نفسه اللي في الملف بالحرف.
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';

const handler = require('../api/index.js');
const termsLib = require('../lib/terms');
const { __store, Redis } = require('@upstash/redis');

const KEY = 'AGENCY-TERMS-KEY';
const pbkdf2 = (p, i = 100000) => { const s = crypto.randomBytes(16); const h = crypto.pbkdf2Sync(p, s, i, 32, 'sha256'); return `PBKDF2-SHA256$${i}$${s.toString('base64')}$${h.toString('base64')}`; };

__store.set(`keyidx:${KEY}`, 'owner-terms');
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة الشروط',
    users: [
        { Id: 3, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') },
        { Id: 4, Username: 'mona', FullName: 'منى', Role: 'accountant', IsActive: true, PasswordHash: pbkdf2('sirr-456') }
    ]
});

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + String(d).slice(0, 200) : '')); } };

const TERMS_FILE = path.join(__dirname, '..', 'terms_ar.txt');
const RAW = fs.readFileSync(TERMS_FILE, 'utf8').replace(/^\uFEFF/, '');
const BODY = RAW.split(/\r?\n/).filter(l => !l.trim().startsWith('#')).join('\n').trim();
const FIRST_LINE = BODY.split('\n')[0];

let server, base;
function req(method, url, body, headers = {}) {
    return new Promise(resolve => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + url, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers) }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, body: s, json: j, headers: res.headers }); });
        });
        r.on('error', () => resolve({ status: 0, body: '' }));
        if (data) r.write(data);
        r.end();
    });
}

(async () => {
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    const login = await req('POST', '/api/web/user-login', { agency_key: KEY, username: 'admin', password: 'sirr-123' });
    const sess = (login.json && login.json.token) || '';
    ok('دخول المدير نجح', !!sess, (login.body || '').slice(0, 150));

    // ١) البوابة قبل القبول
    let page = await req('GET', '/app?key=' + encodeURIComponent(KEY), null, { 'X-Session-Token': sess, Cookie: 'mz_sess=' + sess });
    ok('/app قبل القبول بيعرض صفحة الشروط', page.status === 200 && page.body.includes('أوافق على الشروط'), page.status);
    ok('وفيها النص الكامل من الملف (أول سطر)', page.body.includes(FIRST_LINE), FIRST_LINE);
    ok('وفيها رقم النسخة', page.body.includes('نسخة 1'), page.body.slice(0, 200));
    ok('وفيها زرار موافقة واحد بس', (page.body.match(/id="ok"/g) || []).length === 1);
    ok('ومش بتعرض البرنامج نفسه', !page.body.includes('tab-dash') && !page.body.includes('nav-item'));

    const screensBefore = await req('GET', '/screens?key=' + encodeURIComponent(KEY), null, { 'X-Session-Token': sess, Cookie: 'mz_sess=' + sess });
    ok('/screens قبل القبول كمان بيقفل بالشروط', screensBefore.body.includes('أوافق على الشروط'));
    const reportsBefore = await req('GET', '/reports?key=' + encodeURIComponent(KEY), null, { 'X-Session-Token': sess, Cookie: 'mz_sess=' + sess });
    ok('/reports قبل القبول كمان بيقفل بالشروط', reportsBefore.body.includes('أوافق على الشروط'));

    // ٢) الموافقة
    const acc = await req('POST', '/api/terms/accept', { agency_key: KEY });
    ok('تسجيل الموافقة نجح وبرقم النسخة', acc.status === 200 && acc.json && acc.json.success === true && acc.json.version === 1, acc.json);
    ok('الموافقة اتخزنت على السيرفر للوكالة', (await __store.get(`terms_accepted:${KEY}`)) === '1');

    page = await req('GET', '/app?key=' + encodeURIComponent(KEY), null, { 'X-Session-Token': sess, Cookie: 'mz_sess=' + sess });
    ok('/app بعد القبول بيفتح البرنامج', page.status === 200 && page.body.includes('nav-item') && !page.body.includes('أوافق على الشروط'));

    // ٣) مستخدم تاني على نفس الوكالة مايتسألش تاني
    const login2 = await req('POST', '/api/web/user-login', { agency_key: KEY, username: 'mona', password: 'sirr-456' });
    const sess2 = (login2.json && login2.json.token) || '';
    const page2 = await req('GET', '/app?key=' + encodeURIComponent(KEY), null, { 'X-Session-Token': sess2, Cookie: 'mz_sess=' + sess2 });
    ok('مستخدم تاني على نفس الوكالة بيدخل على طول', page2.status === 200 && page2.body.includes('nav-item') && !page2.body.includes('أوافق على الشروط'));

    // ٤) رفع رقم النسخة = سؤال جديد
    const bumpFile = path.join(os.tmpdir(), 'mizan-terms-v2-' + process.pid + '.txt');
    fs.writeFileSync(bumpFile, '#version: 2\n' + BODY + '\n', 'utf8');
    const termsV2 = termsLib.create({ redis: new Redis(), filePath: bumpFile });
    ok('نسخة ٢ مقروءة من الملف', termsV2.version() === 2, termsV2.version());
    ok('الوكالة اللي قبلت نسخة ١ بتتسأل تاني على نسخة ٢', termsV2.shouldAsk(await termsV2.acceptedVersion(KEY)) === true);
    await termsV2.record(KEY);
    ok('وبعد قبول نسخة ٢ ما بتتسألش تاني', termsV2.shouldAsk(await termsV2.acceptedVersion(KEY)) === false);

    // ٥) ملف ناقص = مفيش بوابة
    const missing = termsLib.create({ redis: new Redis(), filePath: path.join(os.tmpdir(), 'no-such-terms-' + process.pid + '.txt') });
    ok('ملف الشروط ناقص = مفيش بوابة', missing.configured() === false && missing.shouldAsk(0) === false);

    // ٦) النص المعروض = النص اللي في الملف
    const api = await req('GET', '/api/terms');
    ok('/api/terms بيرجع نفس نص الملف بالحرف', api.status === 200 && api.json && api.json.text === BODY, api.status);
    ok('ورقم النسخة الصح', api.json && api.json.version === 1, api.json && api.json.version);

    try { fs.unlinkSync(bumpFile); } catch (e) { }
    server.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail === 0 ? 0 : 1);
})().catch(err => { console.error('CRASH', err); process.exit(1); });
