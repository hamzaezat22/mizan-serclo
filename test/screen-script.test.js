'use strict';
/*
 * سكربت شاشة الويب: فحص تشغيل حقيقي، مش صياغة بس.
 *
 * السبب: مرة سابت تعديل كلمة `async` لوحدها قبل `var posCart = [];` — الصياغة سليمة،
 * لكن وقت التشغيل بترمي ReferenceError وتوقف السكربت، فزرار «إضافة الصنف للسلة» يبقى ميت.
 * الاختبار هنا بينفّذ السكربت الفعلي اللي بيتقدم للمتصفح في بيئة DOM وهمية، وبيتأكد إن:
 *   1) السكربت بيكمل تنفيذ من غير أي خطأ.
 *   2) كل دالة بينادي عليها onclick/onsubmit/oninput/onchange موجودة فعلاً كدالة.
 *   3) كل دالة أساسية في شاشات البيع/التحصيل/كشف الحساب معرّفة بعد التنفيذ.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/screen-script.test.js
 */
const http = require('http');
const vm = require('vm');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const KEY = 'AGENCY-SCRIPT-KEY';
const pbkdf2 = (password) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256');
    return `PBKDF2-SHA256$100000$${salt.toString('base64')}$${hash.toString('base64')}`;
};

__store.set(`keyidx:${KEY}`, 'owner-script');
__store.set(`terms_accepted:${KEY}`, '1');
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة سكربت',
    last_sync: new Date().toISOString(),
    users: [{ Id: 5, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: pbkdf2('sirr-123') }],
    customers: [{ Id: 1, Name: 'تاجر أحمد', Balance: 100 }, { Id: 2, Name: 'تاجر محمود', Balance: 0 }],
    suppliers: [{ Id: 1, Name: 'مورد النور', DefaultCommission: 5 }],
    items: [{ Id: 1, Name: 'طماطم', Supplier: 'مورد النور', DefaultPrice: 10 }],
    loads: [{ Id: 1, Supplier: 'مورد النور', Vehicle: 'ن ر س 123', Date: '2026-12-19', Item: 'طماطم' }],
    recent_sales: [{ Id: 1, InvoiceNo: '1001', Date: '2026-12-19', Customer: 'تاجر أحمد', Item: 'طماطم', Qty: 2, Price: 10, Value: 20, GrandTotal: 20, PaidAmount: 20, PaymentMethod: 'نقدي' }],
    collections: [{ Id: 1, ReceiptNo: 'R1', Date: '2026-12-19', Customer: 'تاجر أحمد', Amount: 50, PaymentMethod: 'نقدي' }],
    expenses: [], purchases: [], crates: [], floor_stock: [], bank_accounts: [], checks: [], weighbridge_tickets: []
});

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + String(d).slice(0, 400) : '')); } };

