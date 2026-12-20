'use strict';
/*
 * قوايم العملاء والموردين في الويب: من فين بتيجي، وإيه اللي بيحصل لما الرفع من الكمبيوتر ييجي ناقص.
 *
 * اللي بيتقاس هنا (كله على السيرفر الحقيقي api/index.js مع Redis في الذاكرة):
 *   1) رفع لقطة فيها العملاء والموردين => الصفحة بتعرضهم في قوايم البيع والتحصيل وكشف الحساب.
 *   2) رفع من نسخة قديمة بلا القايمتين (أو بقايمة فاضية) ما بيمسحش اللي في السحابة، وبيسجّل parties_kept.
 *   3) الرفع السليم الجديد بيمسح ويستبدل عادي (الحارس مش بيمنع التحديث الحقيقي).
 *   4) اللقطة الفاضية بتظهر كتحذير صريح على الصفحة بدل قوايم فاضية صامتة.
 *   5) دالة كشف الحساب (stmtLoadParties) بتملا القايمة من اللقطة والكمبيوتر مقفول — والتوأم السالب
 *      بالنسخة القديمة من نفس الدالة بيرجع صفر أسماء.
 *
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/parties.test.js
 */
const http = require('http');
const crypto = require('crypto');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const KEY = 'AGENCY-PARTIES-KEY';
const pbkdf2 = (password) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256');
    return `PBKDF2-SHA256$100000$${salt.toString('base64')}$${hash.toString('base64')}`;
};

const ADMIN_HASH = pbkdf2('sirr-123');
__store.set(`keyidx:${KEY}`, 'owner-parties');
__store.set(`terms_accepted:${KEY}`, '1');
__store.set(`agency:${KEY}`, {
    agency_name: 'وكالة أطراف',
    last_sync: new Date().toISOString(),
    users: [{ Id: 5, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: ADMIN_HASH }],
    customers: [], suppliers: [], items: [], loads: [],
    recent_sales: [], collections: [], expenses: [], purchases: [], crates: [],
    floor_stock: [], bank_accounts: [], checks: [], weighbridge_tickets: []
});

let pass = 0, fail = 0;
const ok = (w, c, d) => { if (c) { pass++; console.log('PASS  ' + w); } else { fail++; console.log('FAIL  ' + w + (d !== undefined ? ' → ' + JSON.stringify(d).slice(0, 300) : '')); } };

let server, base;
function req(method, path, body, headers = {}) {
    return new Promise(resolve => {
        const data = body === undefined ? null : JSON.stringify(body);
        const r = http.request(base + path, {
            method,
            headers: Object.assign({ 'Content-Type': 'application/json', 'x-api-key': KEY }, headers, data ? { 'Content-Length': Buffer.byteLength(data) } : {})
        }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: res.statusCode, body: s, json: j, headers: res.headers }); });
        });
        r.on('error', () => resolve({ status: 0, body: '' }));
        if (data) r.write(data);
        r.end();
    });
}

// اللقطة كما هي في المخزن
const snapshot = () => __store.get(`agency:${KEY}`) || {};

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
const extractConst = (html, name) => {
    const m = html.match(new RegExp('const ' + name + ' = (\\[.*?\\]);'));
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch { return null; }
};

