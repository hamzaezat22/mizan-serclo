'use strict';
/*
 * التقارير المركّبة: الاختبار بيشغّل التقرير الحقيقي على بيانات مصنوعة،
 * وبيتأكد من الأرقام نفسها — مش من شكل الرد.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/web-reports.test.js
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');
const reports = require('../lib/reports');

const KEY = 'AGENCY-REPORTS-KEY';
const pbkdf2 = (p, it = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(p, salt, it, 32, 'sha256');
    return `PBKDF2-SHA256$${it}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d ? ' → ' + d : '')); } };
const eq = (w, a, b) => ok(w, a === b, `متوقع ${b}، طلع ${a}`);

// ===== بيانات مصنوعة للتقرير =====
const data = {
    sales: [
        { Id: 1, InvoiceNo: '1', Date: '2026-12-18', Value: 1000, IsReturn: false, RemainingAmount: 600, Customer: 'أ' },
        { Id: 2, InvoiceNo: '2', Date: '2026-12-18', Value: 500, IsReturn: false, RemainingAmount: 0, Customer: 'ب' },
        { Id: 3, InvoiceNo: '3', Date: '2026-12-18', Value: 200, IsReturn: true, RemainingAmount: 0, Customer: 'أ' },
        { Id: 4, InvoiceNo: '4', Date: '2026-09-01', Value: 300, IsReturn: false, RemainingAmount: 300, Customer: 'ج' }, // قديمة > 90 يوم
    ],
    collections: [{ Date: '2026-12-18', Amount: 400 }],
    expenses: [{ Date: '2026-12-18', Amount: 150 }],
    purchases: [],
    crates: [],
    customers: [], suppliers: [],
    accounts: [
        { Id: 1, AccountCode: '1110', AccountName: 'الخزينة' },
        { Id: 2, AccountCode: '4100', AccountName: 'المبيعات' },
        { Id: 3, AccountCode: '5100', AccountName: 'مصروفات' },
    ],
    entries: [
        { Id: 10, EntryDate: '2026-12-18' },
        { Id: 11, EntryDate: '2026-12-18' },
        { Id: 12, EntryDate: '2026-12-01' },
    ],
    lines: [
        { EntryId: 10, AccountId: 1, DebitAmount: 1000, CreditAmount: 0 },
        { EntryId: 10, AccountId: 2, DebitAmount: 0, CreditAmount: 1000 },
        { EntryId: 11, AccountId: 3, DebitAmount: 150, CreditAmount: 0 },
        { EntryId: 11, AccountId: 1, DebitAmount: 0, CreditAmount: 150 },
        { EntryId: 12, AccountId: 3, DebitAmount: 50, CreditAmount: 0 }, // خارج الفترة المطلوبة
        { EntryId: 12, AccountId: 1, DebitAmount: 0, CreditAmount: 50 },
    ],
};

(async () => {
    // ===== اختبار الدوال مباشرة =====
    const day = reports.get('day').run(data, { from: '2026-12-18', to: '2026-12-18' });
    eq('ملخص اليوم: مبيعات 1500 (فاتورتين مش مرتجع)', day.rows.find(r => r.label.startsWith('مبيعات')).value, 1500);
    eq('ملخص اليوم: مرتجعات -200', day.rows.find(r => r.label.startsWith('مرتجعات')).value, -200);
    eq('ملخص اليوم: تحصيل سندات 400', day.rows.find(r => r.label === 'تحصيلات سندات القبض').value, 400);
    eq('ملخص اليوم: مدفوع على الفواتير 0 (مفيش مدفوع في البيانات)', day.rows.find(r => r.label === 'مدفوع نقداً على الفواتير').value, 0);
    eq('ملخص اليوم: مصروفات -150', day.rows.find(r => r.label === 'مصروفات نقدية').value, -150);
    eq('ملخص اليوم: صافي نقدي 250 = 0 مدفوع فواتير + 400 سندات - 150 مصروف', day.rows.find(r => r.label === 'صافي الحركة النقدية').value, 250);

    // من 10 ديسمبر: القيد اللي يوم 1 ديسمبر يبقى خارج الفترة (نفس اختبار الفلترة)
    const tb = reports.get('tb').run(data, { from: '2026-12-10', to: '2026-12-31' });
    eq('ميزان المراجعة: مدين = دائن', tb.totals.debit, tb.totals.credit);
    eq('ميزان المراجعة: إجمالي المدين 1150', tb.totals.debit, 1150);
    eq('ميزان المراجعة: بيستثني القيد الخارج عن الفترة', tb.rows.find(r => r.AccountCode === '5100').Debit, 150);

    const pl = reports.get('pl').run(data, { from: '2026-12-10', to: '2026-12-31' });
    eq('الأرباح: إيرادات 1000', pl.rows.find(r => r.label === 'الإيرادات').value, 1000);
    eq('الأرباح: مصروفات -150', pl.rows.find(r => r.label === 'تكلفة المبيعات والمصروفات').value, -150);
    eq('الأرباح: صافي 850', pl.rows.find(r => r.label === 'صافي الربح').value, 850);

    const ag = reports.get('aging').run(data, {});
    eq('الأعمار: إجمالي المتبقي 900', ag.rows.find(r => r.label === 'الإجمالي').value, 900);
    ok('الأعمار: فيه فئة أكثر من 90 يوم', ag.rows.some(r => r.label === 'أكثر من 90 يوم' && r.value === 300));

    // ===== التقارير الأربعة الباقية =====
    const st = reports.get('statement').run(data, { from: '2026-12-01', to: '2026-12-31', party: 'أ' });
    eq('كشف الحساب: حركتين للعميل أ', st.count, 2);
    eq('كشف الحساب: مدين 1000', st.totals.debit, 1000);
    eq('كشف الحساب: الرصيد 800 = فاتورة 1000 - مرتجع 200', st.totals.balance, 800);
    ok('كشف الحساب: بيرتب بالتاريخ', st.rows[0].Date <= st.rows[st.rows.length - 1].Date);

    const stc = reports.get('statement').run({ ...data, collections: [{ Date: '2026-12-18', Amount: 300, Customer: 'أ' }] }, { from: '2026-12-01', to: '2026-12-31', party: 'أ' });
    eq('كشف الحساب: التحصيل 300 بيقلل الرصيد لـ500', stc.totals.balance, 500);

    const ifr = reports.get('ifrs').run(data, { from: '', to: '2026-12-31' });
    eq('IFRS: صافي الربح 800', ifr.rows.find(r => r.label === 'صافي الربح').value, 800);
    eq('IFRS: الفرق صفر (الميزان متوازن)', ifr.rows.find(r => r.label.startsWith('الفرق')).value, 0);

    const dr = reports.get('drawer').run(data, { from: '2026-12-18', to: '2026-12-18' });
    eq('الدرج: مصروفات -150', dr.rows.find(r => r.label === 'مصروفات نقدية').value, -150);

    const ld = reports.get('loads').run({ ...data, loads: [
        { Date: '2026-12-18', Vehicle: 'ع1', Supplier: 'مورد', Item: 'طماطم', QtyIn: 100, WeightIn: 1000, Freight: 500, Commission: 10, IsSettled: false },
        { Date: '2026-12-18', Vehicle: 'ع2', Supplier: 'مورد', Item: 'خيار', QtyIn: 40, WeightIn: 400, Freight: 200, Commission: 5, IsSettled: true },
    ] }, { from: '2026-12-18', to: '2026-12-18' });
    eq('الحمولات: حمولتين', ld.count, 2);
    eq('الحمولات: إجمالي النولون 700', ld.totals.freight, 700);
    ok('الحمولات: بتبين المفتوحة والمسددة', ld.rows.some(r => r.Settled === 'مفتوحة') && ld.rows.some(r => r.Settled === 'مسددة'));

    // ===== اختبار الـendpoint =====
    __store.set(`keyidx:${KEY}`, 'owner-reports');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
    __store.set(`agency:${KEY}`, {
        agency_name: 'وكالة التقارير',
        users: [{ Id: 1, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }],
        recent_sales: data.sales, collections: data.collections, expenses: data.expenses,
    });

    const coaText = JSON.stringify(data.accounts);
    const half = Math.ceil(coaText.length / 2);
    __store.set(`ref:${KEY}:sec:ChartOfAccounts`, { version: 'v1', parts: 2 });
    __store.set(`ref:${KEY}:ChartOfAccounts:0`, 'J' + coaText.slice(0, half));
    __store.set(`ref:${KEY}:ChartOfAccounts:1`, 'J' + coaText.slice(half));
    __store.set(`ref:${KEY}:sec:JournalEntries`, { version: 'v1', parts: 1 });
    __store.set(`ref:${KEY}:JournalEntries:0`, 'J' + JSON.stringify(data.entries));
    __store.set(`ref:${KEY}:sec:JournalEntryLines`, { version: 'v1', parts: 1 });
    __store.set(`ref:${KEY}:JournalEntryLines:0`, 'J' + JSON.stringify(data.lines));

    let server, base;
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    const req = (method, path, body, headers = {}) => new Promise(resolve => {
        const payload = body ? JSON.stringify(body) : '';
        const rq = http.request(base + path, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, headers) }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, body: s, json: j }); });
        });
        rq.on('error', () => resolve({ status: 0, body: '' }));
        if (payload) rq.write(payload);
        rq.end();
    });

    const login = await req('POST', '/api/web/user-login', { agency_key: KEY, username: 'admin', password: 'sirr-123' });
    const token = (login.json && login.json.token) || '';
    const hdr = { 'X-Session-Token': token };

    const dayApi = await req('GET', `/api/web/report?key=${encodeURIComponent(KEY)}&name=day&from=2026-12-18&to=2026-12-18`, null, hdr);
    ok('endpoint ملخص اليوم 200', dayApi.status === 200, String(dayApi.status));
    eq('endpoint: صافي نقدي 250', (dayApi.json.rows || []).find(r => r.label === 'صافي الحركة النقدية').value, 250);

    const tbApi = await req('GET', `/api/web/report?key=${encodeURIComponent(KEY)}&name=tb&from=2026-12-10&to=2026-12-31`, null, hdr);
    ok('endpoint ميزان المراجعة شغال', tbApi.status === 200 && tbApi.json.totals.debit === tbApi.json.totals.credit, tbApi.body.slice(0, 120));

    ok('تقرير غير معروف 404', (await req('GET', `/api/web/report?key=${encodeURIComponent(KEY)}&name=nope`, null, hdr)).status === 404);
    ok('تقرير من غير جلسة 401', (await req('GET', `/api/web/report?key=${encodeURIComponent(KEY)}&name=day`)).status === 401);

    console.log(`\n${pass} passed, ${fail} failed`);
    server.close();
    process.exit(fail === 0 ? 0 : 1);
})();