// ===== DOM وهمي متسامح: أي عنصر بيرجع نفسه في أي خاصية مش معروفة =====
function makeEl(id) {
    const store = {
        id: id || '', tagName: 'DIV', style: {}, dataset: {}, classList: {
            add() { }, remove() { }, toggle() { }, contains() { return false; }
        },
        options: [], children: [], childNodes: [], files: [], value: '', checked: false, selectedIndex: 0,
        innerHTML: '', textContent: '', disabled: false, hidden: false, width: 300, height: 150,
        offsetWidth: 0, offsetHeight: 0, scrollTop: 0, scrollHeight: 0,
        appendChild(c) { return c; }, insertBefore(c) { return c; }, removeChild() { }, remove() { },
        setAttribute() { }, getAttribute() { return null; }, removeAttribute() { },
        addEventListener() { }, removeEventListener() { }, focus() { }, blur() { }, click() { },
        reset() { }, submit() { }, scrollIntoView() { }, insertAdjacentHTML() { },
        querySelectorAll() { return []; }, querySelector() { return null; },
        getElementsByTagName() { return []; }, getElementsByClassName() { return []; },
        closest() { return null; }, contains() { return false; }, cloneNode() { return makeEl(id); },
        getContext() {
            const noop = () => { };
            return { fillRect: noop, clearRect: noop, beginPath: noop, moveTo: noop, lineTo: noop, stroke: noop, fill: noop,
                fillText: noop, strokeText: noop, arc: noop, closePath: noop, save: noop, restore: noop, setLineDash: noop,
                roundRect: noop, translate: noop, scale: noop, measureText() { return { width: 10 }; },
                createLinearGradient() { return { addColorStop: noop }; } };
        },
        toDataURL() { return ''; }
    };
    store.parentNode = null; store.parentElement = null; store.nextSibling = null; store.firstChild = null; store.firstElementChild = null;
    return new Proxy(store, {
        get(t, k) {
            if (k in t) return t[k];
            if (k === 'then' || k === 'toJSON' || typeof k === 'symbol') return undefined;
            return undefined;
        },
        set(t, k, v) { t[k] = v; return true; }
    });
}
function makeDocument() {
    const cache = {};
    const get = id => { if (!cache[id]) cache[id] = makeEl(id); return cache[id]; };
    return {
        getElementById: get,
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementsByTagName: () => [],
        getElementsByClassName: () => [],
        createElement: tag => makeEl('new-' + tag),
        createTextNode: () => makeEl('text'),
        addEventListener() { }, removeEventListener() { },
        body: makeEl('body'), head: makeEl('head'), documentElement: makeEl('html'),
        readyState: 'complete', cookie: '', title: '', location: { href: 'https://example.test/app', hash: '', reload() { }, replace() { } }
    };
}
function makeSandbox() {
    const document = makeDocument();
    const noop = () => { };
    const store = {};
    const sandbox = {
        console, document,
        window: null,
        navigator: { onLine: true, userAgent: 'node-test', clipboard: { writeText: async () => { } } },
        localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } },
        sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
        location: { href: 'https://example.test/app', hash: '', reload: noop, replace: noop, assign: noop },
        history: { replaceState: noop, pushState: noop },
        alert: noop, confirm: () => false, prompt: () => null,
        setTimeout: (fn) => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop,
        requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ success: true }), text: async () => '{"success":true}' }),
        XMLHttpRequest: function () { this.open = noop; this.setRequestHeader = noop; this.send = noop; this.upload = {}; },
        print: noop, open: noop, scrollTo: noop,
        addEventListener: noop, removeEventListener: noop, dispatchEvent: noop, matchMedia: () => ({ matches: false, addEventListener: noop }),
        Chart: function () { return { destroy: noop, update: noop }; },
        Intl, URL, URLSearchParams, Blob: function () { }, FormData: function () { this.append = noop; },
        btoa: s => Buffer.from(String(s)).toString('base64'), atob: s => Buffer.from(String(s), 'base64').toString()
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    return sandbox;
}

// استخراج نص دالة من الصفحة المولّدة بمطابقة الأقواس
function extractFn(html, header) {
    const i = html.indexOf(header);
    if (i < 0) return '';
    let depth = 0, started = false;
    for (let k = i; k < html.length; k++) {
        const ch = html[k];
        if (ch === '{') { depth++; started = true; }
        else if (ch === '}') { depth--; if (started && depth === 0) return html.slice(i, k + 1); }
    }
    return '';
}

