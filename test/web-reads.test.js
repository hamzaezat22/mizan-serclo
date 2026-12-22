'use strict';
/*
 * شاشات الويب للعرض (دفتر الأستاذ، IFRS، سجل المحذوفات) — قراءة من الكمبيوتر بصلاحية المستخدم ∩ الترخيص.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/web-reads.test.js
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const KEY = 'AGENCY-READS-KEY';
const pbkdf2 = (p, i = 100000) => { const s = crypto.randomBytes(16); const h = crypto.pbkdf2Sync(p, s, i, 32, 'sha256'); return `PBKDF2-SHA256$${i}$${s.toString('base64')}$${h.toString('base64')}`; };

__store.set(`keyidx:${KEY}`, 'owner-reads');
__store.set(`terms_accepted:${KEY}`, '1');
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة القراءات',
    users: [{ Id: 9, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }]
});

const CATALOG = require('../license_catalog.json');
const INDEX = new Map(CATALOG.items.map(it => [it.key, it.i]));
function maskFor(keys) {
    const idx = keys.map(k => INDEX.get(k));
    const max = Math.max(...idx);
    const buf = Buffer.alloc(Math.floor(max / 8) + 1);
    for (const i of idx) buf[Math.floor(i / 8)] |= (1 << (i % 8));
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + String(d).slice(0, 200) : '')); } };

let server, base;
function req(method, url, body, headers = {}) {
    return new Promise(resolve => {
        const data = body ? JSON.stringify(body) : '';
        const r = http.request(base + url, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers) }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, body: s, json: j }); });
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
    const ops = (login.json && login.json.ops_token) || '';
    ok('دخول المدير نجح', !!sess && !!ops, (login.body || '').slice(0, 150));

    const action = (type, data) => req('POST', '/api/web/ops', {
        agency_key: KEY, action_type: type, data: data || {}, token: sess, client_id: 'WR-' + type + '-' + Math.random().toString(36).slice(2, 8)
    }, { 'X-Ops-Token': ops });
    const locked = (r) => r.status === 403 && r.json && r.json.code === 'permission_locked';

    // ١) البنود مفتوحة: الأوامر بتتبعت للكمبيوتر (مش مرفوضة بالترخيص)
    for (const [type, data] of [['LEDGER', { from: '2026-12-01', to: '2026-12-19' }], ['IFRS', { from: '2026-12-01', to: '2026-12-19' }], ['DELETED_RECORDS', {}]]) {
        const r = await action(type, data);
        ok('البند مفتوح: ' + type + ' مش مرفوض بالترخيص', !locked(r), { status: r.status, body: (r.body || '').slice(0, 120) });
    }

    // ٢) الترخيص بيقفل البند: الطلب بيترفض برسالة الترقية
    for (const [key, type, data] of [
        ['GeneralLedger', 'LEDGER', { from: '2026-12-01', to: '2026-12-19' }],
        ['IFRS', 'IFRS', { from: '2026-12-01', to: '2026-12-19' }],
        ['DeletedRecords', 'DELETED_RECORDS', {}]
    ]) {
        await __store.set(`license_perm:${KEY}`, maskFor([key]));
        const r = await action(type, data);
        ok('البند ' + key + ' مقفول: ' + type + ' مرفوض 403', locked(r), { status: r.status, body: (r.body || '').slice(0, 160) });
        ok('والرفض بيسمّي البند', (r.body || '').includes(key), (r.body || '').slice(0, 160));
    }

    // ٢ب) باقي الشاشات: البند المقفول بيترفض، والمفتوح بيمر
    for (const [key, type, data] of [
        ['ZeroPriceInvoices', 'ZERO_PRICE', { from: '2026-12-01', to: '2026-12-19' }],
        ['ShiftHistory', 'SHIFT_HISTORY', { from: '2026-12-01', to: '2026-12-19' }],
        ['ShiftVarianceDecide', 'SHIFT_VARIANCES', {}],
        ['Archive', 'ARCHIVE', { kind: 'invoices' }],
        ['Feature_EInvoice', 'ETA_SETTINGS', {}]
    ]) {
        await __store.set(`license_perm:${KEY}`, '');
        const open = await action(type, data);
        ok('مفتوح: ' + type + ' مش مرفوض بالترخيص', !locked(open), { status: open.status, body: (open.body || '').slice(0, 100) });
        await __store.set(`license_perm:${KEY}`, maskFor([key]));
        const shut = await action(type, data);
        ok('مقفول: ' + type + ' مرفوض 403', locked(shut), { status: shut.status, body: (shut.body || '').slice(0, 140) });
    }

    // ٣) الصفحات موجودة في البوابة للعرض
    await __store.set(`license_perm:${KEY}`, '');
    const page = await req('GET', '/app?key=' + encodeURIComponent(KEY), null, { 'X-Session-Token': sess, Cookie: 'mz_sess=' + sess });
    ok('صفحة البوابة بترد 200', page.status === 200, page.status);
    ok('بند «دفتر الأستاذ» ظاهر في القايمة', page.body.includes('دفتر الأستاذ'));
    ok('بند «القوائم المالية IFRS» ظاهر', page.body.includes('القوائم المالية IFRS'));
    ok('بند «سجل المحذوفات» ظاهر', page.body.includes('سجل المحذوفات'));
    ok('تاب دفتر الأستاذ موجود بفلتر الفترة', page.body.includes('id="tab-ledger"') && page.body.includes('id="glFrom"'));
    ok('تاب IFRS موجود', page.body.includes('id="tab-ifrs"'));
    ok('تاب المحذوفات موجود', page.body.includes('id="tab-deleted"'));
    ok('مكتوب إن الأرقام من الكمبيوتر', page.body.includes('الأرقام من نفس شاشة «دفتر الأستاذ» على الكمبيوتر'));
    ok('والاسترجاع مكتوب إنه هيتبقى متاح في التحديثات الجاية', page.body.includes('هتبقى متاحة في التحديثات الجاية'));
    ok('ومفيش «التعديل من الكمبيوتر» في البوابة', !page.body.includes('التعديل من الكمبيوتر'));
    for (const [tab, label] of [['tab-zeroprice', 'الفواتير الصفرية'], ['tab-shifthist', 'أرشيف الورديات'], ['tab-variance', 'فروق الورديات'], ['tab-archive', 'أرشيف العمليات'], ['tab-eta', 'الفاتورة الإلكترونية']]) {
        ok('صفحة «' + label + '» موجودة في البوابة', page.body.includes('id="' + tab + '"'));
        // البند إما في القايمة الجانبية (زي الديسكتوب) أو شاشة فرعية ليها زرار في شاشتها الأم
        ok('وبندها ظاهر في القايمة أو ليها مدخل من شاشتها', page.body.includes('data-tab="' + tab + '"') || page.body.includes("switchTab('" + tab + "')"));
    }

    // ٤) البند المقفول في الترخيص يظهر باهت بـ🔒 مش يختفي
    await __store.set(`license_perm:${KEY}`, maskFor(['GeneralLedger', 'IFRS', 'DeletedRecords']));
    const page2 = await req('GET', '/app?key=' + encodeURIComponent(KEY), null, { 'X-Session-Token': sess, Cookie: 'mz_sess=' + sess });
    ok('دفتر الأستاذ لسه ظاهر وهو مقفول', page2.body.includes('دفتر الأستاذ'));
    ok('وعليه قفل وكلاس التعطيم', /nav-item[^"]*nav-locked[^>]*data-tab="tab-ledger"/.test(page2.body));
    ok('وIFRS كمان', /nav-item[^"]*nav-locked[^>]*data-tab="tab-ifrs"/.test(page2.body));
    ok('والمحذوفات كمان', /nav-item[^"]*nav-locked[^>]*data-tab="tab-deleted"/.test(page2.body));
    ok('ونص الترقية موجود', page2.body.includes('يرجى التواصل مع المطور للترقية'));

    server.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail === 0 ? 0 : 1);
})().catch(err => { console.error('CRASH', err); process.exit(1); });
