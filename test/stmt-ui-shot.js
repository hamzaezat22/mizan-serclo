'use strict';
/*
 * لقطات حقيقية لصفحة الويب الحقيقية (نفس HTML والـCSS والـJS اللي بيطلعوا من api/index.js)
 * مع بيانات صناعية ورد كمبيوتر مزيّف. مفيش أي اتصال بديسكتوب حقيقي ومفيش نشر.
 * التشغيل: NODE_PATH=test/stubs node test/stmt-ui-shot.js <outDir>
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
process.env.OPS_INFLIGHT_MS = '200';
const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const KEY = 'AGENCY-A-KEY';
const outDir = process.argv[2] || '/tmp/vis';
fs.mkdirSync(outDir, { recursive: true });

const pbkdf2 = (password) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256');
    return `PBKDF2-SHA256$100000$${salt.toString('base64')}$${hash.toString('base64')}`;
};
const USERS = [{ Id: 1, Username: 'boss', FullName: 'المدير العام', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-000'), ServerPermissions: '' }];

__store.clear();
__store.set(`keyidx:${KEY}`, 'owner-a');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة النور', users: USERS, last_sync: new Date().toISOString(),
    metrics: { drawer_cash: 12500, today_sales: 4300, net_profit: 900, open_cars_count: 2, crates_in_market: 40 },
    settings: {}, recentSales: [], expenses: [], collections: []
});

function req(method, p, body, headers) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const r = http.request(base + p, {
            method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}, data ? { 'Content-Length': Buffer.byteLength(data) } : {})
        }, res => {
            let s = '';
            res.setEncoding('utf8');
            res.on('data', c => (s += c));
            res.on('end', () => resolve({ status: res.statusCode, text: s, headers: res.headers }));
        });
        r.on('error', reject);
        if (data) r.write(data);
        r.end();
    });
}

let server, base;
const UNIFIED_ROWS = [
    { Date: '2026-12-01', DocNo: 'S-1042', Description: 'فاتورة مبيعات - فرز أول', Role: 'عميل', Debit: 1250, Credit: 0, RunningBalance: 1250, BalanceStatus: 'عليه (مدين)' },
    { Date: '2026-12-05', DocNo: 'R-318', Description: 'سند تحصيل نقدي', Role: 'عميل', Debit: 0, Credit: 500, RunningBalance: 750, BalanceStatus: 'عليه (مدين)' },
    { Date: '2026-12-11', DocNo: 'S-1099', Description: 'فاتورة مبيعات - برنيكة', Role: 'عميل', Debit: 320.5, Credit: 0, RunningBalance: 1070.5, BalanceStatus: 'عليه (مدين)' }
];
const CUSTOMER_DATA = {
    customer: { Name: 'أحمد عبد الرحمن', Phone: '0100 000 0000' },
    sales: [
        { InvoiceNo: 'S-1042', Date: '2026-12-01', Customer: 'أحمد عبد الرحمن', Item: 'طماطم', Qty: 40, Value: 1250, PaidAmount: 1000, RemainingAmount: 250 },
        { InvoiceNo: 'S-1099', Date: '2026-12-11', Customer: 'أحمد عبد الرحمن', Item: 'بطاطس', Qty: 12, Value: 320.5, PaidAmount: 0, RemainingAmount: 320.5 }
    ],
    collections: [{ ReceiptNo: 'R-318', Date: '2026-12-05', Amount: 500, PaymentMethod: 'نقدي (كاش)' }]
};

const STUB = `
<script>
(function(){
  var USER = ${JSON.stringify({ full_name: 'المدير العام', role: 'admin', p: true, token: 'mock-session', ops_token: 'mock-ops' })};
  try {
    var __store = {}; __store['mizan_staff_${KEY}'] = JSON.stringify(USER);
    Object.defineProperty(window, 'localStorage', { configurable: true, value: {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(__store, k) ? __store[k] : null; },
      setItem: function (k, v) { __store[k] = String(v); },
      removeItem: function (k) { delete __store[k]; },
      clear: function () { __store = {}; },
      key: function (i) { return Object.keys(__store)[i] || null; },
      get length() { return Object.keys(__store).length; }
    }});
  } catch (e) {}
  window.__opsCalls = [];
  // الصفحة بتفتح قنوات حية؛ بنقفلها عشان اللقطة تخلص وما تعلّقش
  try { window.EventSource = function () { this.close = function () {}; this.addEventListener = function () {}; }; } catch (e) {}
  try { window.WebSocket = function () { this.close = function () {}; this.send = function () {}; this.addEventListener = function () {}; }; } catch (e) {}
  var origFetch = window.fetch;
  window.fetch = function (url, opts) {
    var u = String(url);
    if (u.indexOf('/api/web/ops') === -1) return origFetch ? origFetch.apply(this, arguments) : Promise.reject(new Error('offline'));
    var body = {};
    try { body = JSON.parse((opts && opts.body) || '{}'); } catch (e) {}
    window.__opsCalls.push(body.action_type);
    var act = body.action_type, data = null;
    if (act === 'MASTER_PARTY_LIST_CUSTOMER') data = (window.__dupNames ? [{ name: 'أحمد عبد الرحمن' }, { name: 'أحمد عبد الرحمن' }, { name: 'محمد سيد' }] : [{ name: 'أحمد عبد الرحمن' }, { name: 'محمد سيد' }, { name: 'شركة النور' }]);
    else if (act === 'MASTER_PARTY_LIST_SUPPLIER') data = [{ name: 'مورد الدلتا' }, { name: 'شركة النور' }];
    else if (act === 'REPORT_STATEMENT_UNIFIED') {
      if (window.__unavailable) return Promise.resolve({ ok: true, status: 200, headers: { get: function () { return 'application/json'; } }, json: function () { return Promise.resolve({ success: false, code: 'desktop_unavailable', message: 'الكمبيوتر مش متاح دلوقتي. الكشف مش متاح، ومفيش أرقام معروضة.' }); } });
      data = { source: 'desktop', authoritative: true, rows: ${JSON.stringify(UNIFIED_ROWS)} };
    }
    else if (act === 'REPORT_STATEMENT_CUSTOMER') data = ${JSON.stringify(CUSTOMER_DATA)};
    else if (act === 'DAY_SUMMARY') data = { source: 'desktop', authoritative: true, logicalDate: '2026-12-16', sales: 4300, drawerCash: 12500, openShifts: 1, openCars: 2, marketCrates: 45 };
    else if (act === 'LOAD_PROFIT') data = { source: 'desktop', authoritative: true, readOnly: true, count: 2, totals: { grossSales: 9000, agencyProfit: 760, supplierDue: 8200 }, rows: [{ loadKey: 'L-1', date: '2026-12-14', vehicle: 'س1', supplier: 'مورد الدلتا', grossSales: 5000, commission: 500, wastageAgency: 40, agencyProfit: 460, supplierDue: 4500, statusText: 'منتهية' }, { loadKey: 'L-2', date: '2026-12-16', vehicle: 'س2', supplier: 'مورد الدلتا', grossSales: 4000, commission: 350, wastageAgency: 50, agencyProfit: 300, supplierDue: 3700, statusText: 'مفتوحة' }] };
    var payload = { success: true, authoritative: true, source: 'desktop', op_type: act, data: data };
    var body = JSON.stringify(payload);
    return Promise.resolve({
      ok: true, status: 200,
      headers: { get: function () { return 'application/json'; } },
      json: function () { return Promise.resolve(payload); },
      text: function () { return Promise.resolve(body); }
    });
  };
})();
</script>
`;

const MOCK_USER_JS = "{ full_name: 'المدير العام', role: 'admin', p: true, token: 'mock-session', ops_token: 'mock-ops', ops_user_id: 1 }";

function inject(html, scenario) {
    // الخط من جوجل خارجي ومفيش إنترنت هنا؛ بنشيله من نسخة اللقطة بس (مش من الكود).
    html = html.replace(/@import url\('https:\/\/fonts\.googleapis\.com[^']*'\);?/g, '');
    // استبدال مصدر الجلسة فقط (قراءة localStorage غير متاحة على file://). باقي الصفحة كما هي.
    const before = html;
    html = html.split("let currentUser = JSON.parse(localStorage.getItem('mizan_staff_' + AGENCY_KEY) || 'null');").join('let currentUser = ' + MOCK_USER_JS + ';');
    if (before === html) console.log('WARN: mock session line not found');
    const head = STUB + `<script>window.__scenario = ${JSON.stringify(scenario)};</script>`;
    // الصفحة فيها أكتر من </head> (واحد جوه قالب طباعة)؛ بنحقن في آخر واحد بس
    // الصفحة فيها قوالب طباعة نصّية جوه سكربت بتحتوي على </head> و</body> كمان،
    // فالحقن لازم يكون بعد أول <head> وقبل آخر </html> — مش عند آخر وسم بيتكرر جوه النص.
    const hi = html.indexOf('<head>') + '<head>'.length;
    let out = html.slice(0, hi) + head + html.slice(hi);
    const runner = `
<script>
window.addEventListener('load', function () {
  setTimeout(async function () {
    var sc = window.__scenario || {};
    // اللقطة بتخفي بوابة الدخول وتفتح تبويب الأرباح مباشرة (جلسة اللقطة مزيفة)
    try {
      Array.prototype.slice.call(document.querySelectorAll('[id*="login"],[class*="login"]')).forEach(function (e) { e.style.setProperty('display', 'none', 'important'); });
      Array.prototype.slice.call(document.querySelectorAll('.tab-content')).forEach(function (e) { e.style.setProperty('display', 'none', 'important'); });
      var tp = document.getElementById('tab-profit'); if (tp) tp.style.setProperty('display', 'block', 'important');
    } catch (e) {}
    if (sc.dup) window.__dupNames = true;
    if (sc.unavailable) window.__unavailable = true;
    if (sc.name !== undefined) { var n = document.getElementById('stmtName'); if (n) n.value = sc.name; }
    if (sc.kind === 'customer') { var k = document.getElementById('stmtKindCustomer'); if (k) { k.checked = true; } }
    if (sc.period) {
      var rp = document.getElementById('stmtRangePeriod'); if (rp) { rp.checked = true; }
      stmtRangeChanged();
      var f = document.getElementById('stmtFrom'), t = document.getElementById('stmtTo');
      if (f) f.value = sc.period[0];
      if (t) t.value = sc.period[1];
    }
    if (sc.day) { try { await loadDaySummary(); } catch (e) {} return; }
    if (sc.lp) { try { switchTab('tab-loadprofit'); } catch (e) {}
      try { var t = document.getElementById('tab-loadprofit'); if (t) t.style.setProperty('display','block','important'); } catch (e) {} try { await loadLoadProfit(); } catch (e) {} return; }
    try { await stmtLoadParties(); } catch (e) {}
    try { await loadStatement(); } catch (e) {
      var st = document.getElementById('stmtState');
      if (st) { st.style.color = '#b00'; st.textContent = 'ERR: ' + (e && e.message) + ' | calls=' + (window.__opsCalls || []).join(','); }
    }
    setTimeout(function () { document.title = 'READY'; }, 1200);
  }, 150);
});
</script>`;
    const bi = out.lastIndexOf('</html>');
    return out.slice(0, bi) + runner + out.slice(bi);
}

function shot(file, width, height, url) {
    execFileSync('/usr/bin/google-chrome', [
        '--headless=old', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-background-networking', '--disable-sync', '--no-first-run',
        `--window-size=${width},${height}`, '--virtual-time-budget=5000',
        `--screenshot=${file}`, url
    ], { stdio: 'ignore', timeout: 25000, killSignal: 'SIGKILL' });
    return fs.existsSync(file) ? fs.statSync(file).size : 0;
}

// الصفحة بتتقدم عبر http (مش file://) لأن التخزين المحلي للجلسة مش متاح على file://
// خادم ملفات بسيط عبر python (خادم Node الداخلي كان بيخلي كروم يستنى للأبد)
function serveDir(dir) {
    const port = 8100 + Math.floor(Math.random() * 400);
    const proc = spawn('python3', ['-m', 'http.server', String(port), '--directory', dir], { stdio: 'ignore' });
    return new Promise(resolve => setTimeout(() => resolve({ proc, port }), 700));
}

function serveDirOld(dir) {
    return new Promise(resolve => {
        const srv = http.createServer((rq, rs) => {
            const f = path.join(dir, decodeURIComponent(rq.url.split('?')[0]));
            if (!fs.existsSync(f)) { rs.statusCode = 404; return rs.end('nf'); }
            rs.setHeader('Content-Type', 'text/html; charset=utf-8');
            rs.setHeader('Connection', 'close');
            if (rq.method === 'HEAD') return rs.end();
            rs.end(fs.readFileSync(f));
        });
        srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
}

let htmlPath;
(async () => {
    server = http.createServer((rq, rs) => handler(rq, rs));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;

    const login = await req('POST', '/api/web/user-login', { agency_key: KEY, username: 'boss', password: 'sirr-000' });
    const cookie = (login.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    const page = await req('GET', '/app?key=' + encodeURIComponent(KEY), undefined, { Cookie: cookie });
    const hasPanel = page.text.indexOf('stmtPanel') !== -1;
    console.log('login', login.status, 'page', page.status, 'hasPanel', hasPanel, 'len', page.text.length);
    if (!hasPanel) { console.log('PANEL MISSING — stopping'); server.close(); process.exit(1); }

    const scenarios = [
        ['stmt-full', { name: 'أحمد عبد الرحمن' }, 1100, 900],
        ['stmt-full-narrow', { name: 'أحمد عبد الرحمن' }, 390, 1400],
        ['stmt-period', { name: 'أحمد عبد الرحمن', period: ['2026-12-01', '2026-12-15'] }, 1100, 900],
        ['stmt-customer', { name: 'أحمد عبد الرحمن', kind: 'customer' }, 1100, 900],
        ['stmt-unknown', { name: 'اسم مش موجود' }, 1100, 620],
        ['stmt-dup', { name: 'أحمد عبد الرحمن', dup: true }, 1100, 620],
        ['stmt-dup-narrow', { name: 'أحمد عبد الرحمن', dup: true }, 390, 900],
        ['stmt-off', { name: 'أحمد عبد الرحمن', unavailable: true }, 1100, 620],
        ['day-wide', { day: true }, 1100, 900],
        ['day-narrow', { day: true }, 390, 1400],
        ['lp-wide', { lp: true }, 1100, 1100],
        ['lp-narrow', { lp: true }, 390, 1400]
    ];
    const staticSrv = await serveDir(outDir);
    const staticBase = `http://127.0.0.1:${staticSrv.port}`;
    const results = [];
    for (const [name, sc, w, h] of scenarios) {
        htmlPath = path.join(outDir, name + '.html');
        fs.writeFileSync(htmlPath, inject(page.text, sc), 'utf8');
        const file = path.join(outDir, name + '.png');
        const size = shot(file, w, h, staticBase + '/' + name + '.html');
        results.push({ name, file, size });
        console.log('shot', name, size);
    }
    try { staticSrv.proc.kill('SIGKILL'); } catch (e) {}
    server.close();
    fs.writeFileSync(path.join(outDir, 'shots.json'), JSON.stringify(results, null, 2));
    process.exit(0);
})();