let server, base;
function req(method, path, body, headers = {}) {
    return new Promise(resolve => {
        const data = body === undefined ? null : JSON.stringify(body);
        const r = http.request(base + path, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers, data ? { 'Content-Length': Buffer.byteLength(data) } : {}) }, res => {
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
    const cookie = (login.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    const page = await req('GET', '/app', undefined, { Cookie: cookie });
    const html = page.body;
    ok('صفحة التطبيق رجعت', page.status === 200 && html.length > 100000, html.length);

    // استخراج سكربت التطبيق (من const AGENCY_KEY لحد أول </script> بعده)
    const start = html.indexOf('const AGENCY_KEY = ');
    const end = html.indexOf('</script>', start);
    const script = start >= 0 && end > start ? html.slice(start, end) : '';
    ok('سكربت التطبيق اتستخرج', script.length > 50000, script.length);

    // ===== 1) تشغيل حقيقي =====
    const sandbox = makeSandbox();
    const ctx = vm.createContext(sandbox);
    let runErr = null;
    try { vm.runInContext(script, ctx, { filename: 'app-script.js', timeout: 10000 }); }
    catch (e) { runErr = e; }
    ok('السكربت بينفّذ لآخره من غير خطأ', !runErr, runErr && (runErr.name + ': ' + runErr.message + ' @ ' + String(runErr.stack || '').split('\n')[1]));

    // ===== 2) كل دالة بينادي عليها حدث في الصفحة موجودة =====
    const BUILTIN = new Set(['this', 'location', 'history', 'window', 'document', 'event', 'confirm', 'alert', 'print', 'return', 'setTimeout', 'open', 'void', 'event', 'e']);
    const handlers = new Set();
    const scan = text => {
        const re = /\son(?:click|submit|input|change|keyup|keydown|blur|focus|dblclick|mouseover)="\s*([A-Za-z_$][\w$]*)\s*\(/g;
        let m;
        while ((m = re.exec(text))) handlers.add(m[1]);
    };
    scan(html); scan(script);
    const missing = [];
    for (const fn of handlers) {
        if (BUILTIN.has(fn)) continue;
        if (typeof ctx[fn] !== 'function') missing.push(fn);
    }
    ok('كل دالة في onclick/onsubmit/oninput موجودة كدالة (' + handlers.size + ' اسم)', missing.length === 0, missing.join(', '));

    // ===== 3) الدوال الحرجة لشاشات البيع/التحصيل/كشف الحساب =====
    const CRITICAL = ['switchTab', 'polishScreen', 'handlePosSubmit', 'posSaveCart', 'posCartRender', 'posCartRemove',
        'colPreview', 'loadStatement', 'stmtLoadParties', 'fillStParties', 'fillPartiesFromDesktop', 'refreshPartySelects',
        'handlePartySubmit', 'calcPosTotal', 'sendAction', 'postAction', 'updateDateBar'];
    const notDefined = CRITICAL.filter(fn => typeof ctx[fn] !== 'function');
    ok('الدوال الحرجة كلها معرّفة بعد التنفيذ', notDefined.length === 0, notDefined.join(', '));

    // ===== 4) السلة نفسها بتشتغل: إضافة سطر ورسمها =====
    let cartWorks = false, cartDetail = '';
    try {
        ctx.posCart.length = 0;
        ctx.posCart.push({ Item: 'طماطم', Supplier: 'مورد النور', LoadKey: '', Qty: 2, Weight: 0, Price: 10, Discount: 0, Value: 20 });
        ctx.posCartRender();
        cartWorks = ctx.posCart.length === 1 && String(ctx.document.getElementById('posCartBody').innerHTML || '').indexOf('طماطم') >= 0;
        cartDetail = ctx.document.getElementById('posCartBody').innerHTML;
    } catch (e) { cartWorks = false; cartDetail = e.message; }
    ok('سلة الفاتورة بترسم السطر اللي فيها', cartWorks, String(cartDetail).slice(0, 160));


    // ===== 6) مفيش طباعة تلقائية بعد حفظ الفاتورة (طلب 179974702) =====
    // بنشغّل posSaveCart الحقيقية من الصفحة بستابات، وبنعدّ نداءات الطباعة.
    const posFn = extractFn(html, 'async function posSaveCart() {');
    ok('دالة posSaveCart اتستخرجت', posFn.length > 200, posFn.length);
    const runPosSave = async (fnSrc) => {
        let prints = 0;
        const form = { Customer: { value: 'تاجر أحمد' }, LoadKey: { value: '' }, PaymentMethod: { value: 'نقدي' } };
        const els = { 'f-pos': form, chkAutoPrintWeb: { checked: true } };
        const documentStub = { getElementById: id => (els[id] === undefined ? null : els[id]) };
        const factory = new Function('document', 'posCart', 'posCartRender', 'calcPosTotal', 'toast', 'sendAction',
            'printInvoiceReceipt', 'vatOn', 'openPrint',
            'var sent = 0;\n' + fnSrc.replace('const ok = await sendAction(', 'const ok = await sendAction(') + '\nreturn posSaveCart;');
        const fn = factory(documentStub, [{ Item: 'طماطم', Qty: 2, Weight: 0, Price: 10, Value: 20 }], () => { }, () => { }, () => { },
            async () => true, () => { prints++; }, () => 0, () => { prints++; });
        await fn();
        return prints;
    };
    const printsNow = await runPosSave(posFn);
    ok('حفظ الفاتورة في الويب ما بيفتحش طباعة ولا PDF', printsNow === 0, printsNow);
    // التوأم السالب: نفس الدالة قبل الإصلاح (وفيها الطباعة التلقائية) لازم تطبع
    const OLD_POS_FN = "    async function posSaveCart() {\n        if (!posCart.length) { alert('السلة فاضية.'); return; }\n        const f = document.getElementById('f-pos');\n        if (!f) return;\n        const total = posCart.reduce(function (a, l) { return a + (l.Value || 0); }, 0);\n        const isCash = f.PaymentMethod.value.includes('نقدي') || f.Customer.value === 'عميل نقدي';\n        const posVat = vatOn(total);\n        const gross = total + posVat;\n        const data = {\n            Customer: f.Customer.value,\n            LoadKey: f.LoadKey.value,\n            PaymentMethod: f.PaymentMethod.value,\n            PaidAmount: isCash ? gross : 0,\n            RemainingAmount: isCash ? 0 : gross,\n            Items: posCart\n        };\n        const ok = await sendAction('SALE_INVOICE', data);\n        if (ok) {\n            if (document.getElementById('chkAutoPrintWeb')?.checked) {\n                printInvoiceReceipt({\n                    agencyName: \"${esc(data.agency_name)}\",\n                    invoiceNo: \"SRV-AUTO\",\n                    customer: f.Customer.value,\n                    item: posCart.map(function (l) { return l.Item; }).join(' + '),\n                    qty: posCart.reduce(function (a, l) { return a + (l.Qty || 0); }, 0),\n                    weight: posCart.reduce(function (a, l) { return a + (l.Weight || 0); }, 0),\n                    price: 0,\n                    total: total,\n                    paid: isCash ? total : 0,\n                    remaining: isCash ? 0 : total\n                });\n            }\n            posCart = [];\n            posCartRender();\n            calcPosTotal();\n        }\n    }";
    const printsOld = await runPosSave(OLD_POS_FN);
    ok('التوأم السالب: النسخة القديمة كانت بتطبع بعد الحفظ', printsOld === 1, printsOld);
    ok('مفيش أي مسار طباعة تلقائية في الصفحة (مفيش chkAutoPrintWeb)', html.indexOf('chkAutoPrintWeb') < 0);

    // ===== 5) توأم سالب: السكربت بكلمة async سايبة لازم يقع =====
    const brokenScript = script.replace('    // سلة الفاتورة:', '    async // سلة الفاتورة:');
    let brokenErr = null;
    try { vm.runInContext(brokenScript, vm.createContext(makeSandbox()), { filename: 'broken.js', timeout: 10000 }); }
    catch (e) { brokenErr = e; }
    ok('التوأم السالب: كلمة async سايبة بتوقف السكربت', !!brokenErr, brokenErr ? brokenErr.name : 'ما وقعش');

    server.close();
    console.log('\n' + pass + ' / ' + (pass + fail) + ' ناجح، ' + fail + ' فاشل');
    process.exit(fail ? 1 : 0);
})();
