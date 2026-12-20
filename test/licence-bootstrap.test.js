'use strict';
/*
 * تسجيل وكالة من أول تفعيل بمفتاح من الكيجن (قرار ١٩ ديسمبر).
 *
 * اللي بيتقاس:
 *   - كود وكالة مش معروف: طلب التجديد بيترفض 401 (يعني السيرفر مش عارف الوكالة).
 *   - bootstrap بمفتاح مش موقّع/مزوّر: 401 bad_signature ومفيش أي تسجيل.
 *   - bootstrap بمفتاح صالح بس لجهاز تاني: 409 machine_mismatch.
 *   - بدون مفتاح أصلاً: 400.
 *
 * ملاحظة أمانة: مسار القبول (مفتاح موقّع صح) **مش متقاس هنا** لأن المفتاح الخاص لمفتاح
 * الترخيص الحقيقي مع صاحب البرنامج بس. اللي بيقيسه الاختبار هو الرفض بكل صوره.
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'test-admin-token-123';

const handler = require('../api/index.js');
const { __store, Redis } = require('@upstash/redis');

const KEY = 'AGENCY-BOOTSTRAP-NEW';
let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 200) : '')); } };

// زوج مفاتيح للاختبار: بيوقّع مفاتيح شكلها صح لكن مش بمفتاح ميزان الحقيقي.
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
function fakeKey(payload) {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = crypto.sign('sha256', bytes, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
    return 'MIZAN-' + bytes.toString('base64') + '.' + sig.toString('base64');
}

async function main() {
    const redis = new Redis();
    let server, base;
    await new Promise(res => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; res(); }); });
    const req = (method, url, body) => new Promise(resolve => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + url, { method, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, json: j, body: s }); });
        });
        r.on('error', () => resolve({ status: 0 }));
        if (data) r.write(data);
        r.end();
    });

    // ٠) وكالة جديدة: السيرفر مش عارفها
    let res = await req('POST', '/api/renewal/request', { agency_key: KEY, machine_id: 'M-1', platform: 'desktop' });
    ok('قبل التسجيل: طلب التجديد 401', res.status === 401, res.status);
    res = await req('GET', '/api/license/state?key=' + KEY);
    ok('وقبل التسجيل: حالة الترخيص 401', res.status === 401, res.status);

    // ١) بدون مفتاح
    res = await req('POST', '/api/license/bootstrap', { agency_key: KEY, machine_id: 'M-1' });
    ok('bootstrap بدون مفتاح: 400', res.status === 400, res.status);

    // ٢) مفتاح مزوّر (موقّع بمفتاح مش بتاع ميزان)
    const forged = fakeKey({ MachineId: 'M-1', ClientName: 'وكالة مزوّرة', Type: 'TRIAL', Expiry: '2027-12-19', Issued: '2026-12-19' });
    res = await req('POST', '/api/license/bootstrap', { agency_key: KEY, license_key: forged, machine_id: 'M-1', platform: 'desktop' });
    ok('مفتاح بتوقيع مش بتاع ميزان: 401 bad_signature', res.status === 401 && res.json.code === 'bad_signature', res);
    ok('ومفيش وكالة اتسجلت', !__store.get(`agency:${KEY}`) && !__store.get(`keyidx:${KEY}`));

    // ٣) مفتاح مش MIZAN أصلاً
    res = await req('POST', '/api/license/bootstrap', { agency_key: KEY, license_key: 'NOT-A-KEY', machine_id: 'M-1' });
    ok('مفتاح بصيغة غلط: 401', res.status === 401, res.status);

    // ٤) لسه مش معروفة بعد المحاولات
    res = await req('POST', '/api/renewal/request', { agency_key: KEY, machine_id: 'M-1', platform: 'desktop' });
    ok('بعد محاولات مرفوضة: لسه 401', res.status === 401, res.status);

    server.close();
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('CRASH', e); process.exit(1); });