(async () => {
    await new Promise(r => { server = http.createServer(handler).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; r(); }); });

    // ---------- 1) رفع لقطة كاملة فيها أطراف ----------
    const fullPush = {
        agency_key: KEY, logical_date: '2026-12-19', agency_name: 'وكالة أطراف',
        users: [{ Id: 5, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: ADMIN_HASH }],
        items: [{ Id: 1, Name: 'طماطم', Supplier: 'مورد النور' }], loads: [],
        customers: [{ Id: 1, Code: 'C1', Name: 'تاجر أحمد', Balance: 250 }, { Id: 2, Code: 'C2', Name: 'تاجر محمود', Balance: 0 }],
        suppliers: [{ Id: 1, Name: 'مورد النور', DefaultCommission: 5 }],
        recent_sales: [], collections: [], expenses: [], purchases: [], crates: []
    };
    const p1 = await req('POST', '/api/sync/push', fullPush);
    ok('رفع لقطة كاملة نجح', p1.status === 200 && p1.json && p1.json.success === true, p1.json);

    const login = await req('POST', '/api/web/user-login', { agency_key: KEY, username: 'admin', password: 'sirr-123' });
    const cookie = (login.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    ok('دخول مستخدم الويب نجح', login.status === 200 && !!cookie, login.body.slice(0, 120));

    const page1 = await req('GET', '/app', undefined, { Cookie: cookie });
    const html1 = page1.body;
    const selOf = (html, id) => { const i = html.indexOf('id="' + id + '"'); if (i < 0) return ''; const s = html.indexOf('>', i); const e = html.indexOf('</select>', s); return e < 0 ? '' : html.slice(s, e); };
    ok('قايمة البيع فيها أسماء العملاء من اللقطة', selOf(html1, 'posCustSelect').includes('تاجر أحمد'), selOf(html1, 'posCustSelect').slice(0, 200));
    ok('قايمة التحصيل فيها أسماء العملاء من اللقطة', selOf(html1, 'colCust').includes('تاجر محمود'));
    ok('قايمة كشف حساب المورد بتتبني من موردين اللقطة', (extractConst(html1, 'SUPPS') || []).some(x => x && x.n === 'مورد النور'));
    ok('قايمة المشتريات فيها الموردين من اللقطة', /id="tab-pur"[\s\S]*?مورد النور/.test(html1));
    ok('مفيش تحذير قوايم فاضية والصفحة فيها أطراف', !html1.includes('قايمة العملاء والموردين في السحابة فاضية'));

    // ---------- 2) رفع من نسخة قديمة بلا القايمتين ----------
    const oldPush = Object.assign({}, fullPush);
    delete oldPush.customers;
    delete oldPush.suppliers;
    const p2 = await req('POST', '/api/sync/push', oldPush);
    ok('رفع بلا القايمتين نجح (المزامنة ما بتقفش)', p2.status === 200 && p2.json && p2.json.success === true, p2.json);
    const s2 = snapshot();
    ok('العملاء فضلوا في السحابة بعد رفع ناقص', Array.isArray(s2.customers) && s2.customers.length === 2, s2.customers);
    ok('الموردين فضلوا في السحابة بعد رفع ناقص', Array.isArray(s2.suppliers) && s2.suppliers.length === 1, s2.suppliers);
    ok('اللقطة سجّلت إن القوايم اتحمَت (parties_kept)', typeof s2.parties_kept === 'string' && s2.parties_kept.includes('customers=2'), s2.parties_kept);

    const page2 = await req('GET', '/app', undefined, { Cookie: cookie });
    ok('الصفحة لسه بتعرض العملاء بعد الرفع الناقص', selOf(page2.body, 'posCustSelect').includes('تاجر أحمد'));

    // ---------- 2ب) رفع بقايمة فاضية صريحة ----------
    const p3 = await req('POST', '/api/sync/push', Object.assign({}, fullPush, { customers: [], suppliers: [] }));
    ok('رفع بقايمة فاضية نجح', p3.status === 200, p3.json);
    const s3 = snapshot();
    ok('قايمة فاضية ما بتمسحش العملاء الموجودين', Array.isArray(s3.customers) && s3.customers.length === 2, s3.customers && s3.customers.length);

    // ---------- 3) التوأم: رفع سليم جديد بيستبدل عادي ----------
    const p4 = await req('POST', '/api/sync/push', Object.assign({}, fullPush, {
        customers: [{ Id: 9, Code: 'C9', Name: 'تاجر جديد', Balance: 0 }],
        suppliers: [{ Id: 9, Name: 'مورد جديد', DefaultCommission: 3 }]
    }));
    ok('رفع سليم بقايمة جديدة نجح', p4.status === 200, p4.json);
    const s4 = snapshot();
    ok('الرفع السليم بيستبدل القايمة (الحارس مش بيمنع التحديث)',
        s4.customers.length === 1 && s4.customers[0].Name === 'تاجر جديد' && s4.suppliers[0].Name === 'مورد جديد', s4.customers);
    ok('علامة parties_kept بتتشال بعد رفع سليم', s4.parties_kept === undefined, s4.parties_kept);

    // ---------- 5) كشف الحساب والكمبيوتر مقفول ----------
    const page3 = await req('GET', '/app', undefined, { Cookie: cookie });
    const html3 = page3.body;
    const fnNew = extractFn(html3, 'async function stmtLoadParties() {');
    ok('دالة stmtLoadParties موجودة في الصفحة', fnNew.length > 200, fnNew.length);
    const CUSTS = extractConst(html3, 'CUSTS');
    const SUPPS = extractConst(html3, 'SUPPS');
    ok('الصفحة بتحقن CUSTS/SUPPS من اللقطة', Array.isArray(CUSTS) && Array.isArray(SUPPS) && CUSTS.length === 1, CUSTS && CUSTS.length);

    const runStmt = async (fnSrc) => {
        if (!fnSrc) return { parties: { customer: new Set(), supplier: new Set() }, dl: { innerHTML: '' } };
        const dl = { innerHTML: '' };
        const documentStub = { getElementById: id => (id === 'stmtParties' ? dl : null) };
        const esc = s => String(s == null ? '' : s);
        const postAction = async () => ({ netErr: true }); // الكمبيوتر مقفول
        const factory = new Function('CUSTS', 'SUPPS', 'postAction', 'document', 'esc', 'AGENCY_KEY', 'currentUser',
            'var stmtParties = null;\n' + fnSrc + '\nreturn stmtLoadParties;');
        const fn = factory(CUSTS || [], SUPPS || [], postAction, documentStub, esc, 'AGENCY-TEST', { full_name: 'مدير', token: 't' });
        const parties = await fn();
        return { parties, dl };
    };

    const fresh = await runStmt(fnNew);
    ok('والكمبيوتر مقفول: قايمة كشف الحساب اتملت من اللقطة',
        fresh.dl.innerHTML.includes('تاجر جديد') && fresh.dl.innerHTML.includes('مورد جديد'), fresh.dl.innerHTML.slice(0, 200));
    ok('والتحقق بالاسم بيعرف العميل من اللقطة', fresh.parties.customer.has('تاجر جديد') && fresh.parties.supplier.has('مورد جديد'));

    // التوأم السالب: نص الدالة القديمة زي ما كان بالحرف (بتستنى الكمبيوتر بس) — بترجع صفر أسماء.
    const OLD_STMT_FN = "    async function stmtLoadParties() {\n        if (stmtParties) return stmtParties;\n        var get = async function (action) {\n            var r = await postAction({ agency_key: AGENCY_KEY, action_type: action, user_name: currentUser.full_name, data: {}, client_id: 'WEB-PARTY-' + action, token: currentUser.token });\n            var d = r && r.json && r.json.success === true ? (r.json.data || []) : [];\n            if (!Array.isArray(d)) d = d.rows || d.items || [];\n            return d;\n        };\n        var cust = await get('MASTER_PARTY_LIST_CUSTOMER');\n        var supp = await get('MASTER_PARTY_LIST_SUPPLIER');\n        var names = function (arr) { return new Set((arr || []).map(function (x) { return String((x && (x.name || x.Name)) || '').trim(); }).filter(Boolean)); };\n        var dupes = {};\n        (cust || []).forEach(function (x) { var n = String((x && (x.name || x.Name)) || '').trim(); if (n) dupes[n] = (dupes[n] || 0) + 1; });\n        (supp || []).forEach(function (x) { var n = String((x && (x.name || x.Name)) || '').trim(); if (n) dupes[n] = (dupes[n] || 0) + 1; });\n        stmtParties = { customer: names(cust), supplier: names(supp), dupes: dupes };\n        var dl = document.getElementById('stmtParties');\n        if (dl) {\n            var all = Array.from(stmtParties.customer).concat(Array.from(stmtParties.supplier));\n            all = all.filter(function (v, i) { return all.indexOf(v) === i; });\n            dl.innerHTML = all.slice(0, 500).map(function (n) { return '<option value=\"' + esc(n) + '\"></option>'; }).join('');\n        }\n        return stmtParties;\n    }";
    const oldFn = OLD_STMT_FN;
    if (oldFn) {
        const old = await runStmt(oldFn);
        ok('التوأم السالب: النسخة القديمة بترجع قايمة فاضية والكمبيوتر مقفول',
            old.dl.innerHTML === '' && old.parties.customer.size === 0, { html: old.dl.innerHTML.slice(0, 80), size: old.parties.customer.size });
    } else {
        console.log('SKIP  التوأم السالب: نسخة ما قبل التعديل مش موجودة');
    }

    // ---------- 4) لقطة بلا أطراف خالص: تحذير صريح ----------
    const KEY2 = 'AGENCY-PARTIES-EMPTY';
    __store.set(`keyidx:${KEY2}`, 'owner-parties');
    __store.set(`terms_accepted:${KEY2}`, '1');
    __store.set(`agency:${KEY2}`, {
        agency_name: 'وكالة فاضية', last_sync: new Date().toISOString(),
        users: [{ Id: 5, Username: 'admin', FullName: 'مدير', Role: 'admin', IsActive: true, PasswordHash: ADMIN_HASH }],
        customers: [], suppliers: [], items: [], loads: [], recent_sales: [], collections: [], expenses: [], purchases: [], crates: []
    });
    const login2 = await req('POST', '/api/web/user-login', { agency_key: KEY2, username: 'admin', password: 'sirr-123' });
    const cookie2 = (login2.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    const page4 = await req('GET', '/app', undefined, { Cookie: cookie2 });
    ok('لقطة بلا أطراف: تحذير صريح على الصفحة', page4.body.includes('قايمة العملاء والموردين في السحابة فاضية'));
    ok('التحذير بيقول للمستخدم يعمل مزامنة من الكمبيوتر', page4.body.includes('مزامنة فورية'));

    server.close();
    console.log('\n' + pass + ' / ' + (pass + fail) + ' ناجح، ' + fail + ' فاشل');
    process.exit(fail ? 1 : 0);
})();
