const { Redis } = require('@upstash/redis');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const screens = require('../lib/screens');
// قائمة الأقسام على الويب = قائمة الديسكتوب الجانبية بالحرف، وأرقام الشاشات المشتقة من نفس
// مصادر الكمبيوتر (الأستاذ واللقطة) في مكان واحد بدل حساب مكرر جوه الصفحة.
const navModel = require('../lib/nav');
const webdata = require('../lib/webdata');

const redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN
});

const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));


// ===== جلسات الويب الموقّعة + صلاحيات + مساعدات =====
const SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
    throw new Error('SESSION_SECRET must be configured with at least 32 characters.');
}
const b64u = v => Buffer.from(v).toString('base64url');
// الصلاحية الإدارية: قائمة أدوار صريحة، مطابقة تامة على الدور نفسه.
// كان تعبيراً نمطياً على (الدور + المسمى الوظيفي) معاً، فأي موظف مسماه الوظيفي «مدير مبيعات» أو «مساعد مدير»
// كان بياخد p: true — يعني حذف فواتير وتسويات. المسمى الوظيفي ما بقاش بيدّي أي صلاحية.
// الدور «admin» حصراً (نفس قاعدة الديسكتوب والهاتف): manager والأدوار العربية للمدير لم تعد تعطي p:true.
const ADMIN_ROLES = new Set(['admin']);
const isPrivileged = (role) => ADMIN_ROLES.has(String(role || '').trim().toLowerCase());
function signSession(payload) {
    const body = b64u(JSON.stringify(payload));
    const sig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
    return `${body}.${sig}`;
}
function verifySession(token, agencyKey) {
    try {
        const [body, sig] = String(token || '').split('.');
        if (!body || !sig) return null;
        const good = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
        const a = Buffer.from(sig), c = Buffer.from(good);
        if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) return null;
        const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        // توكن أوامر الهاتف (t='ops') ما ينفعش يكون جلسة ويب، والعكس (شوف lib/opsrelay.js).
        if (!p || p.t === 'ops' || p.k !== agencyKey || !p.exp || p.exp < Date.now()) return null;
        return p;
    } catch { return null; }
}
// جلسة الويب كانت في localStorage بس، وصفحة /app كانت بتتبني لكل من معاه كود الوكالة: الأرقام كانت
// بتتحقن في مصدر الصفحة قبل أي دخول، وإخفاء الصلاحيات كان CSS بس. الجلسة بقت في كوكي HttpOnly عشان
// السيرفر يعرف مين بيطلب الصفحة وقت البناء، وما ينفعش تتقري من JS ولا تتحط في لينك.
const SESSION_COOKIE = 'mz_sess';
// الجلسة كانت 30 يوم بكوكي موقّع مالوش مخزن، فخروج الموظف أو فصله ما بيلغيش الكوكي اللي معاه.
// 12 ساعة بتغطي وردية يوم كامل وبترجّع الدخول تاني كل يوم، فالكوكي المسروق أو المنسي على جهاز
// عمره الافتراضي بيقصر من شهر لنص يوم. الإلغاء الفوري (قائمة إلغاء بمخزن) لسه مش موجود — ده بند
// منفصل في التقرير، واللي هنا بيقلّل النافذة مش بيقفلها.
const SESSION_MAX_AGE = 60 * 60 * 12;
function sessionTokenFromRequest(req) {
    const raw = String((req.headers && req.headers.cookie) || '');
    for (const part of raw.split(';')) {
        const i = part.indexOf('=');
        if (i < 0) continue;
        if (part.slice(0, i).trim() !== SESSION_COOKIE) continue;
        try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
    }
    return '';
}
// كود الوكالة من داخل الجلسة نفسها: الكوكي HttpOnly بتحمل k، فبوابة /app تُفتح بلا مفتاح في الرابط.
function sessionAgencyKey(token) {
    try {
        const [body] = String(token || '').split('.');
        if (!body) return '';
        const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        return p && typeof p.k === 'string' ? p.k : '';
    } catch { return ''; }
}
// شاشة الدخول التي تُعرض لبوابة /app بلا جلسة: بدل "بانتظار المزامنة" التي كانت تظهر لأي شخص
// معه كود الوكالة، وبدل حقن أرقام الوكالة في صفحة يفتحها من لا جلسة له.
function appLoginPage() {
    return shell('تسجيل الدخول | ميزان', `
        <div class="box">
            <h2>🔑 دخول بوابة الوكالة</h2>
            <p class="note" style="text-align:center">سجّل بحساب صاحب الوكالة، أو بحساب موظف من برنامج الكمبيوتر.</p>
            <form id="lf">
                <label>اسم المستخدم</label>
                <input type="text" name="username" required autocomplete="username" />
                <label>كلمة المرور</label>
                <input type="password" name="password" required autocomplete="current-password" />
                <button type="submit">دخول</button>
                <div class="msg" id="lm"></div>
            </form>
        </div>`, `
        var f=document.getElementById('lf'),m=document.getElementById('lm');
        f.addEventListener('submit',function(e){
          e.preventDefault();m.textContent='';
          var d={};new FormData(f).forEach(function(v,k){d[k]=v;});
          var btn=f.querySelector('button');btn.disabled=true;
          fetch('/api/web/user-login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(d)})
          .then(function(r){return r.json();})
          .then(function(j){btn.disabled=false;
            if(!j.success){m.textContent=j.message||'بيانات الدخول غير صحيحة';return;}
            location.href='/app';
          }).catch(function(){btn.disabled=false;m.textContent='تعذر الاتصال بالسيرفر';});
        });
        `);
}
/**
 * صفحة الشروط: النص كامل من الملف، وزرار موافقة واحد. الرفض = مفيش دخول (الصفحة بتفضل مكانها).
 * الموافقة بتتسجل على السيرفر لكل وكالة، وبتغطي كل مستخدمي الويب للوكالة.
 */
function termsPage(agencyKey) {
    const key = String(agencyKey || '');
    return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>الشروط والأحكام | ميزان</title>
<style>
body{margin:0;background:#0B0F14;color:#F4EDEA;font-family:system-ui,Segoe UI,Tahoma,sans-serif}
.wrap{max-width:820px;margin:0 auto;padding:20px}
h1{font-size:20px;color:#D4AF37;margin:0 0 6px}
.sub{font-size:13px;color:#C8B8B5;margin:0 0 14px}
.txt{background:#131A22;border:1px solid #24303C;border-radius:10px;padding:16px;max-height:56vh;overflow:auto;white-space:pre-wrap;line-height:1.95;font-size:13.5px}
.bar{display:flex;gap:10px;align-items:center;margin-top:14px;flex-wrap:wrap}
button{background:#0D7857;color:#fff;border:0;border-radius:8px;padding:12px 22px;font-size:15px;font-weight:700;cursor:pointer;font-family:inherit}
button[disabled]{opacity:.5;cursor:not-allowed}
.msg{font-size:13px;color:#C8B8B5}
</style></head><body><div class="wrap">
<h1>ميزان — الشروط والأحكام</h1>
<p class="sub">نسخة ${terms.version()} — لازم توافق مرة واحدة على هذا الحساب قبل الاستخدام.</p>
<div class="txt">${esc(terms.text())}</div>
<div class="bar">
  <button id="ok" type="button">أوافق على الشروط وأكمل</button>
  <span class="msg" id="m">لو مش موافق، ما ينفعش تكمل.</span>
</div>
<script>
document.getElementById('ok').addEventListener('click', async function(){
  var b=this; b.disabled=true; document.getElementById('m').textContent='بيتم التسجيل…';
  try{
    var r=await fetch('/api/terms/accept',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({agency_key:${JSON.stringify(key)}})});
    var j=await r.json();
    if(j && j.success){ location.reload(); return; }
    document.getElementById('m').textContent=(j && j.message)||'تعذّر تسجيل الموافقة. جرّب تاني.';
  }catch(e){ document.getElementById('m').textContent='تعذّر الوصول للسيرفر. جرّب تاني.'; }
  b.disabled=false;
});
</script></div></body></html>`;
}

function sessionCookieHeader(req, token) {
    // Secure على https بس: البوابة بتشتغل ورا بروكسي، فبنقرا البروتو من الهيدر كمان.
    const proto = String((req.headers && req.headers['x-forwarded-proto']) || '').toLowerCase();
    const secure = proto === 'https' || !!(req.socket && req.socket.encrypted);
    // البوابة السحابية لازم تكون https: كوكي بلا Secure بيتسرّب على أي شبكة وسيطة. لو البروتو مش
    // https وده مش localhost، بنسجّل تحذيراً واضحاً بدل ما نمرّره بصمت — الحجب الكامل كان هيقفل
    // تشغيل محلي شرعي، والقرار ده لصاحب النظام مش للكود.
    if (!secure) {
        const host = String((req.headers && req.headers.host) || '');
        const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
        if (!local) {
            console.warn('mz_session_cookie_insecure host=' + host + ' proto=' + (proto || '(none)'));
        }
    }
    return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}` + (secure ? '; Secure' : '');
}
// الصلاحيات الدقيقة: null = لم تُزامَن من الديسكتوب (السلوك القديم)، "" = بلا صلاحيات، "ALL" = كل شيء (صراحةً فقط)
const normPerms = v => {
    if (v == null) return null;
    if (Array.isArray(v)) return v.map(x => String(x).trim()).filter(Boolean).join(',');
    return String(v).trim();
};
const ACTION_PERM = {
    SALE_INVOICE: 'POS_SaveInvoice', EDIT_INVOICE: 'Sales_EditInvoice', DELETE_INVOICE: 'Sales_DeleteInvoice',
    COLLECTION: 'Collections__BtnSaveCollectionClick', DELETE_COLLECTION: 'Collections__BtnDeleteColClick',
    EXPENSE: 'Expenses__BtnSaveExpenseClick', DELETE_EXPENSE: 'Expenses__BtnDeleteExpenseClick',
    SETTLE_VEHICLE: 'Vehicles_Settle', LOAD_SUPPLY: 'VehicleSupply__BtnSaveVehicleClick',
    SHIFT_OPEN: 'Shift_OpenClose', SHIFT_SUMMARY: 'Shift_OpenClose', SHIFT_CLOSE: 'Shift_OpenClose',
    // الأربعة دي كانت ناقصة من الجدول، فالشاشة كانت تقبل الأمر من أي موظف بجلسة سليمة وتقول "تم الإرسال"،
    // والكمبيوتر يرفضه بعد دورة كاملة برسالة صلاحية. الأسماء هنا هي نفس الأسماء التي يشترطها الكمبيوتر
    // عند الكتابة: Purchases_Add (DbManager.Purchases.cs:234)، Crates_Add (DbManager.Crates.cs:46)،
    // Treasury_WeighbridgeTicket (DbManager.Loads.cs:692). الدفع والبرانيك بيمرّوا على AddCrate نفسها.
    PURCHASE: 'Purchases_Add', CRATE_DELIVERY: 'Crates__BtnSaveCrateClick', CRATE_RETURN: 'Crates__BtnSaveCrateClick',
    WEIGHBRIDGE_TICKET: 'Treasury_WeighbridgeTicket',
    // تقرير مقارنة الفترة: نفس صلاحية شاشة «الأرباح والإقفال المالي» على الكمبيوتر (AdvancedProfits).
    REPORT_PERIOD: 'AdvancedProfits',
    // كشوف الحساب: نفس بوابة شاشة البيانات الأساسية على الكمبيوتر (MainWindow.xaml.cs:859 -> CanAccess("MasterData")).
    REPORT_STATEMENT_UNIFIED: 'MasterData', REPORT_STATEMENT_CUSTOMER: 'MasterData',
    // قوايم العملاء والموردين: نفس بوابة البيانات الأساسية، ومحتاجة عشان الاسم يتحوّل لطرف واحد بالظبط.
    MASTER_PARTY_LIST_CUSTOMER: 'MasterData', MASTER_PARTY_LIST_SUPPLIER: 'MasterData',
    DAY_SUMMARY: 'Reports_DaySummary',
    LEDGER: 'GeneralLedger', IFRS: 'IFRS', DELETED_RECORDS: 'DeletedRecords',
    ZERO_PRICE: 'ZeroPriceInvoices', SHIFT_HISTORY: 'ShiftHistory', SHIFT_VARIANCES: 'ShiftVarianceDecide',
    ARCHIVE: 'Archive', ETA_SETTINGS: 'Feature_EInvoice', ZERO_PRICE_EDIT: 'ZeroPrice_EditPrice',
    SETTLEMENTS: 'SettlementsAndAging', SETTINGS_SUMMARY: 'Settings', AI_STATUS: 'AI_Studio',
    DASHBOARD_PROFITS: 'View_Dashboard_Profits', NOTIFICATIONS: 'Notifications', POSTING_RULES: 'PostingRules',
    LOAD_PROFIT: 'VehicleSupply',
    // التلاتة دول كانوا سايبين على «legacy» (مدير بس، من غير فحص ترخيص)، فبند مقفول في الكيجن
    // كان بيتنفّذ من الويب. المفاتيح هي نفس اللي الكمبيوتر بيطلبها عند الكتابة:
    // SHOP_VAT (Settings_Vat)، ADD_CUSTOMER (Master_Customers_Edit — DbManager.Customers.cs:385)،
    // ADD_SUPPLIER (Suppliers_Add).
    SHOP_VAT: 'Settings_Vat', ADD_CUSTOMER: 'MasterData__BtnSaveCustomerClick', ADD_SUPPLIER: 'MasterData__BtnSaveSupplierClick',
    // البيانات الأساسية: كل زر بمفتاحه على الكمبيوتر بالحرف (MasterDataWindow + Parity3_OpHandler.MasterData.cs).
    // الإضافة والتعديل مفصولين لأن الكمبيوتر بيطلب مفتاح مختلف لكل واحد.
    MASTER_CUSTOMER_SAVE: 'MasterData__BtnSaveCustomerClick',
    MASTER_SUPPLIER_ADD: 'MasterData__BtnSaveSupplierClick', MASTER_SUPPLIER_UPDATE: 'MasterData__BtnSaveSupplierClick',
    MASTER_ITEM_ADD: 'Items_Add', MASTER_ITEM_UPDATE: 'Items_Update',
    MASTER_TOGGLE_CUST: 'Master_Customers_Edit', MASTER_TOGGLE_SUPP: 'Suppliers_Update',
    MASTER_DELETE: 'MasterData_Delete', MASTER_IMPORT: 'Import_Excel',
    VEHICLE_DELETE: 'Vehicles_Delete', CASH_INJECT: 'Treasury_CashInjection', MASTER_TEMPLATE: 'Import_Excel', MASTER_GRADE_LIST: 'MasterData', MASTER_CRATE_LIST: 'MasterData',
    MASTER_GRADE_ADD: 'Grades_Add', MASTER_GRADE_DELETE: 'Grades_Delete',
    MASTER_CRATE_SAVE: 'CrateTypes_Update', MASTER_CRATE_DELETE: 'CrateTypes_Delete'
};
function checkGranularPermission(session, actionType) {
    const legacy = !PRIV_ACTIONS.has(actionType);            // بدون جلسة / بدون صلاحيات مزامَنة: المدير فقط للعمليات الحساسة
    if (!session) return legacy;
    if (session.p || session.r === 'admin') return true;
    // مفتاح ضريبة القيمة المضافة قرار ضريبي على المحل، وبيتغيّر من صاحب الوكالة بس. الفحص ده قبل قائمة
    // الصلاحيات لأن perms = ALL معناها "كل صلاحيات الشغل" ومش معناها قرار ضريبي؛ ولو سبناه بعدها كان
    // موظف عنده ALL يعدّل النسبة.
    if (actionType === 'SHOP_VAT') return false;
    if (session.perms == null) return legacy;
    if (session.perms === 'ALL') return true;
    const req = ACTION_PERM[actionType];
    if (!req) return legacy;                                  // ADD_CUSTOMER / ADD_SUPPLIER ... تبقى للمدير
    return session.perms.split(',').map(x => x.trim()).includes(req);
}
// الترخيص ∩ صلاحية المستخدم: مفتاح البند اللي بيحكم زر الويب. البند المقفول في الترخيص
// يترفض حتى لو الموظف عنده الصلاحية — بنفس المفتاح اللي الكمبيوتر بيقفل بيه الزر.
// مستخدمة في بوابتين: بوابة الكتابة الافتراضية (الويب عرض فقط) وفي handleWebOps.
async function licenceDeniedForAction(agencyKey, actionType) {
    const key = ACTION_PERM[String(actionType || '').trim()];
    if (!key) return [];
    const agency = String(agencyKey || '').trim();
    if (!agency) return [];
    return licensing.deniedFor(agency, [key]);
}
const makeToken = (agencyKey, u) => signSession({
    k: agencyKey, u: u.username, n: u.full_name, r: u.role,
    p: isPrivileged(u.role, u.job_title), perms: normPerms(u.perms), exp: Date.now() + 1000 * 60 * 60 * 24 * 30
});
const cairoToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
const numOr0 = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
// SHOP_VAT: مفتاح ضريبة القيمة المضافة مال وضريبة، ومالك الوكالة هو اللي بيغيّره. الكمبيوتر نفسه
// ما بيطلبش أي صلاحية على DbManager.SaveSetting (Settings.cs:37-45)، فمفيش اسم صلاحية ننسخه هنا؛
// والحل المعتمد إن الأمر ده يحتاج جلسة مدير، وهو نفس مفهوم PRIV_ACTIONS الموجود، مش صلاحية مخترعة.
// يعني الويب هنا أشد من الكمبيوتر، وبوابة صلاحية على الكمبيوتر تفضل بند مفتوح لصاحب البرنامج.
// أوامر قراءة: السيرفر بيستنى نتيجة الكمبيوتر، وما بيعرضش رقم محسوب عنده.
const READ_OPS = new Set(['reports.periodComparison.get', 'reports.daySummary.get', 'vehicle.loadProfit.list', 'master.statement.unified', 'master.statement.customer', 'master.customer.list', 'master.supplier.list', 'reports.trialBalance.get', 'reports.ifrs.get', 'deleted.list', 'reports.zeroPrice.list', 'reports.shiftHistory.list', 'shift.variance.list', 'archive.list', 'settings.eta.get', 'settlements.aging.list', 'settings.summary.get', 'ai.status.get', 'dashboard.profits.get', 'notifications.list', 'postingRules.list']);
const PRIV_ACTIONS = new Set(['DELETE_INVOICE', 'DELETE_COLLECTION', 'DELETE_EXPENSE', 'EDIT_INVOICE', 'SETTLE_VEHICLE', 'ADD_CUSTOMER', 'ADD_SUPPLIER', 'SHOP_VAT']);

/**
 * وكالة معروفة لمفتاح التفعيل: نفس شرط requireKnownAgencyKey، وكمان أي وكالة ليها سجل ترخيص
 * (license_info / license_activation). فيه وكالات اتسجلت قبل ما keyidx يتكتب، وكانت بتترفض هنا
 * رغم إن ليها تراخيص — والشرط ده مش بيفتح باب: مفيش مفتاح بيتطلّع غير لو فيه paid_machine مسجّل.
 */
async function knownAgencyOrLicensed(agencyKey) {
    if (await requireKnownAgencyKey(agencyKey)) return true;
    try {
        if (await redis.get(`license_info:${agencyKey}`)) return true;
        if (await redis.get(`license_activation:${agencyKey}`)) return true;
    } catch (err) {
        return false;
    }
    return false;
}

async function requireKnownAgencyKey(agencyKey) {
    if (!agencyKey || agencyKey.length > 200) return false;
    const owner = await redis.get(`keyidx:${agencyKey}`);
    const agency = await redis.get(`agency:${agencyKey}`);
    return Boolean(owner || agency);
}

function saleLines(invNo, dateStr, data, items, orderId, author, extra) {
    return items.map((it, idx) => Object.assign({
        ActionType: 'SALE_INVOICE',
        OrderId: orderId,
        LineIndex: idx,
        InvoiceNo: invNo,
        Date: dateStr,
        Customer: data.Customer || 'عميل نقدي',
        Item: it.Item,
        Supplier: it.Supplier || 'عام',
        LoadKey: it.LoadKey || data.LoadKey || '',
        Salesman: data.Salesman || 'عام',
        Grade: it.Grade || 'فرز أول ممتاز',
        CrateType: it.CrateType || 'برنيكة بلاستيك',
        Qty: numOr0(it.Qty),
        Weight: numOr0(it.Weight),
        Price: numOr0(it.Price),
        Discount: numOr0(it.Discount),
        Value: numOr0(it.Value),
        PaidAmount: idx === 0 ? numOr0(data.PaidAmount) : 0,
        RemainingAmount: idx === 0 ? numOr0(data.RemainingAmount) : 0,
        PaymentMethod: data.PaymentMethod || 'نقدي (كاش)',
        CreatedBy: author
    }, extra || {}));
}

// مفتاح تتبع الأمر في الطابور: OrderId + رقم السطر (الفاتورة متعددة الأسطر تُرسل صفاً لكل سطر).
// يجب أن يطابق نفس المفتاح في الديسكتوب (CloudSyncManager.BuildOrderAckKey).
const orderAckKey = (o) => {
    const id = String((o && o.OrderId) || '').trim();
    const li = (o && o.LineIndex !== undefined && o.LineIndex !== null) ? String(o.LineIndex) : '';
    if (!id) return 'raw:' + crypto.createHash('sha1').update(JSON.stringify(o || {})).digest('hex').slice(0, 16);
    return li === '' ? id : `${id}#${li}`;
};

// رقم المستند الذي سكّه العميل (هاتف أو ويب) يبقى كما هو: الرقم الذي رآه المستخدم هو نفسه
// الذي يُطبع ويُحذف به. السك يحدث فقط عندما يصل الرقم فارغاً، أو عندما يتعارض فعلاً مع صف
// قائم للوكالة — وعندها يبقى السك بنفس الصيغة، ولا يُسجَّل أي شيء يراه المستخدم.
async function keepClientDocumentNumber(agencyKey, provided, rowsKey, field, makeNumber) {
    const clientNumber = String(provided || '').trim();
    if (!clientNumber) return makeNumber();
    try {
        const agencyData = await redis.get(`agency:${agencyKey}`);
        const rows = agencyData && Array.isArray(agencyData[rowsKey]) ? agencyData[rowsKey] : [];
        const lowerField = field.charAt(0).toLowerCase() + field.slice(1);
        const collides = rows.some(r => r && String(r[field] || r[lowerField] || '').trim() === clientNumber);
        if (collides) return makeNumber();
    } catch (e) {
        // تعذّر فحص الصفوف: يبقى رقم العميل. تكرار رقم أهون من تبديل رقم رآه المستخدم.
    }
    return clientNumber;
}

// MZ-074: سجل النشاط في السحابة كان بياخد اسم العميل/المورد والمبلغ مع كل حركة، فيتخزّن تفصيل مالي
// على مستوى العميل في مخزن تاني حمايته الوحيدة مفتاح الوكالة، ويتحفظ 90 يوماً، من غير أي قدرة زيادة.
// الوصف التفصيلي مكانه الديسكتوب (audit_logs)؛ اللي بيطلع للسحابة هنا: نوع الحركة ورقم المستند وحالته،
// فيقدر المدير يتابع "مين عمل إيه وامتى" ويوصل للمستند من رقمه على جهازه.
function summarizeAction(t, d) {
    const ref = v => String(v === undefined || v === null ? '' : v).slice(0, 40);
    switch (t) {
        case 'SALE_INVOICE': return `فاتورة بيع رقم ${ref(d.InvoiceNo)}`;
        case 'EDIT_INVOICE': return `تعديل الفاتورة ${ref(d.InvoiceNo)}`;
        case 'DELETE_INVOICE': return `حذف الفاتورة ${ref(d.InvoiceNo)}`;
        case 'COLLECTION': return `سند تحصيل رقم ${ref(d.ReceiptNo || d.Id)}`;
        case 'DELETE_COLLECTION': return `حذف سند التحصيل ${ref(d.ReceiptNo || d.Id)}`;
        case 'EXPENSE': return `مصروف رقم ${ref(d.Id)}`;
        case 'DELETE_EXPENSE': return `حذف مصروف رقم ${ref(d.Id)}`;
        case 'PURCHASE': return `فاتورة مشتريات رقم ${ref(d.InvoiceNo || d.Id)}`;
        case 'LOAD_SUPPLY': return 'توريد سيارة';
        case 'SETTLE_VEHICLE': return 'تصفية سيارة';
        case 'ADD_CUSTOMER': return 'إضافة عميل';
        case 'ADD_SUPPLIER': return 'إضافة مورد';
        case 'CRATE_DELIVERY': return `تسليم برانيك (${ref(d.Qty)})`;
        case 'CRATE_RETURN': return `استرجاع برانيك (${ref(d.Qty)})`;
        case 'WEIGHBRIDGE_TICKET': return 'كارتة ميزان';
        case 'SHIFT_OPEN': return 'فتح وردية';
        case 'SHIFT_SUMMARY': return `عرض ملخص الوردية (${ref(d.DrawerName || d.drawerName)})`;
        case 'SHIFT_CLOSE': return `تقفيل وردية (${ref(d.DrawerName || d.drawerName)})`;
        default: return t;
    }
}

const versionInfo = {
    latest_version: "1.0.0",
    download_url: "https://example.com/downloads/Mizan_Agency_Update.exe",
    changelog: "المنظومة السحابية الموحدة المتوافقة 100% مع أجهزة الكمبيوتر وموازين الأسواق"
};

const sendJson = (res, status, obj) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify(obj));
};

const sendHtml = (res, status, body) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end(body);
};

async function readJson(req) {
    if (req.body) {
        return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    }
    let s = '';
    for await (const chunk of req) {
        s += chunk;
        if (s.length > 25_000_000) throw new Error('حجم البيانات كبير جداً');
    }
    return JSON.parse(s || '{}');
}

const hashPassword = (password, salt) => new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, (e, k) => (e ? reject(e) : resolve(k.toString('hex')))));

function verifyDesktopPassword(password, storedHash) {
    if (!storedHash || !password) return false;
    // الصيغة الحالية على الديسكتوب: PBKDF2-SHA256$عدد_الدورات$salt(Base64)$hash(Base64)
    // كانت غير مدعومة هنا، فأي مستخدم بهاش حديث كان تسجيل دخوله السحابي بيفشل.
    if (String(storedHash).startsWith('PBKDF2-SHA256$')) {
        const p = String(storedHash).split('$');
        if (p.length !== 4) return false;
        const iterations = Number(p[1]);
        if (!Number.isFinite(iterations) || iterations < 10000) return false;
        try {
            const salt = Buffer.from(p[2], 'base64');
            const expected = Buffer.from(p[3], 'base64');
            const actual = crypto.pbkdf2Sync(password, salt, iterations, expected.length, 'sha256');
            return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
        } catch { return false; }
    }
    if (!storedHash.includes(':')) {
        const hash = crypto.createHash('sha256').update(password, 'utf8').digest('base64');
        return hash === storedHash;
    }
    const [saltB64, hashB64] = storedHash.split(':');
    try {
        const salt = Buffer.from(saltB64, 'base64');
        const calculated = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('base64');
        return calculated === hashB64;
    } catch {
        return false;
    }
}

async function rateLimit(req, name, limit = 30, windowSec = 900) {
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
    const k = `rl:${name}:${ip}`;
    const n = await redis.incr(k);
    if (n === 1) await redis.expire(k, windowSec);
    return n <= limit;
}

const DEFAULT_CC = process.env.DEFAULT_COUNTRY_CODE || '20';
const OTP_TTL = 600;
// سقف محاولات كود التحقق على نفس الكود. العدّاد كان يُكتب في otp.attempts ولا يُقرأ أبداً، فكود من ستة أرقام
// كان يمكن تجريبه بلا حد. كود جديد يُصدره /api/register أو /api/reset يبدأ العدّاد من صفر.
const MAX_OTP_ATTEMPTS = 5;
const UNVERIFIED_TTL = 86400;

const emailEnabled = () => !!(process.env.RESEND_API_KEY || (process.env.SMTP_USER && process.env.SMTP_PASS));
const waEnabled = () => !!(process.env.WA_TOKEN && process.env.WA_PHONE_ID && process.env.WA_TEMPLATE);

function normalizePhone(raw) {
    let d = String(raw || '')
        .replace(/[\u0660-\u0669]/g, c => String(c.charCodeAt(0) - 0x660))
        .replace(/[^\d]/g, '');
    if (d.startsWith('00')) d = d.slice(2);
    else if (d.startsWith('0')) d = DEFAULT_CC + d.slice(1);
    return /^\d{8,15}$/.test(d) ? d : null;
}

const maskEmail = e => { const [n, d] = String(e).split('@'); return n.slice(0, 2) + '***@' + d; };
const maskPhone = p => '+' + String(p).slice(0, 2) + '*****' + String(p).slice(-3);
const maskFor = u => (u.verify_channel === 'whatsapp' ? maskPhone(u.phone) : maskEmail(u.email));
const otpHash = (salt, code) => crypto.createHmac('sha256', salt).update(String(code)).digest('hex');

async function sendEmail(to, agencyName, code) {
    const subject = 'كود التحقق من حسابك في ميزان';
    const text = `كود التحقق الخاص بك: ${code}\nصالح لمدة 10 دقائق.`;
    const html = `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;font-size:16px">
        <p>مرحباً، لتفعيل حساب وكالة <b>${esc(agencyName)}</b> في ميزان استخدم الكود التالي:</p>
        <p style="font-size:32px;letter-spacing:6px;font-weight:bold">${code}</p>
        <p style="color:#666">صالح لمدة 10 دقائق.</p></div>`;

    if (process.env.RESEND_API_KEY) {
        const r = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: process.env.MAIL_FROM || 'Mizan <onboarding@resend.dev>', to: [to], subject, html, text })
        });
        if (!r.ok) throw new Error(`Resend ${r.status}: ${await r.text()}`);
        return;
    }
    const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
    await transporter.sendMail({
        from: process.env.MAIL_FROM || `"ميزان" <${process.env.SMTP_USER}>`,
        to, subject, text, html
    });
}

async function sendWhatsApp(phone, code) {
    const ver = process.env.WA_API_VERSION || 'v23.0';
    const r = await fetch(`https://graph.facebook.com/${ver}/${process.env.WA_PHONE_ID}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.WA_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            messaging_product: 'whatsapp',
            to: phone,
            type: 'template',
            template: {
                name: process.env.WA_TEMPLATE,
                language: { code: process.env.WA_LANG || 'ar' },
                components: [
                    { type: 'body', parameters: [{ type: 'text', text: code }] },
                    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] }
                ]
            }
        })
    });
    if (!r.ok) throw new Error(`WhatsApp ${r.status}: ${await r.text()}`);
}

async function issueCode(user) {
    const code = String(crypto.randomInt(100000, 1000000));
    if (user.verify_channel === 'whatsapp') await sendWhatsApp(user.phone, code);
    else await sendEmail(user.email, user.agency_name, code);
    await redis.set(`otp:${user.username}`, {
        hash: otpHash(user.salt, code),
        attempts: 0,
        expires: Date.now() + OTP_TTL * 1000
    }, { ex: OTP_TTL });
}

async function dropAccount(user) {
    await redis.del(`user:${user.username}`);
    await redis.del(`email:${user.email}`);
    if (user.phone) await redis.del(`phone:${user.phone}`);
    await redis.del(`otp:${user.username}`);
}

const originOf = req => `https://${req.headers['x-forwarded-host'] || req.headers.host}`;

const STYLE = `
@import url('https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700;800&family=Aref+Ruqaa:wght@700&display=swap');
body { font-family: 'Cairo', -apple-system, Tahoma, sans-serif; background: #200308; color: #FAF4F1; padding: 12px; padding-top: calc(12px + env(safe-area-inset-top)); padding-bottom: calc(12px + env(safe-area-inset-bottom)); padding-left: calc(12px + env(safe-area-inset-left)); padding-right: calc(12px + env(safe-area-inset-right)); text-align: center; margin: 0; }
.box { background: #2A040B; border: 1.5px solid #D4AF37; border-radius: 14px; max-width: 480px; margin: 25px auto; padding: 25px; text-align: right; box-shadow: 0 10px 30px rgba(0,0,0,0.5); }
h2 { color: #D4AF37; text-align: center; margin-top: 0; }
label { font-size: 13px; color: #C8B8B5; display: block; margin-top: 10px; font-weight: bold; }
input, select, textarea { width: 100%; box-sizing: border-box; padding: 10px; margin-top: 4px; border-radius: 6px; border: 1.2px solid #D4AF37; font-size: 14px; background: #FAF4F1; color: #1E1E1E; font-family: inherit; font-weight: 600; }
button, .btn { width: 100%; box-sizing: border-box; background: #5A0817; color: white; border: 1.2px solid #D4AF37; padding: 11px; border-radius: 8px; font-weight: bold; font-size: 14.5px; cursor: pointer; margin-top: 14px; text-decoration: none; display: block; text-align: center; font-family: inherit; }
button:hover, .btn:hover { background: #7A0B20; }
.small { background: #2A040B; color: #D4AF37; padding: 8px; font-size: 13px; margin-top: 6px; }
.msg { color: #ff8a8a; font-size: 13.5px; margin-top: 10px; min-height: 18px; text-align: center; font-weight: bold; }

/* شاشات الويب العامة — مقاس آيفون: عمود واحد، RTL، أهداف لمس كبيرة */
.wrap { max-width: 430px; margin: 0 auto; text-align: right; padding: 0 2px 30px; }
.wrap header { display: flex; justify-content: space-between; align-items: center; margin: 6px 2px 10px; }
.wrap .brand { color: #D4AF37; font-weight: 800; font-size: 17px; }
.wrap .who { color: #C8B8B5; font-size: 11.5px; }
.wrap .filters { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-bottom: 10px; }
.wrap .filters select, .wrap .filters input, .wrap .filters button { margin-top: 0; font-size: 13px; padding: 9px; width: 100%; }
.wrap .filters select, .wrap .filters input[type=search] { grid-column: span 2; }
.wrap .filters button { grid-column: span 2; background: #5A0817; color: #fff; border: 1.2px solid #D4AF37; border-radius: 8px; font-weight: bold; }
.wrap .card { background: #2A040B; border: 1.2px solid #D4AF37; border-radius: 12px; padding: 10px; margin-bottom: 10px; }
.wrap .count { color: #C8B8B5; font-size: 12.5px; margin-bottom: 6px; display: flex; align-items: center; gap: 5px; justify-content: flex-start; }
.wrap .count b { color: #D4AF37; font-size: 15px; font-weight: 800; font-family: Tahoma, Arial, sans-serif; font-variant-numeric: lining-nums; direction: ltr; unicode-bidi: isolate; }
.wrap .tablewrap { overflow-x: auto; }
.wrap table { width: 100%; border-collapse: collapse; font-size: 12px; }
.wrap th { color: #D4AF37; font-size: 11px; text-align: right; padding: 6px 5px; border-bottom: 1px solid #5A0817; white-space: normal; line-height: 1.35; vertical-align: bottom; }
.wrap td { padding: 9px 5px; border-bottom: 1px solid #3A060E; color: #FAF4F1; white-space: nowrap; }
.wrap tr:active td { background: #3A060E; }
.wrap td.money { font-variant-numeric: tabular-nums; }
.wrap .kv { display: flex; justify-content: space-between; gap: 10px; padding: 8px 2px; border-bottom: 1px solid #3A060E; font-size: 13px; }
.wrap .kv span { color: #C8B8B5; }
.wrap .kv b { color: #FAF4F1; }
.wrap .back { display: inline-block; margin-top: 10px; color: #D4AF37; font-size: 13px; text-decoration: none; }
@media (max-width: 470px) {
  .wrap .narrow { display: none; }
  .wrap table { font-size: 11px; }
  .wrap th, .wrap td { padding: 7px 3px; }
  .wrap td[dir=rtl] { white-space: normal; }
}
/* على اللابتوب الصفحات دي كانت بتفضل عمود 430 بكسل والأعمدة تتقطع — بتوسع لمقاس مقروء */
@media (min-width: 820px) {
  .wrap { max-width: 780px; }
  .wrap .filters { grid-template-columns: repeat(3, 1fr); }
  .wrap .filters select, .wrap .filters input[type=search] { grid-column: span 1; }
  .wrap .filters button { grid-column: span 1; }
}
`;

const shell = (title, body, script = '') => `<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<meta name="theme-color" content="#2A040B">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="ميزان">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" sizes="180x180" href="/icon-180.png">
<link rel="icon" type="image/png" sizes="180x180" href="/icon-180.png">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body>${body}${script ? `<script>${script}</script>` : ''}</body>
</html>`;


// ================= الاشتراكات والمدفوعات (lib/billing.js) =================
// مفاتيح الكتالوج كلها: بتتحوّل للواجهة عشان أزرار الشاشات تعرف البند المقفول في الترخيص
// وتقول رسالة الترقية بدل رسالة «لسه مش متاحة».
const LICENCE_CATALOG_KEYS = require('../license_catalog.json').items.map(it => String(it.key));
const licenceAdmin = require('../lib/licence-admin');
// طلبات تجديد الترخيص: مسار مستقل عن بوابة الترخيص (العميل المقفول لازم يقدر يطلب ويصدّر بياناته).
const renewal = require('../lib/renewal').create({ redis });
const paymob = require('../lib/paymob').create({});
const activationSigner = require('../lib/activation-signer');

/** هل الطلب جايب رمز الإدارة الصح؟ (نفس ADMIN_TOKEN بتاع لوحة المطوّر) */
function adminTokenOk(req) {
    const expected = String(process.env.ADMIN_TOKEN || '');
    if (!expected) return false;
    // الرمز بييجي Bearer من لوحة المطوّر، أو X-Admin-Token من تبويب الإدارة جوه /account
    // (لأن Authorization هناك محجوز لجلسة الحساب).
    const fromBearer = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
    const fromHeader = String(req.headers['x-admin-token'] || '');
    const got = fromBearer || fromHeader;
    if (!got || got.length !== expected.length) return false;
    try {
        return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
    } catch (err) {
        return false;
    }
}

/**
 * سطر في السجل العام (نفس قائمة 'audit' اللي لوحة المطوّر بتعرضها).
 * بيتكتب من هنا للأحداث اللي مش جوه وحدة الفواتير: إيقاف/تشغيل ترخيص وتنبيهات التلاعب.
 */
async function pushAudit(actor, action, target, detail) {
    try {
        await redis.lpush('audit', { at: new Date().toISOString(), actor: String(actor || 'admin'), action: String(action || ''), target: String(target || ''), detail: String(detail || '') });
        await redis.ltrim('audit', 0, 499);
    } catch (err) {
        // السجل مش بوابة؛ فشل الكتابة ما يوقفش العملية.
    }
}

const billing = require('../lib/billing').create({
    redis, sendJson, sendHtml, readJson, hashPassword, esc, shell, rateLimit, normalizePhone, sendWhatsApp, waEnabled,
    // صفحة /account بتعرض تراخيص الوكالة (كمبيوتر/موبايل) — الوحدة نفسها بتتعمل تحت، فالمرجع بيتقرأ وقت الطلب.
    licencesOf: key => licensing.devicesOf(key),
    // تبويب الإدارة في /account: نفس سلطة لوحة المطوّر، من هيدر X-Admin-Token.
    isAdminRequest: req => {
        const expected = String(process.env.ADMIN_TOKEN || '');
        const got = String((req && req.headers && req.headers['x-admin-token']) || '');
        if (!expected || !got || got.length !== expected.length) return false;
        try {
            return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
        } catch (err) {
            return false;
        }
    }
});
const { gateAgency, payRequired, redirect } = billing;
const syncLib = require('../lib/sync');
const liveSync = syncLib.create({ redis, sendJson, readJson, requireKnownAgencyKey });
// دمج لقطة جزئية في اللقطة الموجودة (الرفع التفاضلي بمؤشر Id) — نفس الدالة اللي بتستخدمها أحداث المزامنة.
const mergeSnapshotArrays = syncLib.mergeSnapshotArrays;
// قناة أوامر الهاتف عبر السحابة: الهاتف يبعت الأمر، الكمبيوتر ينفّذه بنفس قواعده، والنتيجة ترجع للهاتف.
// محرك واحد بس بيرحّل القيود (الديسكتوب) — السحابة ناقل موثوق، مش محاسب تاني.
// سجل الأجهزة المقترنة على السحابة: الهاتف بيعلن نفسه، والكمبيوتر بيقرا القايمة وبيغيّر حالة الجهاز
// (فصل/تعطيل/إعادة اقتران). تغيير الحالة محمي بتوكن جهاز الكمبيوتر لا بكود الوكالة (الهاتف معاه الكود).
// الربط دائري بين الوحدتين (المصادقة من opsrelay، والحالة من السجل) فبيتحل بمرجع مؤجّل.
let desktopDeviceVerifier = () => false;
const pairedDevices = require('../lib/devices').create({
    redis, sendJson, readJson, requireKnownAgencyKey,
    isDesktopDevice: (token, key) => desktopDeviceVerifier(token, key),
    log: e => console.error('devices', e)
});
const opsRelay = require('../lib/opsrelay').create({
    redis, sendJson, readJson, requireKnownAgencyKey,
    secret: SESSION_SECRET,
    verifyPassword: verifyDesktopPassword,
    log: e => console.error('opsrelay', e),

    // بند الترخيص على الأمر نفسه: نفس قاعدة /api/web/ops بالحرف (ACTION_PERM)، بس لجدول
    // أوامر الهاتف (lib/op-perm.js). قبل كده مسار الهاتف كان بيفحص الباقة كلها بس، فالامر
    // اللي بنده مقفول كان يتطابور ويتنفّذ على الكمبيوتر.
    licenceGuard: async (agencyKey, list) => {
        const denied = await opsLicenceDenied(agencyKey, list);
        return denied ? { status: 403, body: licensing.lockedPayload([denied]) } : null;
    },
    // الجهاز المفصول أو المعطّل ما بيدخلش طابور الأوامر أصلاً.
    deviceState: (key, deviceId) => pairedDevices.getState(key, deviceId)
});
desktopDeviceVerifier = (token, key) => Boolean(opsRelay.verifyDeviceToken(token, key));
const webops = require('../lib/webops');
// أرشيف الطباعة على السحابة: رفع موقّت من الكمبيوتر، فهرس في Redis، وعرض بجلسة مستخدم.
const archive = require('../lib/archive').create({
    redis, sendJson, readJson, requireKnownAgencyKey, verifySession, sessionTokenFromRequest,
    env: {
        BLOB_READ_WRITE_TOKEN: process.env.BLOB_READ_WRITE_TOKEN
    }
});
// النسخة الاحتياطية الكاملة المشفّرة على السحابة (lib/backups.js): السيرفر بيخزّن بايتات مشفّرة بس.
const backups = require('../lib/backups').create({
    redis, sendJson, readJson, requireKnownAgencyKey,
    env: {
        BLOB_READ_WRITE_TOKEN: process.env.BLOB_READ_WRITE_TOKEN
    }
});
// باقات الترخيص: السيرفر بيتحقق من توقيع المفتاح ويحفظ الباقة، وبعدها بيرفض أي طلب
// من باقة أقل. المفتاح العام بيتقرا من license_public.xml جنب السيرفر (نفس البصمة المثبتة).
// شروط الاستخدام: نص واحد (terms_ar.txt) للكمبيوتر والويب والموبايل، وقبول مرة واحدة لكل وكالة.
const terms = require('../lib/terms').create({ redis });
const licensingModule = require('../lib/licensing');
const parseLicense = licensingModule.parseLicense;
const licensing = licensingModule.create({
    redis,
    sendHtml,
    agencyKeyOf: (req, query) => {
        const fromQuery = String((query && query.key) || '').trim();
        if (fromQuery) return fromQuery;
        const fromHeader = String(req.headers['x-api-key'] || req.headers['x-agency-key'] || '').trim();
        if (fromHeader) return fromHeader;
        const token = sessionTokenFromRequest(req);
        return token ? String(sessionAgencyKey(token) || '').trim() : '';
    }
});
const { iconPng } = require('../lib/icon');
// بند الترخيص لكل أمر جاي من الهاتف: نفس مفاتيح الكتالوج اللي الكمبيوتر والويب بيقفلوا بيها.
const opPerm = require('../lib/op-perm');

/**
 * أول بند مقفول في أوامر دفعة واحدة، أو null. القناع بيتقرا مرة واحدة للدفعة كلها.
 * وكالة مش مسجّلة = مفيش قناع = كله مفتوح (نفس قاعدة licensing.allows).
 */
async function opsLicenceDenied(agencyKey, list) {
    const key = String(agencyKey || '').trim();
    if (!key) return null;
    const perm = await licensing.getPerm(key);
    const mask = licensing.decodeMask(perm);
    const denied = opPerm.firstDenied(list, k => licensing.allows(mask, k));
    return denied ? denied.key : null;
}
// قاعدة «الفواتير الصفرية بس» للكتابة من الموبايل والويب.
const zeroInvoice = require('../lib/zero-invoice');
const writeGate = require('../lib/write-gate');

// ===== بوابة الويب على قناة الأوامر =====
//
// المشكلة اللي بيحلها الجزء ده: بوابة الويب كانت بتكتب في طابور تاني (orders_queue) بمحتوى خاص بيها،
// يعني مسار كتابة موازي للهاتف، بيتنفّذ على الكمبيوتر بكود تاني وبتأكيدات تانية.
//
// الحل: نفس قناة الأوامر بالحرف. زر الويب بيتترجم لأمر موجود (lib/webops)، الأمر بيتحفظ في نفس
// الطابور (opsq) بنفس OpId ومنع التكرار، والكمبيوتر بينفّذه بنفس Parity3_OpHandler وبنفس صلاحيات
// المستخدم الحقيقي ونفس دوال DbManager. السيرفر ما بيحسبش مبلغ وما بيرحّلش قيد.
const OPS_TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 30;

// توكن أوامر الويب = نفس توكن أوامر الهاتف (نفس التوقيع، نفس النوع t='ops'، نفس مدة الصلاحية)،
// فالسحابة بتتحقق منه بنفس الدالة، والكمبيوتر بياخد منه رقم المستخدم زي ما بياخده من الهاتف.
// من غير رقم مستخدم حقيقي من مستخدمي الوكالة المزامنين ما بنصدرش توكن: الأمر كان هيترفض على الكمبيوتر.
function opsTokenFor(agencyKey, userId, username) {
    const id = Number(userId) || 0;
    if (!id) return null;
    return opsRelay.signToken({ t: 'ops', k: agencyKey, u: id, n: String(username || ''), exp: Date.now() + OPS_TOKEN_TTL_MS });
}

function opsUserIdOf(user) {
    if (!user) return 0;
    return Number(user.Id !== undefined ? user.Id : user.id) || 0;
}

// preBody: البوابة اللي قبلها بتكون قرأت الجسم خلاص (القراءة بتستهلك الطلب)،
// فبنمرره هنا بدل ما نقراه تاني ونلاقيه فاضي — ده كان بيمنع أي كتابة ويب ناجحة.
async function handleWebOps(req, res, preBody) {
    let b = preBody || {};
    if (!preBody) {
        try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }
    }

    const agency_key = String(b.agency_key || b.key || '').trim();
    if (!agency_key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
    if (!(await gateAgency(agency_key)).ok) return payRequired(res, agency_key);
    if (!(await requireKnownAgencyKey(agency_key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });

    // الباقة: القرار على السيرفر — الويب والمزامنة من الباقة ٢، الموبايل من الكامل.
    const deniedPerm = await licensing.deniedFor(agency_key, ["Feature_Web"]);
    if (deniedPerm.length) {
        return sendJson(res, 403, licensing.lockedPayload(deniedPerm));
    }

    // توكن الأوامر مطلوب: جلسة الويب لوحدها ما بقتش تكتب.
    const opsToken = opsRelay.verifyToken(req.headers['x-ops-token'], agency_key);
    if (!opsToken) {
        return sendJson(res, 401, {
            success: false,
            code: 'ops_token_required',
            message: 'جلسة الأوامر غير صالحة أو منتهية. سجّل الدخول من جديد.'
        });
    }

    const session = verifySession(b.token, agency_key);
    if (!session) {
        return sendJson(res, 401, { success: false, code: 'session_required', message: 'الجلسة منتهية أو غير موجودة. سجّل الدخول من جديد قبل تنفيذ أي عملية.' });
    }

    // توكن الأوامر لازم يكون لنفس صاحب الجلسة: ما ينفعش جلسة موظف تحمل توكن أوامر موظف تاني.
    if (String(session.u || '').trim().toLowerCase() !== String(opsToken.n || '').trim().toLowerCase()) {
        return sendJson(res, 401, { success: false, code: 'ops_token_required', message: 'جلسة الأوامر لا تخص المستخدم المسجّل. سجّل الدخول من جديد.' });
    }

    const action_type = String(b.action_type || '').trim();
    if (!action_type) return sendJson(res, 400, { success: false, message: 'نوع العملية مطلوب.' });

    // نفس فحص الصلاحيات اللي كان على /api/web/create-action، قبل أي أمر.
    if (!checkGranularPermission(session, action_type)) {
        return sendJson(res, 403, { success: false, message: 'ليس لديك صلاحية لتنفيذ هذه العملية. سجّل الدخول بحساب مدير.' });
    }

    // الترخيص ∩ صلاحية المستخدم (نفس الدالة اللي في بوابة الكتابة).
    const deniedAction = await licenceDeniedForAction(agency_key, action_type);
    if (deniedAction.length) {
        return sendJson(res, 403, licensing.lockedPayload(deniedAction));
    }

    const mapped = webops.mapAction(action_type, b.data || {});
    if (mapped.error) return sendJson(res, 400, { success: false, message: mapped.error.message });

    // OpId = client_id اللي الشاشة ولّدته: نفس العملية المعلّقة على الجهاز بتتبعت بنفس المعرّف،
    // فالكمبيوتر بيعتبرها مرة واحدة حتى لو الإنترنت قطع والرسالة اتعادت.
    const opId = String(b.client_id || '').trim().slice(0, 80) ||
        ('WEB-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex'));

    const queued = await opsRelay.enqueueOps(
        agency_key,
        [{ opId, opType: mapped.opType, payload: mapped.payload, createdBy: session.n }],
        Number(opsToken.u) || 0
    );
    if (queued.overflow) return sendJson(res, 429, { success: false, message: 'طابور الأوامر ممتلئ، حاول بعد قليل.' });

    try {
        const logKey = `activity:${agency_key}`;
        await redis.lpush(logKey, {
            ts: new Date().toISOString(), user: session.n || 'مستخدم', type: action_type,
            summary: summarizeAction(action_type, b.data || {}), order: opId, op: mapped.opType
        });
        await redis.ltrim(logKey, 0, 299);
        await redis.expire(logKey, 60 * 60 * 24 * 90);
    } catch (e) { console.error('activity log failed', e); }

    const status = await opsRelay.statusOf(agency_key);

    // ===== أوامر القراءة (تقارير): مفيش «تم» من غير نتيجة =====
    // التقرير ما بيتحسبش على السيرفر. لو الكمبيوتر ما ردّش في المهلة، بنقول «مش متاح دلوقتي» صريح
    // بدل ما نعرض مجموع صفوف مزامنة ناقص على إنه تقرير كامل.
    if (READ_OPS.has(mapped.opType)) {
        const waitMs = Number(process.env.REPORT_WAIT_MS) || 2500;
        const deadline = Date.now() + waitMs;
        let hit = (queued.results || []).find(r => r && r.status && r.status !== 'pending') || null;
        while (!hit && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 200));
            const got = await opsRelay.readResults(agency_key, [opId]);
            hit = (got || []).find(r => r && r.status && r.status !== 'pending') || null;
        }
        if (!hit) {
            return sendJson(res, 200, {
                success: false,
                code: 'desktop_unavailable',
                op_id: opId,
                op_type: mapped.opType,
                desktop_online: status.desktop_online,
                last_pull_at: status.last_pull_at,
                message: 'التقرير مش متاح دلوقتي: الكمبيوتر غير متصل أو ما ردّش. الأرقام المعروضة على الويب مجموع جزئي لصفوف المزامنة، مش تقرير الفترة.'
            });
        }
        if (hit.status === 'rejected') {
            return sendJson(res, 200, {
                success: false,
                code: 'report_rejected',
                op_id: opId,
                op_type: mapped.opType,
                message: hit.message || 'الكمبيوتر رفض التقرير.'
            });
        }
        return sendJson(res, 200, {
            success: true,
            op_id: opId,
            op_type: mapped.opType,
            authoritative: true,
            source: 'desktop',
            data: hit.data === undefined ? null : hit.data,
            message: hit.message || ''
        });
    }

    return sendJson(res, 200, {
        success: true,
        op_id: opId,
        op_type: mapped.opType,
        accepted: queued.accepted,
        duplicates: queued.duplicates,
        results: queued.results,
        duplicate: !queued.accepted.length && !queued.results.length,
        desktop_online: status.desktop_online,
        last_pull_at: status.last_pull_at,
        message: queued.accepted.length
            ? 'الأمر اتسجّل، والكمبيوتر هينفّذه. النتيجة تظهر لما البرنامج يشتغل.'
            : (queued.results.length ? 'الأمر اتنفّذ قبل كده والنتيجة محفوظة.' : 'الأمر موجود بالفعل في الطابور.')
    });
}

// الكتابة من الويب مقفولة افتراضياً (قرار صاحب العمل: الموقع عرض فقط).
// الاختبارات بتفتحها بـWEB_WRITES_ENABLED=1 لما تختبر منطق الطابور نفسه.
const WEB_WRITES_ENABLED = String(process.env.WEB_WRITES_ENABLED || '') === '1';

module.exports = async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-api-key, x-agency-key, x-ops-token, Authorization');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');

    if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        return res.end();
    }

    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;
    const query = Object.fromEntries(parsedUrl.searchParams);

    try {
        // بوابة الباقة: بتشتغل قبل أي مسار محكوم، وبتقرا كود الوكالة من الرابط/الهيدر/الجلسة.
        if (await licensing.gate(req, res, pathname, query, sendJson)) return;

        // تبويب «اشتراكات الكمبيوتر» جوه لوحة المطوّر: بياناته من هنا. الرمز هو ADMIN_TOKEN نفسه،
        // وأي حساب عميل بيترفض.
        if (pathname === '/api/admin/licences' && req.method === 'GET') {
            if (!adminTokenOk(req)) {
                return sendJson(res, 401, { success: false, message: 'unauthorized' });
            }

            return sendJson(res, 200, await licenceAdmin.snapshot(redis));
        }

        // طلبات التجديد في تبويب «طلبات الدفع». نفس رمز الإدارة.
        if (pathname === '/api/admin/renewals' && req.method === 'GET') {
            if (!adminTokenOk(req)) {
                return sendJson(res, 401, { success: false, message: 'unauthorized' });
            }

            const items = await renewal.list(200);
            const out = [];
            for (const it of items) {
                const rec = Object.assign({}, it);
                const img = await renewal.receiptOf(it.id);
                rec.has_receipt = !!img;
                if (img) rec.receipt = 'data:' + img.mime + ';base64,' + img.data;
                out.push(rec);
            }

            return sendJson(res, 200, {
                success: true,
                count: out.length,
                items: out,
                support: { phone: renewal.SUPPORT_PHONE, whatsapp: renewal.SUPPORT_WHATSAPP_URL }
            });
        }

        // قرار على طلب تجديد: تفعيل (بيرجّع الترخيص شغال على السيرفر) أو رفض.
        if (pathname === '/api/admin/renewals/decide' && req.method === 'POST') {
            if (!adminTokenOk(req)) {
                return sendJson(res, 401, { success: false, message: 'unauthorized' });
            }

            let db = {};
            try { db = await readJson(req); } catch (err) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }
            const id = String(db.id || '').trim();
            const action = String(db.action || '').trim();
            if (!id || (action !== 'approve' && action !== 'reject')) {
                return sendJson(res, 400, { success: false, message: 'لازم رقم الطلب وقرار (approve/reject).' });
            }

            const decided = await renewal.decide(id, action, 'admin', db.reason);
            if (!decided.ok) return sendJson(res, 404, { success: false, message: decided.message });

            // التفعيل بيرجّع الترخيص شغال على السيرفر فورًا (الويب والموبايل). الكمبيوتر محتاج مفتاح
            // جديد من أداة الترخيص لأن تاريخ الانتهاء موقّع جوه المفتاح نفسه.
            let extended = null;
            if (action === 'approve') {
                await licensing.setDisabled(decided.request.agency_key, false, 'admin');

                // التجديد بالمدة: المدة اللي المطور بيحددها بتتضاف على المتبقي (قرار ١٩ ديسمبر).
                // لو ما حددهاش، بنستخدم اللي في الطلب، وإلا ١٢ شهر.
                const months = Math.max(1, Number(db.months || decided.request.months || 12) || 12);
                extended = await licensing.extendActivation(decided.request.agency_key, months);
                await pushAudit('admin', 'licence_extend', decided.request.agency_key,
                    'تجديد ' + months + ' شهر — الانتهاء الجديد: ' + extended.expiry);
            }

            await pushAudit('admin', action === 'approve' ? 'renewal_approve' : 'renewal_reject', decided.request.agency_key,
                (decided.request.agency_name || '') + ' — الطلب ' + id + (db.reason ? ' — ' + db.reason : ''));
            return sendJson(res, 200, { success: true, request: decided.request, activation: extended });
        }

        // مبلغ التجديد لوكالة (من لوحة المطوّر).
        if (pathname === '/api/admin/renewals/price' && req.method === 'POST') {
            if (!adminTokenOk(req)) {
                return sendJson(res, 401, { success: false, message: 'unauthorized' });
            }

            let pb = {};
            try { pb = await readJson(req); } catch (err) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }
            const agency_key = String(pb.agency_key || '').trim();
            if (!agency_key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
            const amount = await renewal.setPrice(agency_key, pb.amount);
            await pushAudit('admin', 'renewal_price', agency_key, 'المبلغ: ' + amount);
            return sendJson(res, 200, { success: true, agency_key, amount });
        }

        // إيقاف/تشغيل ترخيص وكالة من تبويب «اشتراكات الكمبيوتر». نفس رمز الإدارة.
        if (pathname === '/api/admin/licences/state' && req.method === 'POST') {
            if (!adminTokenOk(req)) {
                return sendJson(res, 401, { success: false, message: 'unauthorized' });
            }

            let sb = {};
            try { sb = await readJson(req); } catch (err) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }
            const agency_key = String(sb.agency_key || sb.key || '').trim();
            const disabled = sb.disabled === true || sb.disabled === 'true';
            if (!agency_key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف.' });
            }

            const by = String(sb.by || 'admin').slice(0, 80);
            const rec = await licensing.setDisabled(agency_key, disabled, by);
            await pushAudit('admin', disabled ? 'licence_disable' : 'licence_enable', agency_key,
                (disabled ? 'إيقاف ترخيص' : 'تشغيل ترخيص') + ' — ' + by);
            return sendJson(res, 200, { success: true, agency_key, disabled: rec.disabled, by: rec.by, at: rec.at });
        }

        // إيقاف/تشغيل جهاز بعينه من تبويب الإدارة. نفس رمز الإدارة.
        // الإيقاف بيتنفّذ عند تسجيل الترخيص (register) لأن ده المكان الوحيد اللي السيرفر بيعرف فيه
        // الجهاز بالظبط؛ الجلسات المفتوحة بتقفل أول ما الجهاز يسجّل/يتحقق تاني.
        if (pathname === '/api/admin/licences/device' && req.method === 'POST') {
            if (!adminTokenOk(req)) {
                return sendJson(res, 401, { success: false, message: 'unauthorized' });
            }

            let db = {};
            try { db = await readJson(req); } catch (err) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }
            const agency_key = String(db.agency_key || '').trim();
            const machine_id = String(db.machine_id || '').trim();
            const disabled = db.disabled === true || db.disabled === 'true';
            if (!agency_key || !machine_id) {
                return sendJson(res, 400, { success: false, message: 'كود الوكالة وكود الجهاز مطلوبين.' });
            }
            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف.' });
            }

            const by = String(db.by || 'admin').slice(0, 80);
            const rec = await licensing.setDeviceDisabled(agency_key, machine_id, disabled, by);
            await pushAudit('admin', disabled ? 'device_disable' : 'device_enable', agency_key,
                (disabled ? 'إيقاف جهاز ' : 'تشغيل جهاز ') + machine_id + ' — ' + by);
            return sendJson(res, 200, { success: true, agency_key, machine_id, disabled: rec.disabled, by: rec.by, at: rec.at });
        }

        // دفع صلاحيات وكالة من أداة الترخيص: بيتبعت كود الجهاز (أو أكتر) والقناع الجديد،
        // والسيرفر بيلاقي الوكالة من سجل الأجهزة ويكتب القناع للأمام بس. الأجهزة المتصلة
        // بتاخده من /api/license/perm، واللي بره النت بتاخده أول ما تتصل.
        if (pathname === '/api/admin/licences/perm' && req.method === 'POST') {
            if (!adminTokenOk(req)) {
                return sendJson(res, 401, { success: false, message: 'unauthorized' });
            }

            let pb = {};
            try { pb = await readJson(req); } catch (err) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }
            const perm = String(pb.perm == null ? '' : pb.perm);
            const issued = String(pb.issued || '').trim() || cairoToday();
            const by = String(pb.by || 'keygen').slice(0, 80);

            // تاريخ الإصدار بيتحكم في «الأمام بس»: تاريخ في المستقبل البعيد بيفضل يسبق كل مفتاح
            // حقيقي للأبد، فما بعدها أي تحديث صلاحيات يتقبل. التحقق هنا مش تشديد زيادة —
            // الكتابة للأمام بس ليها معنى واحد لو التاريخ نفسه معقول.
            if (!/^\d{4}-\d{2}-\d{2}$/.test(issued)) {
                return sendJson(res, 400, { success: false, message: 'تاريخ الإصدار لازم يكون بصيغة YYYY-MM-DD.' });
            }
            const issuedMs = Date.parse(issued + 'T00:00:00Z');
            if (!Number.isFinite(issuedMs)) {
                return sendJson(res, 400, { success: false, message: 'تاريخ الإصدار غير صالح.' });
            }
            // يوم زيادة كحد أقصى (فارق التوقيت بين جهاز صاحب البرنامج والسيرفر).
            if (issuedMs > Date.now() + 24 * 60 * 60 * 1000) {
                return sendJson(res, 400, {
                    success: false,
                    code: 'issued_in_future',
                    message: 'تاريخ إصدار الصلاحيات في المستقبل — مرفوض. صلّح ساعة الجهاز اللي بيبعت الصلاحيات.'
                });
            }

            // القناع نص base64url بس (الكتالوج ١٩١ بند = ٢٤ بايت): أي حاجة تانية = طلب غلط.
            const permRaw = perm.trim();
            if (permRaw && !/^[A-Za-z0-9_-]{1,128}$/.test(permRaw)) {
                return sendJson(res, 400, { success: false, code: 'bad_perm', message: 'قناع الصلاحيات غير صالح.' });
            }
            const machineIds = Array.isArray(pb.machine_ids)
                ? pb.machine_ids.map(x => String(x || '').trim()).filter(Boolean)
                : [];
            if (!machineIds.length) {
                return sendJson(res, 400, { success: false, message: 'لازم كود جهاز واحد على الأقل.' });
            }

            // الوكالة بتتجاب من سجل الجهاز نفسه (license_device:<agency>:<machine>) — عشان
            // أداة الترخيص ما تحتاجش كود الوكالة من العميل.
            let deviceKeys = [];
            try { deviceKeys = (await redis.keys('license_device:*')) || []; } catch (err) { deviceKeys = []; }

            const agencies = new Map();
            for (const machine of machineIds) {
                let found = '';
                for (const k of deviceKeys) {
                    const rest = String(k).slice('license_device:'.length);
                    const at = rest.lastIndexOf(':');
                    if (at <= 0) continue;
                    if (rest.slice(at + 1).toLowerCase() === machine.toLowerCase()) {
                        found = rest.slice(0, at);
                        break;
                    }
                }
                if (!found) continue;
                if (!agencies.has(found)) agencies.set(found, []);
                agencies.get(found).push(machine);
            }

            if (!agencies.size) {
                return sendJson(res, 404, {
                    success: false,
                    code: 'device_not_registered',
                    message: 'مفيش وكالة مسجّلة بالأكواد دي. الجهاز لازم يكون سجّل ترخيصه على السيرفر مرة واحدة الأول.'
                });
            }

            const results = [];
            for (const [agency_key, machines] of agencies.entries()) {
                const rec = await licensing.setPermForward(agency_key, perm, issued, by);
                if (rec.changed) {
                    try {
                        const info = await redis.get(`license_info:${agency_key}`);
                        if (info) {
                            info.perm = perm;
                            await redis.set(`license_info:${agency_key}`, info);
                        }
                    } catch (err) {
                        // العرض في صفحة المطوّر بس.
                    }
                }

                await pushAudit('admin', rec.changed ? 'licence_perm' : 'licence_perm_skipped', agency_key,
                    (rec.changed ? 'صلاحيات جديدة' : 'مفتاح أقدم — مرفوض') + ' — ' + issued + ' — ' + machines.join(', '));
                results.push({ agency_key, machine_ids: machines, changed: rec.changed, perm: rec.perm, issued: rec.issued });
            }

            return sendJson(res, 200, { success: true, perm, issued, results });
        }

        if (await billing.handle(req, res, pathname, query)) return;
        if (await liveSync.handle(req, res, pathname, query)) return;
        if (await opsRelay.handle(req, res, pathname, query)) return;
        if (await pairedDevices.handle(req, res, pathname, query)) return;

        if (pathname === '/' || pathname === '') {
            return sendHtml(res, 200, shell('خادم ميزان السحابي', `
                <div class="box" style="text-align:center">
                    <h2>🚀 خادم ميزان السحابي الموحد</h2>
                    <p style="color:#C8B8B5;">إدارة ومتابعة ومزامنة كافة عمليات الوكالة لحظة بلحظة مع أجهزة الكمبيوتر والموازين.</p>
                    <a class="btn" href="/login">🔑 تسجيل الدخول السحابي</a>
                    <a class="btn small" href="/register">📝 إنشاء حساب وكالة جديد</a>
                </div>`));
        }

        // مسار استعراض الفاتورة الإلكترونية عبر مسح كود الـ QR
        if (pathname === '/invoice' || pathname === '/api/invoice') {
            const invNo = String(query.id || query.inv || '').trim();
            const key = String(query.key || '').trim();

            // مفتاح الوكالة إلزامي. قبل كده الطلب بلا مفتاح كان بيلف على أول 20 وكالة في Redis
            // ويرجّع فاتورة وكالة تانية بنفس الرقم: أسماء العملاء والأصناف والأوزان والأسعار والإجماليات كلها.
            // أي كود QR قديم مطبوع بلا مفتاح هيبقى لازم يتعاد طبعه بالمفتاح.
            if (!key || !(await requireKnownAgencyKey(key))) {
                return sendHtml(res, 403, shell('رابط فاتورة غير صالح', `
                    <div class="box" style="text-align:center;">
                        <h2>⚠️ رابط الفاتورة ناقص أو غير صحيح</h2>
                        <p style="color:#C8B8B5;">رابط الفاتورة لازم يحتوي على مفتاح الوكالة. امسح الكود من الفاتورة المطبوعة
                        بعد تحديث البرنامج، أو افتح الفاتورة من داخل البرنامج.</p>
                    </div>`));
            }

            const targetAgencyData = await redis.get(`agency:${key}`);

            const sales = targetAgencyData && Array.isArray(targetAgencyData.recent_sales)
                ? targetAgencyData.recent_sales.filter(s => String(s.InvoiceNo || s.invoiceNo) === invNo)
                : [];

            if (!sales || sales.length === 0) {
                return sendHtml(res, 404, shell('فاتورة غير موجودة', `
                    <div class="box" style="text-align:center;">
                        <h2>⚠️ لم يتم العثور على الفاتورة</h2>
                        <p style="color:#C8B8B5;">رقم الفاتورة المطلوبة [${esc(invNo)}] غير مسجل في السيرفر السحابي أو تم أرشفته.</p>
                    </div>`));
            }

            const first = sales[0];
            const totalVal = sales.reduce((acc, x) => acc + Number(x.Value || x.value || 0), 0);
            const paidVal = Number(first.PaidAmount || first.paidAmount || 0);
            const remVal = Math.max(0, totalVal - paidVal);

            return sendHtml(res, 200, `<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
<meta charset="UTF-8"><title>فاتورة إلكترونية معتمدة #${esc(invNo)}</title>
<style>
body { font-family: Tahoma, Cairo, sans-serif; background: #FAF4F1; padding: 20px; color: #1E1E1E; direction: rtl; }
.card { background: #FFF; max-width: 480px; margin: auto; padding: 24px; border-radius: 12px; border: 1.5px solid #5A0817; box-shadow: 0 8px 24px rgba(0,0,0,0.1); }
h2 { color: #5A0817; text-align: center; margin-top: 0; }
table { width: 100%; border-collapse: collapse; margin-top: 15px; }
th, td { padding: 8px; border-bottom: 1px solid #DDD; text-align: right; font-size: 13px; }
th { background: #5A0817; color: white; }
.tot { font-size: 17px; font-weight: bold; color: #0D7857; margin-top: 12px; text-align: left; }
</style>
</head>
<body>
<div class="card">
    <h2>🏢 ${esc(targetAgencyData.agency_name || "وكالة ميزان")}</h2>
    <div style="text-align:center;font-weight:bold;color:#5A0817;">📄 فاتورة مبيعات إلكترونية معتمدة #${esc(invNo)}</div>
    <div style="font-size:12px;color:#666;text-align:center;margin-bottom:10px;">التاريخ: ${esc(first.Date || first.date)} | العميل: <b>${esc(first.Customer || first.customer)}</b></div>
    <table>
        <thead><tr><th>الصنف</th><th>العدد</th><th>الوزن</th><th>السعر</th><th>الإجمالي</th></tr></thead>
        <tbody>
            ${sales.map(s => `<tr>
                <td><b>${esc(s.Item || s.item)}</b></td>
                <td>${Number(s.Qty || s.qty || 0).toLocaleString()} ق</td>
                <td>${Number(s.Weight || s.weight || 0).toLocaleString()} ك</td>
                <td>${Number(s.Price || s.price || 0).toLocaleString()} ج</td>
                <td>${Number(s.Value || s.value || 0).toLocaleString()} ج</td>
            </tr>`).join('')}
        </tbody>
    </table>
    <div class="tot">المجموع الكلي: ${totalVal.toLocaleString()} جنيه</div>
    <div style="margin-top:6px;font-size:13px;display:flex;justify-content:space-between;">
        <span>المدفوع: ${paidVal.toLocaleString()} ج</span>
        <span style="color:#DC2626;font-weight:bold;">المتبقي: ${remVal.toLocaleString()} ج</span>
    </div>
    <div style="margin-top:15px;text-align:center;font-size:11px;color:#888;border-top:1px dashed #CCC;padding-top:10px;">
        ⚖️ منظومة ميزان السحابية لإدارة ومحاسبة الوكالات والأسواق
    </div>
</div>
</body></html>`);
        }

        if (pathname === '/register' && req.method === 'GET') {
            const needCode = !!process.env.REGISTER_CODE;
            const em = emailEnabled(), wa = waEnabled();
            return sendHtml(res, 200, shell('إنشاء حساب وكالة جديد | ميزان', `
                <div class="box">
                    <h2>📝 إنشاء حساب وكالة جديد</h2>
                    <form id="f" autocomplete="off">
                        <label>البريد الإلكتروني</label>
                        <input type="email" name="email" required />
                        <label>اسم الوكالة</label>
                        <input type="text" name="agency_name" maxlength="60" required />
                        <label>اسم المستخدم الرئيسي</label>
                        <input type="text" name="username" pattern="[A-Za-z0-9_]{3,30}" minlength="3" maxlength="30" required />
                        <label>كلمة المرور (8 أحرف على الأقل)</label>
                        <input type="password" name="password" minlength="8" required />
                        <label>تأكيد كلمة المرور</label>
                        <input type="password" name="password2" minlength="8" required />
                        <label>استلام كود التحقق عن طريق</label>
                        <div>
                            ${em ? `<label class="radio"><input type="radio" name="channel" value="email" checked />البريد الإلكتروني</label>` : ''}
                            ${wa ? `<label class="radio"><input type="radio" name="channel" value="whatsapp" ${em ? '' : 'checked'} />واتساب</label>` : ''}
                        </div>
                        <div id="phoneBox" style="display:none">
                            <label>رقم الواتساب (مثال: 01012345678)</label>
                            <input type="tel" name="phone" />
                        </div>
                        ${needCode ? `<label>كود التسجيل</label><input type="text" name="register_code" required />` : ''}
                        <button type="submit">إنشاء الحساب وإرسال الكود</button>
                        <div class="msg" id="msg"></div>
                    </form>
                    <a class="btn small" href="/login">لديك حساب؟ سجّل الدخول</a>
                </div>`, `
                var f=document.getElementById('f'),msg=document.getElementById('msg');
                function sync(){
                  var w=f.querySelector('input[name=channel]:checked');
                  var isW=!!w&&w.value==='whatsapp';
                  document.getElementById('phoneBox').style.display=isW?'block':'none';
                  if(f.phone) f.phone.required=isW;
                }
                f.addEventListener('change',sync);sync();
                f.addEventListener('submit',function(e){
                  e.preventDefault();
                  msg.textContent='';
                  var d={};
                  new FormData(f).forEach(function(v,k){d[k]=v;});
                  if(d.password!==d.password2){msg.textContent='كلمتا المرور غير متطابقتين';return;}
                  var btn=f.querySelector('button');btn.disabled=true;
                  fetch('/api/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(d)})
                  .then(function(r){return r.json();})
                  .then(function(j){
                    btn.disabled=false;
                    if(!j.success){msg.textContent=j.message||'حدث خطأ';return;}
                    window.location.href='/verify?u='+encodeURIComponent(j.username)+'&to='+encodeURIComponent(j.sent_to||'');
                  }).catch(function(){btn.disabled=false;msg.textContent='تعذر الاتصال بالسيرفر';});
                });
                `));
        }

        if (pathname === '/api/register' && req.method === 'POST') {
            if (!(await rateLimit(req, 'register', 10))) return sendJson(res, 429, { success: false, message: 'محاولات كثيرة.' });
            let b = await readJson(req);
            const email = String(b.email || '').trim().toLowerCase();
            const agencyName = String(b.agency_name || '').trim();
            const username = String(b.username || '').trim().toLowerCase();
            const password = String(b.password || '');
            const channel = String(b.channel || 'email');

            if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return sendJson(res, 400, { success: false, message: 'البريد غير صحيح.' });
            if (!agencyName || !/^[a-z0-9_]{3,30}$/.test(username) || password.length < 8)
                return sendJson(res, 400, { success: false, message: 'البيانات غير مكتملة.' });

            let phone = channel === 'whatsapp' ? normalizePhone(b.phone) : null;
            const salt = crypto.randomBytes(16).toString('hex');
            const agencyKey = crypto.randomBytes(24).toString('hex');
            const record = {
                email, phone, agency_name: agencyName, username, salt,
                password_hash: await hashPassword(password, salt),
                agency_key: agencyKey, verified: false, verify_channel: channel,
                created_at: new Date().toISOString()
            };

            const userOk = await redis.set(`user:${username}`, record, { nx: true, ex: UNVERIFIED_TTL });
            if (!userOk) return sendJson(res, 409, { success: false, message: 'اسم المستخدم مسجل مسبقاً.' });
            await redis.set(`email:${email}`, username, { nx: true, ex: UNVERIFIED_TTL });

            try { await issueCode(record); }
            catch { await dropAccount(record); return sendJson(res, 502, { success: false, message: 'تعذر إرسال كود التحقق.' }); }

            return sendJson(res, 200, { success: true, need_verify: true, username, sent_to: maskFor(record) });
        }

        if (pathname === '/verify' && req.method === 'GET') {
            return sendHtml(res, 200, shell('تأكيد الحساب | ميزان', `
                <div class="box" id="formBox">
                    <h2>📩 تأكيد تفعيل الحساب</h2>
                    <p class="note" id="info" style="text-align:center">أدخل كود التحقق المكوّن من 6 أرقام.</p>
                    <form id="f">
                        <label>كود التحقق</label>
                        <input type="text" name="code" inputmode="numeric" maxlength="6" pattern="[0-9]{6}" required autocomplete="one-time-code" dir="ltr" style="text-align:center;letter-spacing:6px;font-size:22px" />
                        <button type="submit">تأكيد الحساب</button>
                        <div class="msg" id="msg"></div>
                    </form>
                    <button class="small" type="button" id="resend">🔁 إرسال كود جديد</button>
                </div>
                <div class="box" id="resBox" style="display:none">
                    <h2>✅ تم تفعيل حساب الوكالة بنجاح</h2>
                    <label>الرابط السحابي للوكالة</label>
                    <input type="text" id="link" readonly />
                    <button class="small" type="button" onclick="copyFrom('link')">📋 نسخ الرابط</button>
                    <label>كود ربط الوكالة</label>
                    <input type="text" id="key" readonly />
                    <button class="small" type="button" onclick="copyFrom('key')">📋 نسخ الكود</button>
                    <a class="btn" id="openPortalBtn" href="#">🚀 فتح بوابة الوكالة السحابية</a>
                </div>`, `
                var q=new URLSearchParams(location.search),u=q.get('u')||'';
                var f=document.getElementById('f'),msg=document.getElementById('msg'),info=document.getElementById('info');
                if(q.get('to')){info.textContent='أرسلنا كود التحقق إلى: '+q.get('to');}
                function show(text,ok){msg.style.color=ok?'#7fd6a8':'';msg.textContent=text;}
                f.addEventListener('submit',function(e){
                  e.preventDefault();show('',false);
                  var btn=f.querySelector('button');btn.disabled=true;
                  fetch('/api/verify',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:u,code:f.code.value.trim()})})
                  .then(function(r){return r.json();})
                  .then(function(j){
                    btn.disabled=false;
                    if(!j.success){show(j.message||'حدث خطأ',false);return;}
                    document.getElementById('formBox').style.display='none';
                    document.getElementById('resBox').style.display='block';
                    document.getElementById('link').value=j.link;
                    document.getElementById('key').value=((j.link||'').split('key=')[1]||'');
                    document.getElementById('openPortalBtn').href=j.link;
                  }).catch(function(){btn.disabled=false;show('تعذر الاتصال بالسيرفر',false);});
                });
                function copyFrom(id){var el=document.getElementById(id);el.select();if(navigator.clipboard){navigator.clipboard.writeText(el.value);}}
                `));
        }

        if (pathname === '/api/verify' && req.method === 'POST') {
            let b = await readJson(req);
            const username = String(b.username || '').trim().toLowerCase();
            const code = String(b.code || '').trim();
            const user = await redis.get(`user:${username}`);

            if (!user) return sendJson(res, 404, { success: false, message: 'الحساب غير موجود.' });
            const otp = await redis.get(`otp:${username}`);
            if (!otp || otp.expires < Date.now()) return sendJson(res, 400, { success: false, message: 'انتهت صلاحية الكود.' });

            // العدّاد يُقرأ هنا قبل المقارنة: بعد السقف يُرفض الكود نفسه ولو جاء صحيحاً، ويُطلب كود جديد.
            const otpTries = Number(otp.attempts || 0);
            if (otpTries >= MAX_OTP_ATTEMPTS) {
                return sendJson(res, 429, { success: false, message: 'محاولات كثيرة على هذا الكود. اطلب كود تحقق جديداً.' });
            }

            const given = Buffer.from(otpHash(user.salt, code));
            const real = Buffer.from(otp.hash);
            if (given.length !== real.length || !crypto.timingSafeEqual(given, real)) {
                // كل محاولة خاطئة تُحفظ بعدّادها، والصلاحية تبقى كما هي (لا تُمدَّد بمحاولة خاطئة).
                otp.attempts = otpTries + 1;
                const leftSec = Math.max(1, Math.ceil((otp.expires - Date.now()) / 1000));
                await redis.set(`otp:${username}`, otp, { ex: leftSec });
                return sendJson(res, 400, { success: false, message: 'الكود غير صحيح.' });
            }

            user.verified = true;
            user.verified_at = new Date().toISOString();
            await redis.set(`user:${username}`, user);
            await redis.set(`keyidx:${user.agency_key}`, username);
            await redis.del(`otp:${username}`);

            // التحقق بالكود بيفتح جلسة زي الدخول بكلمة المرور: المسار ده كان بيعرض رابطاً فيه المفتاح فقط،
            // وبوابة /app بقت لا تعمل بلا جلسة، فبدون الكوكي هنا كان صاحب الوكالة يقفل على نفسه بعد التفعيل.
            res.setHeader('Set-Cookie', sessionCookieHeader(req, makeToken(user.agency_key, {
                id: 1, username: user.username, full_name: `${user.agency_name} (المدير العام)`, role: 'admin', job_title: 'مدير عام'
            })));

            return sendJson(res, 200, {
                success: true,
                // مفتاح الوكالة لم يعد يُعاد كحقل مستقل: أي قارئ للرد كان يحصل عليه مجرداً. الرابط أدناه يبقى
                // لأن صفحة التحقق تعرض به رابط البوابة (والمفتاح نفسه داخل الرابط)، ونقل البوابة كلها إلى جلسة
                // بلا مفتاح في الرابط عمل مستقل مخطط له، لا نصف تغيير هنا.
                link: `${originOf(req)}/app?key=${user.agency_key}`
            });
        }

        if (pathname === '/login' && req.method === 'GET') {
            return sendHtml(res, 200, shell('تسجيل الدخول | ميزان', `
                <div class="box">
                    <h2>🔑 تسجيل الدخول السحابي</h2>
                    <form id="f">
                        <label>اسم المستخدم الرئيسي</label>
                        <input type="text" name="username" required autocomplete="username" />
                        <label>كلمة المرور</label>
                        <input type="password" name="password" required autocomplete="current-password" />
                        <button type="submit">دخول</button>
                        <div class="msg" id="msg"></div>
                    </form>
                    <a class="btn small" href="/register">ليس لديك حساب؟ أنشئ واحداً</a>
                    <a class="btn small" href="/forgot">نسيت كلمة المرور؟</a>
                </div>`, `
                var f=document.getElementById('f'),msg=document.getElementById('msg');
                f.addEventListener('submit',function(e){
                  e.preventDefault();
                  var d={};
                  new FormData(f).forEach(function(v,k){d[k]=v;});
                  var btn=f.querySelector('button');btn.disabled=true;
                  fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(d)})
                  .then(function(r){return r.json();})
                  .then(function(j){
                    btn.disabled=false;
                    if(!j.success){msg.textContent=j.message||'حدث خطأ';return;}
                    if(j.token){localStorage.setItem('mz_token',j.token);window.location.href='/account';}else{window.location.href=j.link;}
                  }).catch(function(){btn.disabled=false;msg.textContent='تعذر الاتصال بالسيرفر';});
                });
                `));
        }

        if (pathname === '/api/login' && req.method === 'POST') {
            if (!(await rateLimit(req, 'login', 20))) return sendJson(res, 429, { success: false, message: 'محاولات كثيرة، حاول لاحقاً.' });
            let b = await readJson(req);
            const username = String(b.username || '').trim().toLowerCase();
            const password = String(b.password || '');
            const user = await redis.get(`user:${username}`);

            const salt = user ? user.salt : 'x'.repeat(32);
            const hash = await hashPassword(password, salt);
            if (!user || hash !== user.password_hash) {
                return sendJson(res, 401, { success: false, message: 'بيانات الدخول غير صحيحة.' });
            }
            if (user.disabled) return sendJson(res, 403, { success: false, message: 'هذا الحساب معطّل. تواصل مع الدعم.' });

            // نفس الجلسة اللي بيفتحها دخول الموظف: بدونها رابط /app المُرجع هنا كان يفتح شاشة دخول ثانية.
            res.setHeader('Set-Cookie', sessionCookieHeader(req, makeToken(user.agency_key, {
                id: 1, username: user.username, full_name: `${user.agency_name} (المدير العام)`, role: 'admin', job_title: 'مدير عام'
            })));
            return sendJson(res, 200, {
                success: true,
                agency_name: user.agency_name,
                token: await billing.createSession(user),
                link: `${originOf(req)}/app?key=${user.agency_key}`
            });
        }

        if (pathname === '/api/system/check-update') {
            const clientVer = String(query.version || '1.0.0').trim();
            // رقم البيلد الداخلي: الاسم الظاهر ثابت (1.0 / 1.0.0) وده اللي بيتغيّر كل بيلد.
            const clientBuild = Number(String(query.build || '0').trim()) || 0;
            // القناة: ديسك توب أو أندرويد. لكل قناة إصدارها وملفها، وإلا الهاتف ينزّل حزمة الويندوز.
            const platform = String(query.platform || 'desktop').trim().toLowerCase() === 'android' ? 'android' : 'desktop';
            // مفتاح التحديثات: لو مقفول، كل الأجهزة بتاخد «مفيش تحديث» مهما كان المنشور.
            if (!(await billing.getUpdatesEnabled())) {
                return sendJson(res, 200, {
                    success: true, has_update: false, force_update: false, platform,
                    client_version: clientVer, client_build: clientBuild, latest_version: clientVer, min_version: '',
                    download_url: '', sha256: '', size: 0, file_name: '', package_type: '',
                    published_at: '', message: 'أنت تعمل على أحدث إصدار معتمد.', changelog: '', changelog_items: []
                });
            }
            const rel = (await billing.getUpdateInfo(platform)) || (platform === 'desktop'
                ? { version: versionInfo.latest_version, download_url: '', changelog: versionInfo.changelog }
                : null);
            if (!rel) {
                return sendJson(res, 200, {
                    success: true, has_update: false, force_update: false, platform,
                    client_version: clientVer, latest_version: clientVer, min_version: '',
                    download_url: '', sha256: '', size: 0, file_name: '', package_type: '',
                    published_at: '', message: 'أنت تعمل على أحدث إصدار معتمد.', changelog: '', changelog_items: []
                });
            }
            // المقارنة برقم البيلد لما الاتنين معروفين (الاسم الظاهر ثابت فما ينفعش للمقارنة)،
            // وبالنص بس لما مفيش رقم بيلد (منشور قديم أو عميل قديم).
            const relBuild = Number(rel.version_code || 0) || 0;
            let hasUpdate;
            if (relBuild > 0 && clientBuild > 0) {
                hasUpdate = clientBuild < relBuild;
            } else {
                const cmp = billing.verCmp(clientVer, rel.version);
                hasUpdate = Number.isNaN(cmp) ? clientVer !== rel.version : cmp < 0;
            }
            const belowMin = hasUpdate && rel.min_version && billing.verCmp(clientVer, rel.min_version) < 0;
            const force = !!(hasUpdate && (rel.mandatory || belowMin));
            const items = String(rel.changelog || '').split(/\r?\n/).map(x => x.replace(/^[\s\-\u2022*]+/, '').trim()).filter(Boolean);
            const pkgType = (String(rel.file_name || rel.download_url || '').match(/\.(exe|msi|msix|zip|7z|apk)(?:$|\?)/i) || [])[1] || '';
            return sendJson(res, 200, {
                success: true,
                has_update: hasUpdate,
                force_update: force,
                platform,
                client_version: clientVer,
                client_build: clientBuild,
                latest_build: relBuild,
                latest_version: rel.version,
                min_version: rel.min_version || '',
                download_url: rel.download_url || '',
                sha256: rel.sha256 || '',
                // التوقيع لازم يوصل للعميل: بدونه العميل بيرفض التثبيت (Fail-Closed)، فكان
                // كل تحديث ديسك توب بيترفض عند العميل رغم إن السيرفر شايل التوقيع.
                signature: rel.signature || '',
                size: rel.size || 0,
                file_name: rel.file_name || '',
                package_type: pkgType.toLowerCase(),
                published_at: rel.published_at || '',
                message: hasUpdate ? (force ? 'يوجد تحديث إجباري، لازم تحدّث البرنامج للاستمرار.' : 'يوجد إصدار جديد متاح للتنزيل.') : 'أنت تعمل على أحدث إصدار معتمد.',
                changelog: items.join('\n'),
                changelog_items: items
            });
        }

        // دمج الإعدادات بين الأجهزة: كل مفتاح معاه وقت آخر تعديل (u)، والأحدث هو اللي بيكسب.
        // من غير ده كان رفع كامل من الكمبيوتر بيمسح إعداد لسه اتغيّر على الهاتف.
        const mergeSettings = (current, incoming) => {
            const out = Object.assign({}, current && typeof current === 'object' ? current : {});
            if (!incoming || typeof incoming !== 'object') return out;
            for (const key of Object.keys(incoming)) {
                const next = incoming[key];
                if (!next || typeof next !== 'object') continue;
                const value = next.v == null ? '' : String(next.v);
                const updatedAt = Number(next.u) || 0;
                const prev = out[key];
                const prevUpdatedAt = prev && typeof prev === 'object' ? (Number(prev.u) || 0) : -1;
                if (updatedAt >= prevUpdatedAt) {
                    out[key] = { v: value, u: updatedAt };
                }
            }
            return out;
        };

        // استقبال ومزامنة كامل جداول المنظومة من أجهزة الكمبيوتر
        // تسجيل ترخيص الوكالة: الكمبيوتر بيبعت المفتاح الموقّع مرة، والسيرفر بيتحقق ويحفظ الباقة.
        if (pathname === '/api/license/register' && req.method === 'POST') {
            let b = await readJson(req);
            const agency_key = String(b.agency_key || b.key || req.headers['x-api-key'] || '').trim();
            const license_key = String(b.license_key || b.license || '').trim();
            if (!agency_key || !license_key) {
                return sendJson(res, 400, { success: false, message: 'كود الوكالة ومفتاح الترخيص مطلوبين.' });
            }
            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });
            }

            const beforeRegister = await licensing.getState(agency_key);
            if (beforeRegister.disabled) {
                return sendJson(res, 403, licensing.disabledPayload(beforeRegister));
            }

            const reg = await licensing.register(agency_key, license_key, { platform: b.platform, device_name: b.device_name });
            if (!reg.ok) {
                return sendJson(res, 403, { success: false, code: reg.reason, message: reg.message });
            }

            return sendJson(res, 200, {
                success: true,
                granted: reg.granted,
                total: reg.total,
                client_name: reg.license.clientName,
                message: 'تم تسجيل الترخيص: مفتوح ' + reg.granted + ' من ' + reg.total + ' بند.'
            });
        }

        // طلب تجديد من أي شاشة مقفولة (كمبيوتر/موبايل/ويب). مسار مستقل عن بوابة الترخيص.
        if (pathname === '/api/renewal/request' && req.method === 'POST') {
            let rb = {};
            try { rb = await readJson(req); } catch (err) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }
            const agency_key = String(rb.agency_key || rb.key || req.headers['x-api-key'] || '').trim();
            if (!agency_key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });
            }

            let agency = null;
            try { agency = await redis.get(`agency:${agency_key}`); } catch (err) { agency = null; }
            let info = null;
            try { info = await redis.get(`license_info:${agency_key}`); } catch (err) { info = null; }
            const licState = await licensing.getState(agency_key);
            const clock = await licensing.licenseClock(agency_key);

            const out = await renewal.submit({
                agency_key,
                agency_name: rb.agency_name || (agency && agency.agency_name) || (info && info.client_name) || '',
                machine_id: rb.machine_id || (info && info.machine_id) || '',
                platform: rb.platform,
                note: rb.note,
                expiry: clock.expiry || (info && info.expiry) || '',
                state: licState.disabled ? 'disabled' : (clock.expired ? 'expired' : 'active')
            });

            if (!out.ok) {
                return sendJson(res, out.code === 'renewal_duplicate' ? 429 : 500, {
                    success: false,
                    code: out.code,
                    at: out.at || '',
                    message: out.message
                });
            }

            // reused: الجهاز عنده طلب لسه مفتوح/معتمد — رجّعناهوله بدل ما نعمل طلب مكرر.
            if (!out.reused) {
                await pushAudit('client:' + agency_key, 'renewal_request', agency_key,
                    out.request.platform_label + ' — ' + (out.request.note || 'بدون ملاحظة'));
            }
            let cfg = {};
            try { cfg = (await redis.get('config:settings')) || {}; } catch (err) { cfg = {}; }
            const methods = (cfg && cfg.methods) || {};
            return sendJson(res, 200, {
                success: true,
                request: out.request,
                reused: !!out.reused,
                message: out.message || '',
                amount: out.request.amount || 0,
                pay: {
                    vodafone: String((methods.vodafone && methods.vodafone.details) || ''),
                    instapay: String((methods.instapay && methods.instapay.details) || ''),
                    card_enabled: paymob.ready()
                },
                support: { phone: renewal.SUPPORT_PHONE, whatsapp: renewal.SUPPORT_WHATSAPP_URL }
            });
        }

        // صورة تحويل فودافون كاش/إنستاباي على طلب تجديد قائم.
        if (pathname === '/api/renewal/receipt' && req.method === 'POST') {
            let rb = {};
            try { rb = await readJson(req); } catch (err) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }
            const agency_key = String(rb.agency_key || '').trim();
            const id = String(rb.request_id || '').trim();
            if (!agency_key || !id) return sendJson(res, 400, { success: false, message: 'كود الوكالة ورقم الطلب مطلوبين.' });
            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });
            }

            const items = await renewal.list(200);
            const own = items.find(x => x && x.id === id && x.agency_key === agency_key);
            if (!own) return sendJson(res, 404, { success: false, message: 'الطلب مش موجود على السيرفر.' });

            const saved = await renewal.attachReceipt(id, rb.image, rb.note);
            if (!saved.ok) return sendJson(res, 400, { success: false, message: saved.message });

            await pushAudit('client:' + agency_key, 'renewal_receipt', agency_key, 'صورة تحويل — الطلب ' + id);
            return sendJson(res, 200, { success: true, request_id: id, size: saved.size });
        }

        // بوابة الكارت: المكان جاهز، والمفاتيح من متغيرات البيئة. مش مفعّلة لحد ما يبقى فيه حساب تاجر.
        // الدفع بالكارت (Paymob): بيجهّز عملية دفع حقيقية لطلب تجديد موجود.
        // الـAPI key والـHMAC secret بيقعدوا على السيرفر بس — اللي بيروح للمتصفح هو payment_token.
        if (pathname === '/api/renewal/card/intent' && req.method === 'POST') {
            if (!paymob.ready()) {
                return sendJson(res, 501, {
                    success: false,
                    code: 'card_not_enabled',
                    message: 'الدفع بالكارت لسه مش مفعّل. حوّل على فودافون كاش أو إنستاباي، أو كلّم المطور على ' + renewal.SUPPORT_PHONE + '.'
                });
            }

            let db = {};
            try { db = await readJson(req); } catch (err) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }

            const requestId = String(db.request_id || db.id || '').trim();
            const months = Math.max(1, Math.min(60, Number(db.months || 12) || 12));
            const items = await renewal.list(200);
            const rec = items.find(x => x && x.id === requestId);
            if (!rec) return sendJson(res, 404, { success: false, message: 'الطلب مش موجود — ابعت طلب تجديد الأول.' });
            if (rec.status === 'approved') return sendJson(res, 409, { success: false, message: 'الطلب ده متفعّل بالفعل.' });

            // المبلغ = سعر الوكالة السنوي × (المدة ÷ ١٢). الطلبات القديمة اللي اتسجلت قبل القاعدة
            // مفيهاش yearly، فبنعتبر amount بتاعها هو السعر السنوي (قرار محتاج تأكيد — انظر التقرير).
            const yearly = Number(rec.yearly || rec.amount || 0);
            const amountCents = renewal.centsFor(yearly, months);
            const amount = amountCents / 100;
            if (!(amountCents > 0)) {
                return sendJson(res, 400, { success: false, code: 'no_amount', message: 'مبلغ التجديد مش محدد للوكالة دي. كلّم المطور على ' + renewal.SUPPORT_PHONE + '.' });
            }
            // عناوين الرد والرجوع: من متغيرات البيئة لو موجودة، وإلا من نفس الدومين اللي الطلب جاله.
            // بتبعت مع كل عملية دفع (notification_url/redirection_url) عشان ما نعتمدش على إعداد
            // التكامل في لوحة Paymob — تكامل جديد بيبقى فاضي، وساعتها الدفع ينجح والترخيص ما يتفعّلش.
            const publicBase = String(process.env.MIZAN_PUBLIC_BASE_URL || originOf(req)).replace(/\/+$/, '');
            const notifyUrl = String(process.env.PAYMOB_NOTIFICATION_URL || (publicBase + '/api/renewal/paymob/callback'));
            const redirectUrl = String(process.env.PAYMOB_REDIRECT_URL || (publicBase + '/renewal/return'));

            const out = await paymob.startPayment({
                amount_cents: amountCents,
                merchant_order_id: rec.id,
                notification_url: notifyUrl,
                redirection_url: redirectUrl
            });
            if (!out.ok) {
                // التفاصيل الفنية بتتسجل في الأوديت وبترجع للجهاز كمان (detail) — عشان أي فشل
                // جديد يبقى سببه معروف من غير ما نقرأ لوجات السيرفر. مفيش أي سر في النص ده.
                await pushAudit('client:' + rec.agency_key, 'paymob_intent_failed', rec.agency_key,
                    rec.id + ' — ' + out.code + (out.step ? ' [' + out.step + ']' : '') + (out.detail ? ' — ' + out.detail : ''));
                return sendJson(res, 502, {
                    success: false,
                    code: out.code,
                    step: out.step || '',
                    message: out.message,
                    detail: out.detail || ''
                });
            }

            await redis.set('paymob_pay:' + rec.id, {
                request_id: rec.id,
                agency_key: rec.agency_key,
                agency_name: rec.agency_name || '',
                months,
                yearly,
                amount,
                amount_cents: amountCents,
                currency: paymob.currency(),
                order_id: out.order_id,
                status: 'pending',
                at: new Date().toISOString()
            });
            await pushAudit('client:' + rec.agency_key, 'paymob_intent', rec.agency_key,
                'طلب ' + rec.id + ' — ' + amount + ' جنيه / ' + months + ' شهر');

            return sendJson(res, 200, {
                success: true,
                ok: true,
                id: rec.id,
                months,
                amount,
                iframe: !!out.url,
                url: out.url || null,
                post_url: out.post_url || null,
                payment_token: out.url ? null : out.payment_token
            });
        }

        // رد Paymob بعد الدفع. ما بنفعّلش حاجة غير بعد: HMAC صحيح + success + مبلغ مطابق + مش متكرر.
        if (pathname === '/api/renewal/paymob/callback') {
            let body = {};
            if (req.method === 'POST') { try { body = await readJson(req); } catch (err) { body = {}; } }
            let obj = body && body.obj;
            if (typeof obj === 'string') { try { obj = JSON.parse(obj); } catch (err) { obj = null; } }
            if (!obj && query && query.obj) { try { obj = JSON.parse(String(query.obj)); } catch (err) { obj = null; } }
            const hmac = String((query && query.hmac) || (body && body.hmac) || req.headers['x-paymob-hmac'] || '');
            const merchantOrderId = obj && obj.order ? String(obj.order.merchant_order_id || '') : '';

            const verdict = paymob.verifyCallback(obj, hmac, null);
            if (!verdict.ok) {
                await pushAudit('paymob', 'paymob_callback_reject', merchantOrderId || '-',
                    verdict.code + ' — معاملة ' + String((obj && obj.id) || '-'));
                return sendJson(res, verdict.code === 'bad_hmac' ? 401 : 400, { success: false, code: verdict.code });
            }

            const rec = merchantOrderId ? await redis.get('paymob_pay:' + merchantOrderId) : null;
            if (!rec) {
                await pushAudit('paymob', 'paymob_callback_unknown', merchantOrderId || '-', 'مفيش طلب دفع مطابق');
                return sendJson(res, 404, { success: false, code: 'unknown_order' });
            }

            if (Number(obj.amount_cents) !== Number(rec.amount_cents) || String(obj.currency || '').toUpperCase() !== String(rec.currency || 'EGP').toUpperCase()) {
                await pushAudit('paymob', 'paymob_callback_mismatch', rec.agency_key, 'المبلغ/العملة مش مطابقين للطلب ' + rec.request_id);
                return sendJson(res, 400, { success: false, code: 'amount_mismatch' });
            }

            if (rec.status === 'paid') return sendJson(res, 200, { success: true, duplicate: true, request_id: rec.request_id });

            // قفل منع التكرار: نفس رقم المعاملة مرتين = مرة واحدة بس.
            const first = await redis.hsetnx('paymob_txn', String(obj.id), JSON.stringify({ at: new Date().toISOString(), order: merchantOrderId }));
            if (!first) return sendJson(res, 200, { success: true, duplicate: true, request_id: rec.request_id });

            const decided = await renewal.decide(rec.request_id, 'approve', 'paymob', 'دفع كارت — معاملة ' + obj.id);
            await licensing.setDisabled(rec.agency_key, false, 'paymob');
            const extended = await licensing.extendActivation(rec.agency_key, rec.months);

            // الجهاز اللي دفع: بنسجّل إنه مدفوع عشان السيرفر يطلّعله مفتاحه الموقّع بعد كده.
            const paidMachine = String((decided && decided.request && decided.request.machine_id) || '').trim();
            if (paidMachine) {
                await redis.set('paid_machine:' + rec.agency_key + ':' + paidMachine, {
                    machine_id: paidMachine,
                    agency_key: rec.agency_key,
                    agency_name: (decided.request && decided.request.agency_name) || rec.agency_name || '',
                    expiry: extended && extended.expiry ? extended.expiry : '',
                    months: rec.months,
                    request_id: rec.request_id,
                    txn_id: obj.id,
                    at: new Date().toISOString()
                });
            }

            rec.status = 'paid';
            rec.txn_id = obj.id;
            rec.paid_at = new Date().toISOString();
            await redis.set('paymob_pay:' + rec.request_id, rec);
            await pushAudit('paymob', 'licence_extend', rec.agency_key,
                'كارت: ' + rec.months + ' شهر — الانتهاء ' + extended.expiry);

            return sendJson(res, 200, { success: true, request_id: rec.request_id, expiry: extended.expiry, months: rec.months });
        }

        // صفحة الرجوع بعد الدفع: بتقول للعميل النتيجة وبترجّعه على تراخيصه.
        if (pathname === '/renewal/return' && req.method === 'GET') {
            const okPaid = String((query && query.success) || '').toLowerCase() === 'true';
            const html = '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">'
                + '<meta name="viewport" content="width=device-width,initial-scale=1">'
                + '<title>نتيجة الدفع — ميزان</title>'
                + '<style>body{font-family:system-ui,"Segoe UI",Tahoma,sans-serif;background:#F7F3EE;margin:0;padding:40px 16px;color:#2b2b2b}'
                + '.card{max-width:520px;margin:0 auto;background:#fff;border-radius:14px;padding:28px;box-shadow:0 8px 24px rgba(0,0,0,.08);text-align:center}'
                + 'h1{font-size:20px;margin:0 0 10px}p{line-height:1.8;color:#555}'
                + 'a.btn{display:inline-block;margin-top:18px;background:#5A0817;color:#fff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:bold}'
                + '.ok{color:#15803D}.no{color:#B91C1C}</style></head><body><div class="card">'
                + (okPaid
                    ? '<h1 class="ok">✔ تم استلام الدفع</h1><p>الترخيص بيتفعّل تلقائيًا على السيرفر خلال لحظات. لو الشاشة عندك لسه مقفولة، اقفل البرنامج وافتحه تاني.</p>'
                    : '<h1 class="no">الدفع لم يكتمل</h1><p>لو المبلغ اتخصم من الكارت، ابعتلنا رقم العملية على واتساب المطور وهنراجعه فورًا.</p>')
                + '<p>لو محتاج مساعدة: <b>' + renewal.SUPPORT_PHONE + '</b></p>'
                + '<a class="btn" href="/account">الرجوع إلى تراخيصي</a></div></body></html>';
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store');
            return res.end(html);
        }

        // أرقام الدعم: الشاشات المقفولة بتعرضها لو النت مقطوع.
        if (pathname === '/api/renewal/info' && req.method === 'GET') {
            const agency_key = String(query.key || query.agency_key || req.headers['x-api-key'] || '').trim();
            let cfg = {};
            try { cfg = (await redis.get('config:settings')) || {}; } catch (err) { cfg = {}; }
            const methods = (cfg && cfg.methods) || {};
            return sendJson(res, 200, {
                success: true,
                phone: renewal.SUPPORT_PHONE,
                whatsapp: renewal.SUPPORT_WHATSAPP_URL,
                amount: agency_key ? await renewal.priceFor(agency_key) : Number((cfg && cfg.renewal_price) || 0),
                pay: {
                    vodafone: String((methods.vodafone && methods.vodafone.details) || ''),
                    instapay: String((methods.instapay && methods.instapay.details) || ''),
                    card_enabled: paymob.ready()
                }
            });
        }

        // حالة الترخيص من السيرفر: الكمبيوتر والهاتف بيسألوا هنا أول ما يتصلوا.
        // الإيقاف من صفحة المطوّر بيرجع disabled=true مع رسالة واحدة للكل.
        // صلاحيات الوكالة الحالية للجهاز: الكمبيوتر والهاتف بيسألوا هنا لما النت شغال،
        // ولو مفيش نت بياخدوها من جهاز تاني على نفس الشبكة المحلية (نفس الحقول).
        // قراءة بس: الكتابة بتيجي من مفتاح موقّع أو من صفحة المطوّر.
        if (pathname === '/api/license/perm' && req.method === 'GET') {
            const agency_key = String(query.key || query.agency_key || req.headers['x-api-key'] || '').trim();
            if (!agency_key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });
            }

            const permState = await licensing.getState(agency_key);
            if (permState.disabled) {
                return sendJson(res, 403, licensing.disabledPayload(permState));
            }

            const record = await licensing.getPermRecord(agency_key);
            return sendJson(res, 200, { success: true, perm: record.perm, issued: record.issued });
        }

        if (pathname === '/api/license/state' && req.method === 'GET') {
            const agency_key = String(query.key || query.agency_key || req.headers['x-api-key'] || '').trim();
            if (!agency_key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });
            }

            const state = await licensing.getState(agency_key);
            const clock = await licensing.licenseClock(agency_key);
            if (state.disabled) {
                return sendJson(res, 403, licensing.disabledPayload(state));
            }

            return sendJson(res, 200, {
                success: true,
                disabled: false,
                expired: !!clock.expired,
                expiry: String(clock.expiry || '')
            });
        }

        // تسجيل وكالة من أول تفعيل بمفتاح من الكيجن. الشرط الوحيد: المفتاح لازم يتوقّع صح
        // بالمفتاح العام اللي السيرفر شايله — كود مزوّر ما يقدرش يسجّل وكالة ولا يفتح دفع.
        if (pathname === '/api/license/bootstrap' && req.method === 'POST') {
            let b = {};
            try { b = await readJson(req); } catch (err) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }

            const agency_key = String(b.agency_key || b.key || req.headers['x-api-key'] || '').trim();
            const license_key = String(b.license_key || b.license || '').trim();
            const machine_id = String(b.machine_id || '').trim();
            const platform = String(b.platform || 'desktop').trim().toLowerCase();
            if (!agency_key || !license_key) {
                return sendJson(res, 400, { success: false, message: 'لازم كود الوكالة ومفتاح الترخيص.' });
            }

            if (agency_key.length > 200) return sendJson(res, 400, { success: false, message: 'كود الوكالة غير صالح.' });

            const parsed = parseLicense(license_key);
            if (!parsed.ok) {
                await pushAudit('bootstrap', 'licence_bootstrap_rejected', agency_key, 'توقيع غير صالح: ' + parsed.reason);
                return sendJson(res, 401, { success: false, code: 'bad_signature', message: 'مفتاح الترخيص غير صالح — التوقيع مش متحقق.' });
            }

            const payload = parsed.payload || {};
            const keyMachine = String(payload.MachineId || '').trim();
            if (keyMachine && machine_id && keyMachine.toLowerCase() !== machine_id.toLowerCase()) {
                return sendJson(res, 409, { success: false, code: 'machine_mismatch', message: 'المفتاح مش بتاع الجهاز ده.' });
            }

            const already = await requireKnownAgencyKey(agency_key);
            if (!already) {
                const previous = (await redis.get(`agency:${agency_key}`)) || {};
                await redis.set(`agency:${agency_key}`, Object.assign({}, previous, {
                    agency_name: String(payload.ClientName || previous.agency_name || 'وكالة ميزان'),
                    bootstrapped_at: new Date().toISOString(),
                    bootstrapped_by: platform,
                    logical_date: previous.logical_date || cairoToday()
                }));
            }

            let reg = null;
            try {
                reg = await licensing.register(agency_key, license_key, { platform, device_name: String(b.device_name || '') });
            } catch (err) {
                return sendJson(res, 500, { success: false, message: 'تعذّر تسجيل الترخيص.' });
            }

            await pushAudit('bootstrap', 'licence_bootstrap', agency_key,
                (already ? 'وكالة معروفة — ' : 'أول تسجيل — ') + (payload.ClientName || '') + ' / ' + platform);
            return sendJson(res, 200, { success: true, registered: !already, licence: reg });
        }

        // مفتاح التفعيل بعد الدفع: السيرفر بيوقّع مفتاح الجهاز اللي دفع (بمفتاح توقيع بتاعه،
        // غير مفتاح صاحب البرنامج المحلي). البرنامج بيسأل هنا بعد الدفع ويحفظ المفتاح ويفتح.
        if (pathname === '/api/license/activation' && req.method === 'GET') {
            const agency_key = String(query.key || query.agency_key || req.headers['x-api-key'] || '').trim();
            const machine_id = String(query.machine_id || query.machine || '').trim();
            if (!agency_key || !machine_id) return sendJson(res, 400, { success: false, message: 'لازم كود الوكالة وكود الجهاز.' });
            if (!(await knownAgencyOrLicensed(agency_key))) {
                return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });
            }

            const paid = await redis.get('paid_machine:' + agency_key + ':' + machine_id);
            if (!paid) return sendJson(res, 404, { success: false, code: 'not_paid', message: 'مفيش دفع مسجل للجهاز ده.' });
            if (!activationSigner.ready()) return sendJson(res, 501, { success: false, code: 'signer_not_ready', message: 'توقيع المفاتيح على السيرفر مش مضبوط.' });

            let key = '';
            try {
                key = activationSigner.sign({
                    machine_id,
                    client_name: paid.agency_name || '',
                    type: 'TRIAL',
                    expiry: String(paid.expiry || ''),
                    months: 0
                });
            } catch (err) {
                return sendJson(res, 500, { success: false, message: 'تعذّر توليد المفتاح.' });
            }

            await pushAudit('device:' + machine_id, 'activation_key_issued', agency_key, 'مفتاح بعد دفع — ينتهي ' + paid.expiry);
            return sendJson(res, 200, { success: true, key, expiry: String(paid.expiry || ''), machine_id });
        }

        // تنبيه تلاعب بالساعة من جهاز: بيتحفظ على الوكالة (عدد + آخر مرة) وبيتسجل في السجل العام.
        if (pathname === '/api/license/tamper' && req.method === 'POST') {
            let tb = {};
            try { tb = await readJson(req); } catch (err) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }
            const agency_key = String(tb.agency_key || tb.key || req.headers['x-api-key'] || '').trim();
            if (!agency_key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });
            }

            const ev = await licensing.recordTamper(agency_key, {
                at: tb.at,
                machine_id: tb.machine_id,
                kind: tb.kind,
                detail: tb.detail
            });
            const summary = await licensing.getTamper(agency_key);
            await pushAudit('device:' + (ev.machine_id || agency_key), 'licence_tamper', agency_key,
                'تلاعب بالساعة (' + ev.kind + ') — عدد المرات: ' + summary.count + (ev.detail ? ' — ' + ev.detail : ''));
            return sendJson(res, 200, { success: true, count: summary.count, last_at: summary.last_at });
        }

        if ((pathname === '/api/sync/push' || pathname === '/api/sync') && req.method === 'POST') {
            let body = await readJson(req);
            const agency_key = String(body.agency_key || body.key || body.apiKey || req.headers['x-api-key'] || query.key || '').trim();
            if (!agency_key) return sendJson(res, 400, { success: false, message: "كود الوكالة مطلوب." });

            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: "كود الوكالة غير معروف أو غير مصرح للمزامنة." });
            }
            // الإيقاف من صفحة المطوّر بيقفل المزامنة كمان، مش الويب والموبايل بس.
            const licState = await licensing.getState(agency_key);
            if (licState.disabled) {
                return sendJson(res, 403, licensing.disabledPayload(licState));
            }

            // الباقة: القرار على السيرفر — الويب والمزامنة من الباقة ٢، الموبايل من الكامل.
            const deniedPerm = await licensing.deniedFor(agency_key, ["Settings_CloudSync"]);
            if (deniedPerm.length) {
                return sendJson(res, 403, licensing.lockedPayload(deniedPerm));
            }

            let owner = await redis.get(`keyidx:${agency_key}`);
            let user = owner ? await redis.get(`user:${owner}`) : null;

            const previousAgency = (await redis.get(`agency:${agency_key}`)) || {};
            const mergedSettings = mergeSettings(previousAgency.settings, body.settings);

            // ===== الرفع التفاضلي (merge) =====
            // الكمبيوتر بقى يبعت الجداول الكبيرة بمؤشر Id: الصفوف اللي معرّفها أكبر من آخر معرّف وصله السيرفر بس،
            // ومعه قائمة أسماء المصفوفات الجزئية في body.partial. السيرفر بيدمجها في اللقطة الموجودة بنفس المعرّف
            // بدل ما يستبدل المصفوفة كلها. بدون كده أي جدول بيكبر كان بيخلي جسم الطلب يتجاوز حد الاستضافة،
            // والمزامنة السحابية تقف بصمت والمحل يفضل على آخر لقطة قديمة.
            // الأمان: قائمة صريحة من الكمبيوتر، وما بنلمسش مصفوفة إلا لو هي موجودة عنده ومبعوتة في القائمة.
            // رفعت فاضية = مفيش جديد، والمصفوفة القديمة تفضل زي ما هي (مش تتفضّى).
            const partial = new Set(Array.isArray(body.partial) ? body.partial.map(x => String(x)) : []);
            const recentArrays = new Set(['recent_sales', 'collections', 'expenses', 'purchases', 'crates', 'weighbridge_tickets']);
            const mergedNames = [];
            const arr = (name) => {
                const has = Object.prototype.hasOwnProperty.call(body, name);
                const incoming = body[name];
                const prev = previousAgency[name];
                if (partial.has(name)) {
                    mergedNames.push(name);
                    if (!Array.isArray(incoming) || incoming.length === 0) {
                        return Array.isArray(prev) ? prev : [];
                    }
                    return mergeSnapshotArrays(prev, incoming, recentArrays.has(name));
                }
                // المصفوفة مش مبعوتة أصلاً في الطلب: نحتفظ باللي عندنا بدل ما نمسحها.
                // قبل كده كانت بتتفضّى، فأي رفع ناقص (أو رفع تفاضلي من نسخة جديدة) كان بيمسح جدول كامل من السحابة.
                if (!has) return Array.isArray(prev) ? prev : [];
                return Array.isArray(incoming) ? incoming : [];
            };

            // حارس قوايم الأطراف: نسخة قديمة من الكمبيوتر أو لقطة جزئية ما بتمسحش العملاء والموردين
            // اللي في السحابة. اللقطة السليمة من الكمبيوتر بتبعت القايمتين دايماً، فوصولهم فاضيين
            // معناه إن الرفع ناقص — مش إن المحل بقى بلا عملاء. (المزامنة نفسها ما بتقفش.)
            // في وضع التفاضل الدمج نفسه بيحمي القايمة، فالحارس مش محتاج يتدخل.
            const prevCustomers = Array.isArray(previousAgency.customers) ? previousAgency.customers : [];
            const prevSuppliers = Array.isArray(previousAgency.suppliers) ? previousAgency.suppliers : [];
            const partiesKept = [];
            const partiesOf = (incoming, prev, label) => {
                if (Array.isArray(incoming) && incoming.length) return incoming;
                if (prev.length) { partiesKept.push(label + '=' + prev.length); return prev; }
                return Array.isArray(incoming) ? incoming : [];
            };

            await redis.set(`agency:${agency_key}`, {
                agency_name: body.agency_name || (user ? user.agency_name : "وكالة ميزان"),
                last_sync: new Date().toISOString(),
                // كان new Date().toISOString().slice(0,10) = تاريخ UTC. في القاهرة (UTC+2/+3) بعد العاشرة مساءً
                // التاريخ يبقى اليوم السابق، فالتقارير والتنبيهات بتعدّ اليوم غلط لآخر ساعتين كل يوم.
                logical_date: body.logical_date || cairoToday(),
                metrics: {
                    drawer_cash: body.drawer_cash || 0,
                    today_sales: body.today_sales || 0,
                    net_profit: body.net_profit || 0,
                    open_cars_count: body.open_cars_count || 0,
                    crates_in_market: body.crates_in_market || 0
                },
                users: body.users || [],
                customers: partial.has('customers') ? arr('customers') : partiesOf(body.customers, prevCustomers, 'customers'),
                suppliers: partial.has('suppliers') ? arr('suppliers') : partiesOf(body.suppliers, prevSuppliers, 'suppliers'),
                ...(partiesKept.length ? { parties_kept_at: new Date().toISOString(), parties_kept: partiesKept.join(' ') } : {}),
                items: arr('items'),
                grades: arr('grades'),
                crate_types: arr('crate_types'),
                floor_stock: arr('floor_stock'),
                loads: arr('loads'),
                recent_sales: arr('recent_sales'),
                collections: arr('collections'),
                expenses: arr('expenses'),
                purchases: arr('purchases'),
                crates: arr('crates'),
                bank_accounts: arr('bank_accounts'),
                checks: arr('checks'),
                // المصفوفات دي الهاتف بيرفعها/بيستقبلها والكمبيوتر بقى يبعتها، وكانت بتترمي هنا
                // فاللقطة تطلع ناقصة والصفحات فاضية على طريق السحابة.
                cash_injections: arr('cash_injections'),
                supplier_payments: arr('supplier_payments'),
                price_levels: arr('price_levels'),
                item_level_prices: arr('item_level_prices'),
                last_prices: arr('last_prices'),
                weighbridge_tickets: arr('weighbridge_tickets'),
                // ===== أقسام الأرشيف والتسويات (بناء 1.0.0.50) =====
                // الحركات المؤرشفة والتسويات ماكانتش بتوصل السحابة أصلاً، فرواتب العملاء على الويب
                // كانت أقل من الحقيقة (سند قبض مؤرشف = العميل مديون أكتر مما هو).
                archived_sales: arr('archived_sales'),
                archived_collections: arr('archived_collections'),
                settlements: arr('settlements'),
                archived_sales_meta: body.archived_sales_meta || previousAgency.archived_sales_meta || null,
                archived_collections_meta: body.archived_collections_meta || previousAgency.archived_collections_meta || null,
                settlements_meta: body.settlements_meta || previousAgency.settlements_meta || null,
                // آخر إقفال سنوي ساري: أي حركة أقدم منه مدوّرة في الرصيد الافتتاحي.
                balance_cutoff_date: body.balance_cutoff_date || previousAgency.balance_cutoff_date || '2000-01-01',
                // إعدادات الوكالة المشتركة بين الكمبيوتر والهاتف (اسم الوكالة، الشعار، التفعيل،
                // كلمة مرور الحذف، كود المبرمج، إعداد الميزان، المقاييس، التصنيفات...).
                settings: mergedSettings
            // بلا مدة صلاحية: اللقطة هي نسخة السحابة الوحيدة، وانتهاؤها معناه محل فاضي على الهاتف (MZ-011).
            });

            return sendJson(res, 200, {
                success: true,
                merged: mergedNames,
                message: "تم استقبال كامل جداول الوكالة بالسيرفر السحابي بنجاح."
            });
        }

        // سحب العمليات المنشأة سحابياً إلى الديسكتوب
        if (pathname === '/api/mobile/orders' && req.method === 'GET') {
            const agency_key = String(query.key || req.headers['x-api-key'] || '').trim();
            if (!agency_key) return sendJson(res, 400, { success: false, message: "كود الوكالة مطلوب." });
            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: "كود الوكالة غير معروف أو غير مصرح." });
            }

            const queueKey = `orders_queue:${agency_key}`;
            const inflightKey = `orders_inflight:${agency_key}`;
            const inflightAtKey = `orders_inflight_at:${agency_key}`;
            const attemptsKey = `orders_attempts:${agency_key}`;
            const failedKey = `orders_failed:${agency_key}`;
            const RETRY_AFTER_MS = 15 * 60 * 1000;
            const MAX_ATTEMPTS = 3;
            const now = Date.now();

            // (1) أوامر سُلّمت ولم تُؤكَّد: تُعاد للطابور بعد مهلة، أو تُحجز في الفاشلة بعد استنفاد المحاولات.
            //     هذا ما يمنع الضياع الصامت: لا شيء يُحذف قبل أن يؤكّد الديسكتوب تنفيذه.
            try {
                const inflightAt = (await redis.hgetall(inflightAtKey)) || {};
                for (const key of Object.keys(inflightAt)) {
                    const ts = Number(inflightAt[key]) || 0;
                    if (now - ts < RETRY_AFTER_MS) continue;
                    const body = await redis.hget(inflightKey, key);
                    if (!body) { await redis.hdel(inflightAtKey, key); continue; }
                    const attempts = Number(await redis.hget(attemptsKey, key)) || 0;
                    if (attempts >= MAX_ATTEMPTS) {
                        await redis.hset(failedKey, { [key]: body });
                        await redis.expire(failedKey, 60 * 60 * 24 * 30);
                    } else {
                        await redis.rpush(queueKey, body);
                    }
                    await redis.hdel(inflightKey, key);
                    await redis.hdel(inflightAtKey, key);
                }
            } catch (e) { console.error('orders requeue failed', e); }

            // (2) التسليم بلا حذف: تُسجَّل نسخة "قيد التسليم" أولاً ثم تُشال من الطابور.
            const queuedOrders = (await redis.lrange(queueKey, 0, -1)) || [];
            const delivered = [];
            for (const raw of queuedOrders) {
                let key = '';
                try { key = orderAckKey(JSON.parse(raw)); }
                catch (e) { key = 'raw:' + crypto.createHash('sha1').update(String(raw)).digest('hex').slice(0, 16); }
                await redis.hset(inflightKey, { [key]: raw });
                await redis.hset(inflightAtKey, { [key]: now });
                await redis.expire(inflightKey, 60 * 60 * 24 * 7);
                await redis.expire(inflightAtKey, 60 * 60 * 24 * 7);
                await redis.lrem(queueKey, 1, raw);
                delivered.push(raw);
            }

            return sendJson(res, 200, delivered);
        }

        // تأكيد تسليم أوامر الموبايل/الويب: المقبول يُشال من قائمة الانتظار، والفاشل يبقى ليُعاد.
        // لا حذف كأنه نجح: الفاشل تُزاد محاولته ويُسجَّل سببه، وبعد 3 محاولات يُحجز في orders_failed.
        if (pathname === '/api/mobile/orders/ack' && req.method === 'POST') {
            let b = {};
            try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }

            const agency_key = String(b.agency_key || b.key || req.headers['x-api-key'] || '').trim();
            if (!agency_key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });
            }
            // الباقة: القرار على السيرفر — الويب والمزامنة من الباقة ٢، الموبايل من الكامل.
            const deniedPerm = await licensing.deniedFor(agency_key, ["Feature_Mobile"]);
            if (deniedPerm.length) {
                return sendJson(res, 403, licensing.lockedPayload(deniedPerm));
            }

            // ملاحظة أمنية معروفة (لم تُغيَّر هنا): التأكيد بيقبل بمفتاح الوكالة وحده، والديسكتوب
            // لا يرسل غيره (CloudSyncManager.SendOrdersAckAsync). فرض جلسة هنا كان هيقطع تأكيد
            // الديسكتوب كله فتعاد الأوامر كل 15 دقيقة وتتكرر الفواتير. العلاج يحتاج سراً خاصاً
            // بالديسكتوب يُضبط عند العميل، وهو قرار مالك لا قرار كود. مسجّل في قائمة المرصود.

            const inflightKey = `orders_inflight:${agency_key}`;
            const inflightAtKey = `orders_inflight_at:${agency_key}`;
            const attemptsKey = `orders_attempts:${agency_key}`;
            const errorsKey = `orders_errors:${agency_key}`;

            let acked = 0;
            for (const rawKey of (Array.isArray(b.ack) ? b.ack : [])) {
                const key = String(rawKey || '').trim();
                if (!key) continue;
                await redis.hdel(inflightKey, key);
                await redis.hdel(inflightAtKey, key);
                await redis.hdel(attemptsKey, key);
                await redis.hdel(errorsKey, key);
                acked++;
            }

            let failed = 0;
            for (const f of (Array.isArray(b.failed) ? b.failed : [])) {
                const key = String((f && (f.id || f.orderId)) || '').trim();
                if (!key) continue;
                await redis.hincrby(attemptsKey, key, 1);
                await redis.hset(errorsKey, { [key]: String((f && f.error) || 'فشل غير معروف').slice(0, 500) });
                await redis.expire(errorsKey, 60 * 60 * 24 * 30);
                // الفشل كان بيتخزن في هاش ومحدش بيقراه. بيتسجل في سجل النشاط فوراً بسببه.
                try {
                    await redis.lpush(`activity:${agency_key}`, JSON.stringify({
                        ts: new Date().toISOString(),
                        user: 'الكمبيوتر',
                        summary: 'فشل تنفيذ أمر [' + String((f && f.action) || '') + '] رقم [' + key + ']: ' + String((f && f.error) || 'فشل غير معروف').slice(0, 300),
                        failed: true,
                    }));
                    await redis.ltrim(`activity:${agency_key}`, 0, 499);
                } catch (e) { console.error('activity push (ack failed) failed', e); }
                failed++;
            }

            // نتيجة تصفية السيارة كما رحّلها الكمبيوتر: البوابة بتعرضها بدل رقمها التقديري.
            // مفتاحها نفس مفتاح الأمر في الطابور، فبتفضل مربوطة بالأمر نفسه.
            let settledSaved = 0;
            try {
                const settledKey = `orders_settled:${agency_key}`;
                const rows = (b && b.settled && typeof b.settled === 'object') ? b.settled : {};
                const keys = Array.isArray(rows) ? rows.map((x, i) => [String((x && x.id) || ''), x]) : Object.keys(rows).map(k => [k, rows[k]]);
                for (const [sid, val] of keys) {
                    const key = String(sid || '').trim();
                    if (!key) continue;
                    await redis.hset(settledKey, { [key]: JSON.stringify(val) });
                    settledSaved++;
                }
                if (settledSaved > 0) await redis.expire(settledKey, 60 * 60 * 24 * 90);
            } catch (e) { console.error('settled store failed', e); }

            return sendJson(res, 200, { success: true, acked, failed, settled: settledSaved });
        }

        // تسجيل دخول الموظف المستورد من الديسكتوب
        // إعدادات الوكالة من ناحية الهاتف: سحب.
        // إرسال مستند PDF على واتساب كملف (مش نص) عبر WhatsApp Cloud API.
        // الملف بيتولّد على الكمبيوتر من محرك الطباعة، والسيرفر بيرفعه ويبعته — مفيش أي حساب أو توليد مستند هنا.
        // واتساب بيسمح بملف داخل نافذة محادثة مفتوحة (24 ساعة) أو بقالب معتمد؛ لو الاتنين مش متاحين
        // بنرجّع sent:false بسبب واضح، والكمبيوتر بيسلّم المستخدم الملف جاهز يبعته بنفسه.
        if (pathname === '/api/mobile/whatsapp-document' && req.method === 'POST') {
            const body = await readJson(req);
            const key = String(body.key || '').trim();
            if (!key) return sendJson(res, 400, { success: false, sent: false, reason: 'كود الوكالة مطلوب.' });
            if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, sent: false, reason: 'كود الوكالة غير معروف.' });

            const to = String(body.phone || '').replace(/[^0-9]/g, '');
            const filename = String(body.filename || 'document.pdf').slice(0, 120);
            const caption = String(body.caption || '').slice(0, 900);
            const pdf = String(body.pdf || '');
            if (to.length < 8) return sendJson(res, 200, { success: false, sent: false, reason: 'رقم واتساب العميل غير صالح.' });
            if (!pdf) return sendJson(res, 200, { success: false, sent: false, reason: 'الملف فاضي.' });

            const buf = Buffer.from(pdf, 'base64');
            if (!buf.length || buf.slice(0, 4).toString() !== '%PDF') {
                return sendJson(res, 200, { success: false, sent: false, reason: 'الملف مش PDF صالح.' });
            }

            if (!process.env.WA_PHONE_ID || !process.env.WA_TOKEN) {
                return sendJson(res, 200, { success: false, sent: false, reason: 'إرسال الملفات على واتساب غير مظبوط على السيرفر (WA_PHONE_ID / WA_TOKEN).' });
            }

            const ver = process.env.WA_API_VERSION || 'v23.0';
            try {
                const form = new FormData();
                form.append('messaging_product', 'whatsapp');
                form.append('type', 'application/pdf');
                form.append('file', new Blob([buf], { type: 'application/pdf' }), filename);
                const up = await fetch(`https://graph.facebook.com/${ver}/${process.env.WA_PHONE_ID}/media`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${process.env.WA_TOKEN}` },
                    body: form
                });
                const upJson = await up.json().catch(() => ({}));
                if (!up.ok || !upJson.id) {
                    return sendJson(res, 200, { success: false, sent: false, reason: `رفع الملف مرفوض: ${(upJson && upJson.error && upJson.error.message) || up.status}` });
                }

                const send = await fetch(`https://graph.facebook.com/${ver}/${process.env.WA_PHONE_ID}/messages`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${process.env.WA_TOKEN}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        messaging_product: 'whatsapp',
                        to,
                        type: 'document',
                        document: { id: upJson.id, filename, caption }
                    })
                });
                const sJson = await send.json().catch(() => ({}));
                if (!send.ok) {
                    const code = sJson && sJson.error ? sJson.error.code : 0;
                    const reason = (code === 131047 || code === 470)
                        ? 'الرقم مش في نافذة محادثة مفتوحة (24 ساعة) ومفيش قالب معتمد للملفات، فواتساب مش بيسمح بإرسال الملف تلقائياً الآن.'
                        : `واتساب رفض الإرسال: ${(sJson && sJson.error && sJson.error.message) || send.status}`;
                    return sendJson(res, 200, { success: false, sent: false, reason });
                }

                return sendJson(res, 200, { success: true, sent: true, id: (sJson && sJson.messages && sJson.messages[0] && sJson.messages[0].id) || '' });
            } catch (e) {
                return sendJson(res, 200, { success: false, sent: false, reason: 'تعذّر الوصول لواتساب: ' + ((e && e.message) || 'خطأ غير معروف') });
            }
        }

        // السعر المقترح لسطر بيع: نفس قواعد الديسكتوب (آخر سعر بيع للعميل > مستوى سعره > سعر الصنف).
        // قراءة فقط: لا تكتب أي أمر ولا تغيّر أي بيانات، وردّها للهاتف والويب ليعرضوا نفس سعر الديسكتوب.
        if (pathname === '/api/prices/suggest' && req.method === 'GET') {
            const key = String(query.key || req.headers['x-api-key'] || '').trim();
            if (!key) return sendJson(res, 400, { success: false, reason: 'كود الوكالة مطلوب.' });
            if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, reason: 'كود الوكالة غير معروف.' });

            const customer = String(query.customer || '').trim();
            const item = String(query.item || '').trim();
            if (!item) return sendJson(res, 400, { success: false, reason: 'اسم الصنف مطلوب.' });

            const data = await redis.get(`agency:${key}`);
            if (!data) return sendJson(res, 404, { success: false, reason: 'لا توجد بيانات مزامنة لهذه الوكالة بعد.' });

            const pick = (o, a, b) => (o && o[a] !== undefined ? o[a] : (o ? o[b] : undefined));
            const levels = Array.isArray(data.price_levels) ? data.price_levels : [];
            const items = Array.isArray(data.items) ? data.items : [];
            const customers = Array.isArray(data.customers) ? data.customers : [];
            const itemLevelPrices = Array.isArray(data.item_level_prices) ? data.item_level_prices : [];
            const lastPrices = Array.isArray(data.last_prices) ? data.last_prices : [];

            const it = items.find(x => String(pick(x, 'Name', 'name') || '') === item);
            const cust = customer ? customers.find(x => String(pick(x, 'Name', 'name') || '') === customer) : null;
            const defaultLevel = levels.find(l => pick(l, 'IsDefault', 'isDefault') === true) || levels[0] || null;
            const custLevelId = cust ? pick(cust, 'PriceLevelId', 'priceLevelId') : null;
            const level = (custLevelId ? levels.find(l => Number(pick(l, 'Id', 'id')) === Number(custLevelId)) : null) || defaultLevel;
            const levelId = level ? Number(pick(level, 'Id', 'id')) : -1;

            const levelRow = itemLevelPrices.find(r => String(pick(r, 'Item', 'item') || '') === item && Number(pick(r, 'LevelId', 'levelId')) === levelId);
            const lastRow = lastPrices.find(r => String(pick(r, 'c', 'C') || '') === customer && String(pick(r, 'i', 'I') || '') === item);

            const lastPrice = lastRow && Number(pick(lastRow, 'p', 'P')) > 0 ? Number(pick(lastRow, 'p', 'P')) : null;
            const levelPrice = levelRow && Number(pick(levelRow, 'Price', 'price')) > 0 ? Number(pick(levelRow, 'Price', 'price')) : null;
            const defaultPrice = it ? Number(pick(it, 'DefaultPrice', 'defaultPrice') || 0) : 0;

            let price = 0;
            let source = 'none';
            if (lastPrice) { price = lastPrice; source = 'last_sale'; }
            else if (levelPrice) { price = levelPrice; source = 'customer_level'; }
            else if (defaultPrice > 0) { price = defaultPrice; source = 'item_default'; }

            return sendJson(res, 200, {
                success: true,
                price: Math.round(price * 100) / 100,
                source,
                level: level ? String(pick(level, 'Name', 'name') || '') : null,
                last_price: lastPrice,
                last_date: lastRow ? String(pick(lastRow, 'd', 'D') || '') : null,
                item_found: Boolean(it),
            });
        }

        if (pathname === '/api/mobile/settings' && req.method === 'GET') {
            const agency_key = String(query.key || req.headers['x-api-key'] || '').trim();
            if (!agency_key) return sendJson(res, 400, { success: false, message: "كود الوكالة مطلوب." });
            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: "كود الوكالة غير معروف أو غير مصرح." });
            }

            const agency = (await redis.get(`agency:${agency_key}`)) || {};
            return sendJson(res, 200, { success: true, settings: agency.settings || {} });
        }

        // إعدادات الوكالة من ناحية الهاتف: رفع الإعدادات اللي اتغيّرت على الهاتف.
        // الهاتف مش بيرفع الحركات للسحابة (الرفع للسيرفر المحلي فقط)، لكن الإعدادات بتتبادل
        // من هنا عشان تفضل شغالة لما يكون بره شبكة المحل.
        if (pathname === '/api/mobile/settings' && req.method === 'POST') {
            let b = {};
            try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }

            const agency_key = String(b.agency_key || b.key || req.headers['x-api-key'] || '').trim();
            if (!agency_key) return sendJson(res, 400, { success: false, message: "كود الوكالة مطلوب." });
            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: "كود الوكالة غير معروف أو غير مصرح." });
            }
            // الباقة: القرار على السيرفر — الويب والمزامنة من الباقة ٢، الموبايل من الكامل.
            const deniedPerm = await licensing.deniedFor(agency_key, ["Feature_Mobile"]);
            if (deniedPerm.length) {
                return sendJson(res, 403, licensing.lockedPayload(deniedPerm));
            }

            const agency = (await redis.get(`agency:${agency_key}`)) || {};
            const merged = mergeSettings(agency.settings, b.settings);
            agency.settings = merged;
            agency.last_settings_sync = new Date().toISOString();
            await redis.set(`agency:${agency_key}`, agency);

            const applied = Object.keys(b.settings || {}).length;
            return sendJson(res, 200, { success: true, applied, message: 'تم استقبال إعدادات الهاتف.' });
        }

        if (pathname === '/api/web/user-login' && req.method === 'POST') {
            // حد للمحاولات: كان تسجيل دخول مستخدمي الويب بلا أي حد، وأي حد معاه كود الوكالة واسم مستخدم
            // (الاتنين متاحين من قسم Users) كان يقدر يجرّب باسوردات بلا ردع. نفس حد /api/login.
            if (!(await rateLimit(req, 'web-user-login', 20))) return sendJson(res, 429, { success: false, message: 'محاولات كثيرة، حاول لاحقاً.' });
            let b = await readJson(req);
            let agency_key = String(b.agency_key || '').trim();
            const username = String(b.username || '').trim();
            const password = String(b.password || '');
            // البوابة بقت تُفتح بجلسة بلا مفتاح في الرابط: لو الطلب جاء بلا كود وكالة،
            // كود الوكالة يُقرأ من حساب صاحب الوكالة نفسه بدل ما الدخول يفشل.
            if (!agency_key && username) {
                const acct = await redis.get(`user:${username.toLowerCase()}`);
                if (acct && acct.agency_key) agency_key = String(acct.agency_key).trim();
            }
            if (!agency_key) return sendJson(res, 400, { success: false, message: 'أدخل كود الوكالة، أو سجّل بحساب صاحب الوكالة.' });
            const deniedPerm = await licensing.deniedFor(agency_key, ["Feature_Web"]);
            if (deniedPerm.length) {
                return sendJson(res, 403, licensing.lockedPayload(deniedPerm));
            }

            if (!(await gateAgency(agency_key)).ok) return payRequired(res, agency_key);

            const data = await redis.get(`agency:${agency_key}`);
            const owner = await redis.get(`keyidx:${agency_key}`);
            const ownerUser = owner ? await redis.get(`user:${owner}`) : null;

            const cleanUser = username.toLowerCase();
            const syncedUsers = data && Array.isArray(data.users) ? data.users : [];

            const matchedUser = syncedUsers.find(u => {
                const uName = String(u.Username || u.username || '').toLowerCase();
                const fName = String(u.FullName || u.fullName || u.full_name || '').toLowerCase();
                return uName === cleanUser || fName === cleanUser;
            });

            if (matchedUser) {
                // موظف موقوف على الكمبيوتر ما يدخلش بوابة الويب. الكمبيوتر بيرفضه في الدخول، لكن البوابة
                // كانت بتقبله من لقطة المزامنة الأخيرة: يعني الفصل ما بيسريش غير لما تيجي مزامنة جديدة،
                // وما بيجيش أبداً لو الكمبيوتر وقف. الغياب الكامل للحقل (لقطة قديمة) ما بيترفضش عشان ما
                // نكسرش وكالات على نسخة قديمة؛ الرفض بس لما اللقطة تقول صراحة إنه غير نشط.
                const activeFlag = matchedUser.IsActive !== undefined ? matchedUser.IsActive
                    : (matchedUser.is_active !== undefined ? matchedUser.is_active : matchedUser.Isactive);
                if (activeFlag === false || activeFlag === 0 || String(activeFlag).toLowerCase() === 'false') {
                    return sendJson(res, 403, { success: false, message: 'هذا المستخدم موقوف على الكمبيوتر، فمينفعش الدخول من بوابة الويب. راجعه من شاشة المستخدمين.' });
                }

                const passHash = matchedUser.PasswordHash || matchedUser.password_hash || matchedUser.passwordHash;
                if (!verifyDesktopPassword(password, passHash)) {
                    return sendJson(res, 401, { success: false, message: "كلمة المرور غير صحيحة." });
                }
                const mu = {
                    id: matchedUser.Id || matchedUser.id || 1,
                    username: matchedUser.Username || matchedUser.username,
                    full_name: matchedUser.FullName || matchedUser.fullName || matchedUser.full_name,
                    role: matchedUser.Role || matchedUser.role || 'محاسب',
                    job_title: matchedUser.JobTitle || matchedUser.job_title || 'محاسب',
                    perms: matchedUser.ServerPermissions ?? matchedUser.serverPermissions ?? matchedUser.Permissions ?? matchedUser.permissions ?? null
                };
                const sessionToken = makeToken(agency_key, mu);
                res.setHeader('Set-Cookie', sessionCookieHeader(req, sessionToken));
                return sendJson(res, 200, {
                    success: true,
                    token: sessionToken,
                    // توكن أوامر بنفس طريقة الهاتف: بوابة الويب بتكتب في نفس طابور الأوامر.
                    // من غير رقم مستخدم مزامن على الكمبيوتر ما بنصدرش توكن (الأمر كان هيترفض هناك).
                    ops_token: opsTokenFor(agency_key, opsUserIdOf(matchedUser), mu.username),
                    ops_user_id: opsUserIdOf(matchedUser),
                    user: Object.assign({}, mu, { privileged: isPrivileged(mu.role, mu.job_title) })
                });
            }

            if (ownerUser && (ownerUser.username.toLowerCase() === cleanUser || cleanUser === 'admin')) {
                const hash = await hashPassword(password, ownerUser.salt);
                if (hash === ownerUser.password_hash) {
                    const ou = { id: 1, username: ownerUser.username, full_name: `${ownerUser.agency_name} (المدير العام)`, role: 'admin', job_title: 'مدير عام' };
                    // حساب صاحب الوكالة السحابي مش بالضرورة له صف مستخدم على الكمبيوتر. توكن الأوامر
                    // لازم رقم مستخدم حقيقي، فبندوّر على نفس الاسم في مستخدمي الوكالة المزامنين؛ لو مفيش
                    // ما بنصدرش توكن، والشاشة تقول للمستخدم يسجّل بحساب موظف من البرنامج.
                    const ownerLinked = syncedUsers.find(u => String(u.Username || u.username || '').trim().toLowerCase() === String(ownerUser.username || '').trim().toLowerCase());
                    const ownerOpsId = opsUserIdOf(ownerLinked);
                    const ownerToken = makeToken(agency_key, ou);
                    res.setHeader('Set-Cookie', sessionCookieHeader(req, ownerToken));
                    return sendJson(res, 200, {
                        success: true,
                        token: ownerToken,
                        ops_token: opsTokenFor(agency_key, ownerOpsId, ownerUser.username),
                        ops_user_id: ownerOpsId,
                        user: Object.assign({}, ou, { privileged: true })
                    });
                }
            }

            return sendJson(res, 401, { success: false, message: "بيانات الدخول غير صحيحة." });
        }

        // خروج الويب: الكوكي HttpOnly فالمتصفح ما يقدرش يمسحها بنفسه، ولازم السيرفر يمسحها.
        if (pathname === '/api/web/logout' && req.method === 'POST') {
            res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
            return sendJson(res, 200, { success: true });
        }

        // ===== بوابة الويب على قناة الأوامر =====
        // الشاشة بتبعت زر الويب (action_type) + توكن أوامر + جلسة. السيرفر بيترجم الزر لأمر موجود
        // (lib/webops) ويحفظه في نفس طابور الهاتف (opsq)، والكمبيوتر بينفّذه بنفس الكود والصلاحيات.
        // قرار صاحب العمل: الويب عرض فقط. أي كتابة من صفحة الويب تترفض هنا في السيرفر.
        if (pathname === '/api/web/ops' && req.method === 'POST') {
            const tierKeyEarly = String(query.key || req.headers['x-api-key'] || req.headers['x-agency-key'] || '').trim();
            if (tierKeyEarly) {
                const deniedEarly = await licensing.deniedFor(tierKeyEarly, ["Feature_Web"]);
                if (deniedEarly.length) return sendJson(res, 403, licensing.lockedPayload(deniedEarly));
            }

            let webBody = null;
            if (!WEB_WRITES_ENABLED) {
                // قرار صاحب العمل (ديسمبر 2026): الكتابة من الويب تتقبل في الفواتير الصفرية بس.
                // بنترجم الزر لأمر الكمبيوتر الأول، وبعدين نحكم على إجمالي الفاتورة.
                let body = {};
                try { body = await readJson(req); } catch (e) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }
                webBody = body;
                const tierKeyBody = String(body.agency_key || body.key || '').trim();
                if (tierKeyBody) {
                    const deniedBody = await licensing.deniedFor(tierKeyBody, ["Feature_Web"]);
                    if (deniedBody.length) return sendJson(res, 403, licensing.lockedPayload(deniedBody));
                }
                // البند المقفول في الترخيص يترفض برسالة الترقية قبل أي قرار تاني (مش «هتبقى متاحة قريباً»).
                const deniedGateAction = await licenceDeniedForAction(tierKeyBody || tierKeyEarly, body.action_type);
                if (deniedGateAction.length) return sendJson(res, 403, licensing.lockedPayload(deniedGateAction));
                const mappedGate = webops.mapAction(String(body.action_type || ''), body.data || {});
                const gate = mappedGate.error
                    ? { allow: false, code: 'unknown_action', message: mappedGate.error.message }
                    : writeGate.decide({ action: mappedGate.opType, payload: mappedGate.payload }, await redis.get(`agency:${String(body.agency_key || body.key || '').trim()}`));
                if (!gate.allow) {
                    console.warn('[web-zero-only] rejected write op', { code: gate.code, at: new Date().toISOString() });
                    return sendJson(res, 403, { success: false, code: gate.code, message: gate.message });
                }
            }
            return handleWebOps(req, res, webBody);
        }

        // نتيجة الأمر بعد ما الكمبيوتر ينفّذه: done / rejected / pending.
        // خريطة أعلام الكتابة: الشاشات بتقراها عشان الزرار يظهر مقفول ب🔒 أو مفتوح،
        // من غير ما نعيد بناء الشاشة لما نفتح عملية.
        if (pathname === '/api/web/write-flags' && req.method === 'GET') {
            return sendJson(res, 200, { success: true, flags: writeGate.flags(), locked_message: writeGate.LOCKED_MESSAGE });
        }

        if (pathname === '/api/web/ops/results' && req.method === 'GET') {
            const agency_key = String(query.key || req.headers['x-agency-key'] || '').trim();
            if (!agency_key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });
            }

            const opsToken = opsRelay.verifyToken(req.headers['x-ops-token'], agency_key);
            if (!opsToken) {
                return sendJson(res, 401, { success: false, code: 'ops_token_required', message: 'جلسة الأوامر غير صالحة أو منتهية. سجّل الدخول من جديد.' });
            }

            const ids = String(query.ids || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 50);
            const results = ids.length ? await opsRelay.readResults(agency_key, ids) : [];
            const status = await opsRelay.statusOf(agency_key);
            return sendJson(res, 200, { success: true, results, desktop_online: status.desktop_online, last_pull_at: status.last_pull_at });
        }

        // المسار القديم باقي كاسم بديل لنفس الدالة: أي صفحة قديمة مخزَّنة عند المستخدم
        // بتكتب في نفس طابور الأوامر بدل طابور تاني، فما بقاش فيه مسار كتابة موازي.
        if (pathname === '/api/web/create-action' && req.method === 'POST') {
            if (!WEB_WRITES_ENABLED) {
                console.warn('[web-readonly] rejected create-action', { at: new Date().toISOString() });
                return sendJson(res, 403, {
                    success: false,
                    code: 'web_read_only',
                    message: 'الميزة دي هتبقى متاحة في التحديثات القادمة.'
                });
            }
            return handleWebOps(req, res);
        }

        // إعادة محاولة أمر فشل على الكمبيوتر: يُرجَع من orders_failed إلى الطابور بنفس محتواه،
        // وتُمسح محاولاته وسببه. الجلسة مطلوبة، والأمر لازم يكون في قائمة الفاشلة فعلاً.
        if (pathname === '/api/web/orders/retry' && req.method === 'POST' && !WEB_WRITES_ENABLED) {
            return sendJson(res, 403, {
                success: false,
                code: 'web_read_only',
                message: 'الميزة دي هتبقى متاحة في التحديثات القادمة.'
            });
        }

        if (pathname === '/api/web/orders/retry' && req.method === 'POST') {
            let rb = {};
            try { rb = await readJson(req); } catch (e) { return sendJson(res, 400, { success: false, message: 'جسم الطلب غير صالح.' }); }
            const agency_key = String(rb.agency_key || rb.key || '').trim();
            const orderId = String(rb.id || '').trim();
            if (!agency_key || !orderId) return sendJson(res, 400, { success: false, message: 'بيانات ناقصة.' });
            if (!(await requireKnownAgencyKey(agency_key))) {
                return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });
            }
            // الباقة: القرار على السيرفر — الويب والمزامنة من الباقة ٢، الموبايل من الكامل.
            const deniedPerm = await licensing.deniedFor(agency_key, ["Feature_Web"]);
            if (deniedPerm.length) {
                return sendJson(res, 403, licensing.lockedPayload(deniedPerm));
            }
            const rs = verifySession(rb.token || req.headers['x-session-token'], agency_key);
            if (!rs || !rs.p) return sendJson(res, 403, { success: false, message: 'غير مصرح. سجّل الدخول بحساب مدير.' });

            const failedKey = `orders_failed:${agency_key}`;
            const body = await redis.hget(failedKey, orderId);
            if (!body) return sendJson(res, 404, { success: false, message: 'الأمر غير موجود في قائمة الفاشلة (ربما أُعيد بالفعل).' });

            await redis.rpush(`orders_queue:${agency_key}`, typeof body === 'string' ? body : JSON.stringify(body));
            await redis.hdel(failedKey, orderId);
            await redis.hdel(`orders_errors:${agency_key}`, orderId);
            await redis.hdel(`orders_attempts:${agency_key}`, orderId);
            await redis.hdel(`orders_inflight:${agency_key}`, orderId);
            await redis.hdel(`orders_inflight_at:${agency_key}`, orderId);

            return sendJson(res, 200, { success: true, message: 'تمت إعادة الأمر إلى قائمة المزامنة.' });
        }




        // تصدير الشاشة CSV: نفس الفلاتر والترتيب ونفس الأعمدة المعلنة في السجل، عشان اللي بيصدّر
        // يطلع بنفس اللي شايفه على الشاشة بالظبط.
        if (pathname === '/api/web/screen.csv' && req.method === 'GET') {
            const agency_key = String(query.key || '').trim();
            const session = verifySession(sessionTokenFromRequest(req) || req.headers['x-session-token'], agency_key);
            if (!session) return sendJson(res, 401, { success: false, message: 'سجّل الدخول الأول.' });

            const screen = screens.getScreen(query.screen);
            if (!screen) return sendJson(res, 404, { success: false, message: 'شاشة غير معروفة.' });

            const rawRole = String(session.r || session.role || '').trim();
            const role = /admin|مدير/i.test(rawRole) ? 'admin'
                : /manager|مشرف/i.test(rawRole) ? 'manager'
                : /account|محاسب/i.test(rawRole) ? 'accountant'
                : 'viewer';
            if (!screen.roles.includes(role)) return sendJson(res, 403, { success: false, message: 'الشاشة دي مش متاحة لدورك.' });

            const agency = await redis.get(`agency:${agency_key}`);
            let rows = agency && Array.isArray(agency[screen.table]) ? agency[screen.table] : null;
            if (rows === null && screen.source === 'ref') {
                try {
                    const sec = await redis.get(`ref:${agency_key}:sec:${screen.table}`);
                    if (sec && Number(sec.parts) > 0) {
                        let text = '';
                        for (let i = 0; i < Number(sec.parts); i++) {
                            let chunk = await redis.get(`ref:${agency_key}:${screen.table}:${i}`);
                            if (typeof chunk !== 'string') chunk = JSON.stringify(chunk);
                            if (chunk.startsWith('J')) chunk = chunk.slice(1);
                            text += chunk;
                        }
                        const parsed = JSON.parse(text);
                        rows = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.rows) ? parsed.rows : null);
                    }
                } catch { rows = null; }
            }
            if (!rows) rows = [];

            const q = String(query.q || '').trim();
            const from = String(query.from || '').trim();
            const to = String(query.to || '').trim();
            let filtered = rows;
            if (q) {
                const lower = q.toLowerCase();
                filtered = filtered.filter(r => screen.columns.some(c => String(r[c.field] ?? '').toLowerCase().includes(lower)));
            }
            const dateField = (screen.columns.find(c => c.type === 'date') || {}).field;
            if (dateField && (from || to)) {
                filtered = filtered.filter(r => {
                    const d = String(r[dateField] ?? '').slice(0, 10);
                    if (!d) return false;
                    if (from && d < from) return false;
                    if (to && d > to) return false;
                    return true;
                });
            }

            const cell = v => {
                const s2 = v === null || v === undefined ? '' : String(v);
                return '"' + s2.replace(/"/g, '""') + '"';
            };
            const header = screen.columns.map(c => cell(c.label)).join(',');
            const body = filtered.map(r => screen.columns.map(c => cell(r[c.field])).join(',')).join('\r\n');
            const csv = '\uFEFF' + header + '\r\n' + body; // BOM عشان Excel يقرأ العربي صح

            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="mizan-${screen.key}.csv"`);
            res.setHeader('Cache-Control', 'no-store');
            res.end(csv);
            return true;
        }




        // صفحة التقارير: قايمة التقارير + مدى تواريخ، والنتيجة بجدول وإجماليات — نفس مقاس الآيفون.
        if (pathname === '/reports' && req.method === 'GET') {
            const agency_key = String(query.key || '').trim();
            const session = verifySession(sessionTokenFromRequest(req) || req.headers['x-session-token'], agency_key);
            if (!session) {
                res.statusCode = 302;
                res.setHeader('Location', '/login?key=' + encodeURIComponent(agency_key));
                res.end();
                return true;
            }

            if (terms.shouldAsk(await terms.acceptedVersion(agency_key))) {
                return sendHtml(res, 200, termsPage(agency_key));
            }

            const reports = require('../lib/reports');
            const agency = await redis.get(`agency:${agency_key}`) || {};
            const rawRole = String(session.r || session.role || '').trim();
            const role = /admin|مدير/i.test(rawRole) ? 'admin' : /manager|مشرف/i.test(rawRole) ? 'manager'
                : /account|محاسب/i.test(rawRole) ? 'accountant' : 'viewer';
            const allowed = reports.REPORTS.filter(r => r.roles.includes(role));

            const wanted = String(query.name || '').trim();
            const current = reports.get(wanted) || allowed[0] || null;
            const from = String(query.from || '').trim();
            const to = String(query.to || '').trim();

            const fmt = (v, type) => {
                if (v === null || v === undefined || v === '') return '—';
                if (type === 'money') return Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                return esc(String(v));
            };

            let resultHtml = '';
            if (current && current.roles.includes(role)) {
                const readRef = async (section) => {
                    try {
                        const sec = await redis.get(`ref:${agency_key}:sec:${section}`);
                        if (!sec || !(Number(sec.parts) > 0)) return [];
                        let text = '';
                        for (let i = 0; i < Number(sec.parts); i++) {
                            let chunk = await redis.get(`ref:${agency_key}:${section}:${i}`);
                            if (typeof chunk !== 'string') chunk = JSON.stringify(chunk);
                            if (chunk.startsWith('J')) chunk = chunk.slice(1);
                            text += chunk;
                        }
                        const parsed = JSON.parse(text);
                        return Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.rows) ? parsed.rows : []);
                    } catch { return []; }
                };

                const out = current.run({
                    sales: agency.recent_sales || [], collections: agency.collections || [],
                    expenses: agency.expenses || [], purchases: agency.purchases || [], crates: agency.crates || [],
                    customers: agency.customers || [], suppliers: agency.suppliers || [],
                    accounts: await readRef('ChartOfAccounts'), entries: await readRef('JournalEntries'),
                    lines: await readRef('JournalEntryLines'), agencyName: agency.agency_name || '',
                }, { from, to });

                const head = out.columns.map(c => `<th>${esc(c.label)}</th>`).join('');
                const body = out.rows.map(r => '<tr>' + out.columns.map(c => {
                    const isMoney = c.type === 'money';
                    return `<td dir="${isMoney || c.type === 'ltr' || c.type === 'number' ? 'ltr' : 'rtl'}" class="${isMoney ? 'money' : ''}" style="${r.strong ? 'font-weight:800;color:#D4AF37' : ''}">${fmt(r[c.field], c.type)}</td>`;
                }).join('') + '</tr>').join('');
                resultHtml = `<div class="card"><h3>${esc(current.title)}</h3><div class="tablewrap"><table><thead><tr>${head}</tr></thead><tbody>${body || `<tr><td colspan="${out.columns.length}">مفيش بيانات في الفترة.</td></tr>`}</tbody></table></div></div>`;
            }

            const options = allowed.map(r => `<option value="${esc(r.key)}"${current && r.key === current.key ? ' selected' : ''}>${esc(r.title)}</option>`).join('');
            const body = `<div class="wrap">
              <header><div class="brand">${esc(agency.agency_name || 'ميزان')}</div><div class="who">${esc(session.n || '')} — عرض فقط</div></header>
              <div style="margin:0 2px 8px"><a class="back" href="/screens?key=${encodeURIComponent(agency_key)}">الشاشات</a><span style="color:#6B5B3E;margin:0 8px">·</span><a class="back" href="/reports?key=${encodeURIComponent(agency_key)}">التقارير</a></div>
              <form class="filters" method="get" action="/reports">
                <input type="hidden" name="key" value="${esc(agency_key)}">
                <select name="name" onchange="this.form.submit()">${options}</select>
                <input type="text" name="from" value="${esc(from)}" placeholder="من: سنة-شهر-يوم" inputmode="numeric" dir="ltr">
                <input type="text" name="to" value="${esc(to)}" placeholder="إلى: سنة-شهر-يوم" inputmode="numeric" dir="ltr">
                <button type="submit">اعرض</button>
              </form>
              ${resultHtml || '<div class="card"><p>مفيش تقارير متاحة لدورك.</p></div>'}
            </div>`;
            return sendHtml(res, 200, shell('تقارير ميزان', body));
        }


        // ملف تعريف التطبيق على الآيفون: «إضافة إلى الشاشة الرئيسية» بيفتح على الشاشات بملء الشاشة.
        // أيقونة التطبيق: آيفون بيطلب apple-touch-icon، وأندرويد بيقراها من الmanifest.
        if (pathname === '/icon-180.png' || pathname === '/apple-touch-icon.png'
            || pathname === '/apple-touch-icon-precomposed.png' || pathname === '/icon-512.png') {
            const buf = iconPng(pathname === '/icon-512.png' ? 512 : 180);
            res.statusCode = 200;
            res.setHeader('Content-Type', 'image/png');
            res.setHeader('Cache-Control', 'public, max-age=604800');
            return res.end(buf);
        }

        if (pathname === '/manifest.webmanifest') {
            return sendJson(res, 200, {
                name: 'ميزان — شاشات الوكالة',
                short_name: 'ميزان',
                start_url: '/screens',
                display: 'standalone',
                background_color: '#200308',
                theme_color: '#2A040B',
                dir: 'rtl',
                lang: 'ar',
                icons: [
                    { src: '/icon-180.png', sizes: '180x180', type: 'image/png' },
                    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
                ],
            });
        }

        // ===== التقارير المركّبة (المرحلة 3): حساب على السيرفر من نفس لقطة السحابة =====
        // كل تقرير دالة صافية على البيانات: مدخلات = صفوف اللقطة + الفترة، مخرجات = صفوف وإجماليات.
        if (pathname === '/api/web/report' && req.method === 'GET') {
            const agency_key = String(query.key || '').trim();
            const session = verifySession(sessionTokenFromRequest(req) || req.headers['x-session-token'], agency_key);
            if (!session) return sendJson(res, 401, { success: false, message: 'سجّل الدخول الأول.' });

            const reports = require('../lib/reports');
            const name = String(query.name || '').trim();
            const rep = reports.get(name);
            if (!rep) return sendJson(res, 404, { success: false, message: 'تقرير غير معروف: ' + name });

            const rawRole = String(session.r || session.role || '').trim();
            const role = /admin|مدير/i.test(rawRole) ? 'admin' : /manager|مشرف/i.test(rawRole) ? 'manager'
                : /account|محاسب/i.test(rawRole) ? 'accountant' : 'viewer';
            if (!rep.roles.includes(role)) return sendJson(res, 403, { success: false, message: 'التقرير ده مش متاح لدورك.' });

            const agency = await redis.get(`agency:${agency_key}`) || {};
            const from = String(query.from || '').trim();
            const to = String(query.to || '').trim();

            // أقسام المرجعيات بتتقرأ بنفس طريقة الشاشات
            const readRef = async (section) => {
                try {
                    const sec = await redis.get(`ref:${agency_key}:sec:${section}`);
                    if (!sec || !(Number(sec.parts) > 0)) return [];
                    let text = '';
                    for (let i = 0; i < Number(sec.parts); i++) {
                        let chunk = await redis.get(`ref:${agency_key}:${section}:${i}`);
                        if (typeof chunk !== 'string') chunk = JSON.stringify(chunk);
                        if (chunk.startsWith('J')) chunk = chunk.slice(1);
                        text += chunk;
                    }
                    const parsed = JSON.parse(text);
                    return Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.rows) ? parsed.rows : []);
                } catch { return []; }
            };

            const data = {
                sales: agency.recent_sales || [],
                collections: agency.collections || [],
                expenses: agency.expenses || [],
                purchases: agency.purchases || [],
                crates: agency.crates || [],
                customers: agency.customers || [],
                suppliers: agency.suppliers || [],
                accounts: await readRef('ChartOfAccounts'),
                entries: await readRef('JournalEntries'),
                lines: await readRef('JournalEntryLines'),
                agencyName: agency.agency_name || '',
            };

            const result = rep.run(data, { from, to });
            return sendJson(res, 200, { success: true, name, title: rep.title, from, to, ...result });
        }

        // نسخة الطباعة / PDF: نفس البيانات والفلاتر، بس بتخطيط ورقة (أبيض، A4، كل الأعمدة).
        // iOS بيحوّلها PDF من «مشاركة → طباعة» أو «حفظ في الملفات»، فمفيش مكتبة PDF على السيرفر.
        if (pathname === '/screens.print' && req.method === 'GET') {
            const agency_key = String(query.key || '').trim();
            const session = verifySession(sessionTokenFromRequest(req) || req.headers['x-session-token'], agency_key);
            if (!session) return sendJson(res, 401, { success: false, message: 'سجّل الدخول الأول.' });

            const screen = screens.getScreen(query.screen);
            if (!screen) return sendJson(res, 404, { success: false, message: 'شاشة غير معروفة.' });

            const rawRole = String(session.r || session.role || '').trim();
            const role = /admin|مدير/i.test(rawRole) ? 'admin' : /manager|مشرف/i.test(rawRole) ? 'manager'
                : /account|محاسب/i.test(rawRole) ? 'accountant' : 'viewer';
            if (!screen.roles.includes(role)) return sendJson(res, 403, { success: false, message: 'الشاشة دي مش متاحة لدورك.' });

            const agency = await redis.get(`agency:${agency_key}`) || {};
            let rows = Array.isArray(agency[screen.table]) ? agency[screen.table] : null;
            if (rows === null && screen.source === 'ref') {
                try {
                    const sec = await redis.get(`ref:${agency_key}:sec:${screen.table}`);
                    if (sec && Number(sec.parts) > 0) {
                        let text = '';
                        for (let i = 0; i < Number(sec.parts); i++) {
                            let chunk = await redis.get(`ref:${agency_key}:${screen.table}:${i}`);
                            if (typeof chunk !== 'string') chunk = JSON.stringify(chunk);
                            if (chunk.startsWith('J')) chunk = chunk.slice(1);
                            text += chunk;
                        }
                        const parsed = JSON.parse(text);
                        rows = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.rows) ? parsed.rows : null);
                    }
                } catch { rows = null; }
            }
            if (!rows) rows = [];

            const q = String(query.q || '').trim();
            const from = String(query.from || '').trim();
            const to = String(query.to || '').trim();
            const customer = String(query.customer || '').trim();
            const pay = String(query.pay || '').trim();
            const status = String(query.status || '').trim();

            let filtered = rows;
            if (q) {
                const lower = q.toLowerCase();
                filtered = filtered.filter(r => screen.columns.some(c => String(r[c.field] ?? '').toLowerCase().includes(lower)));
            }
            const dateField = (screen.columns.find(c => c.type === 'date') || {}).field;
            if (dateField && (from || to)) {
                filtered = filtered.filter(r => {
                    const d = String(r[dateField] ?? '').slice(0, 10);
                    if (!d) return false;
                    if (from && d < from) return false;
                    if (to && d > to) return false;
                    return true;
                });
            }
            if (customer) filtered = filtered.filter(r => String(r.Customer ?? r.Supplier ?? '') === customer);
            if (pay) filtered = filtered.filter(r => String(r.PaymentMethod ?? '') === pay);
            if (status) filtered = filtered.filter(r => String(r.Status ?? '') === status);

            const sortField = (screen.sort && screen.sort.field) || '';
            const dir = (screen.sort && screen.sort.dir) === 'asc' ? 1 : -1;
            if (sortField) {
                filtered = filtered.slice().sort((a, b) => {
                    const an = Number(a[sortField]), bn = Number(b[sortField]);
                    if (Number.isFinite(an) && Number.isFinite(bn)) return (an - bn) * dir;
                    return String(a[sortField] ?? '').localeCompare(String(b[sortField] ?? ''), 'ar') * dir;
                });
            }

            const fmt = (v, type) => {
                if (v === null || v === undefined || v === '') return '—';
                if (type === 'money') return Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                if (type === 'bool') return (v === true || v === 1 || v === '1') ? '✔' : '—';
                return esc(String(v));
            };

            const head = screen.columns.map(c => `<th>${esc(c.label)}</th>`).join('');
            const body = filtered.map(r => '<tr>' + screen.columns.map(c => {
                const align = (c.type === 'ltr' || c.type === 'money' || c.type === 'date') ? 'ltr' : 'rtl';
                return `<td dir="${align}" class="${c.type === 'money' ? 'money' : ''}">${fmt(r[c.field], c.type)}</td>`;
            }).join('') + '</tr>').join('');

            const moneyCols = screen.columns.filter(c => c.type === 'money');
            const totals = moneyCols.map(c => {
                const sum = filtered.reduce((a, r) => a + (Number(r[c.field]) || 0), 0);
                return `<div class="tot"><span>إجمالي ${esc(c.label)}</span><b dir="ltr">${sum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b></div>`;
            }).join('');

            const rangeText = (from || to) ? `الفترة: ${from || 'البداية'} إلى ${to || 'النهاردة'}` : 'كل الفترات';
            const html = `<!DOCTYPE html><html dir="rtl" lang="ar"><head><meta charset="UTF-8">
<title>${esc(screen.title)} — ${esc(agency.agency_name || 'ميزان')}</title>
<style>
 @page { size: A4 landscape; margin: 10mm; }
 body { font-family: Tahoma, Arial, sans-serif; color: #111; margin: 0; padding: 8px; background: #fff; }
 h2 { margin: 0 0 4px; font-size: 16px; }
 .sub { font-size: 11px; color: #444; margin-bottom: 8px; }
 table { width: 100%; border-collapse: collapse; font-size: 10.5px; }
 th, td { border: 1px solid #999; padding: 4px 5px; text-align: right; }
 th { background: #eee; }
 td.money { font-variant-numeric: tabular-nums; }
 .tots { margin-top: 10px; font-size: 11.5px; }
 .tot { display: flex; justify-content: space-between; max-width: 320px; padding: 2px 0; }
 .foot { margin-top: 14px; font-size: 9.5px; color: #555; display: flex; justify-content: space-between; }
 .btn { margin-bottom: 10px; padding: 8px 14px; font-weight: bold; }
 @media print { .btn { display: none; } }
</style></head><body>
<button class="btn" onclick="window.print()">🖨️ طباعة / حفظ PDF</button>
<h2>${esc(agency.agency_name || 'ميزان')} — ${esc(screen.title)}</h2>
<div class="sub">${esc(rangeText)}${q ? ' • بحث: ' + esc(q) : ''}${customer ? ' • ' + esc(customer) : ''} — عدد السجلات: ${filtered.length}</div>
<table><thead><tr>${head}</tr></thead><tbody>${body || `<tr><td colspan="${screen.columns.length}">مفيش بيانات.</td></tr>`}</tbody></table>
<div class="tots">${totals}</div>
<div class="foot"><span>تم الإنشاء بواسطة النظام${session && session.n ? ' — ' + esc(session.n) : ''}</span><span dir="ltr">${new Date().toISOString().slice(0, 16).replace('T', ' ')}</span></div>
</body></html>`;

            return sendHtml(res, 200, html);
        }

        // ===== صفحة الشاشات العامة (HTML) — الواجهة اللي بيستخدمها الآيفون =====
        // نفس السجل ونفس الـendpoint، بس مرسومة صفحة واحدة: قايمة + فلاتر + تفاصيل.
        // ===== شاشة الأرشيف على الويب (المرحلة 4) =====
        // القايمة والفلترة من /api/archive/list (فهرس Redis)، والصور تتحمل عند الفتح من
        // /api/archive/file. مفيش أي وصول مباشر للتخزين من المتصفح.
        if (pathname === '/archive' && req.method === 'GET') {
            const agency_key = String(query.key || '').trim();
            const session = verifySession(sessionTokenFromRequest(req) || req.headers['x-session-token'], agency_key);
            if (!session) {
                res.statusCode = 302;
                res.setHeader('Location', '/login?key=' + encodeURIComponent(agency_key));
                res.end();
                return true;
            }
            const agency = await redis.get(`agency:${agency_key}`) || {};
            const rawRole = String(session.r || session.role || '').trim();
            const role = /admin|مدير/i.test(rawRole) ? 'admin' : /manager|مشرف/i.test(rawRole) ? 'manager'
                : /account|محاسب/i.test(rawRole) ? 'accountant' : 'viewer';
            if (!['admin', 'manager', 'accountant'].includes(role)) {
                return sendHtml(res, 403, shell('غير مصرح', '<div class="wrap"><p>الأرشيف مش متاح لدورك.</p></div>'));
            }
            const K = encodeURIComponent(agency_key);
            const body = `
<div class="wrap" id="arc">
  <div class="hdr"><div class="t">أرشيف الطباعة</div><div class="s" id="arcCount">…</div></div>
  <div class="nav-scroll"><a class="chip" href="/screens?key=${K}">الشاشات</a><a class="chip" href="/reports?key=${K}">التقارير</a><a class="chip on" href="/archive?key=${K}">الأرشيف</a></div>
  <div class="filters">
    <input id="q" placeholder="بحث بالاسم">
    <input id="from" type="date" aria-label="من تاريخ">
    <input id="to" type="date" aria-label="إلى تاريخ">
    <button class="btn" id="go">اعرض</button>
  </div>
  <div id="arcList"></div>
  <div id="arcView" style="display:none"></div>
</div>
<script>
const KEY='${agency_key}';
// الجلسة في كوكي HttpOnly: المتصفح بيبعتها لوحده، فمافيش توكن في الصفحة يتسرب.
const H={};
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
async function load(){
  const p=new URLSearchParams({key:KEY});
  const q=document.getElementById('q').value.trim(); if(q)p.set('q',q);
  const f=document.getElementById('from').value.trim(); if(f)p.set('from',f);
  const t=document.getElementById('to').value.trim(); if(t)p.set('to',t);
  const r=await fetch('/api/archive/list?'+p,{headers:H}); const j=await r.json();
  if(!j.success){document.getElementById('arcList').innerHTML='<div class="empty">'+esc(j.message||'تعذّر تحميل الأرشيف')+'</div>';return;}
  document.getElementById('arcCount').textContent=j.documents+' مستند · '+j.pages+' صفحة · '+(j.bytes/1048576).toFixed(1)+' ميجا · احتفاظ '+j.retention_months+' شهر';
  if(!j.items.length){document.getElementById('arcList').innerHTML='<div class="empty">مفيش مستندات في الفترة دي.</div>';return;}
  document.getElementById('arcList').innerHTML=j.items.map(it=>
    '<div class="row" data-id="'+esc(it.id)+'"><div class="r1">'+esc(it.title||it.kind)+' · '+esc(it.doc_no)+'</div>'
    +'<div class="r2">'+esc(it.party)+' · '+esc(it.date)+' · '+it.pages+' صفحة</div></div>').join('');
  document.querySelectorAll('#arcList .row').forEach(el=>el.onclick=()=>open1(el.dataset.id));
}
async function open1(id){
  const r=await fetch('/api/archive/list?key='+encodeURIComponent(KEY),{headers:H}); const j=await r.json();
  const it=(j.items||[]).find(x=>String(x.id)===String(id)); if(!it)return;
  const box=document.getElementById('arcView'); box.style.display='block';
  box.innerHTML='<div class="hdr"><div class="t">'+esc(it.title||it.kind)+'</div><div class="s">'+esc(it.party)+' · '+esc(it.doc_no)+' · '+esc(it.date)+'</div></div>'
    + it.files.map((f,i)=>'<img class="pg" loading="lazy" src="/api/archive/file?key='+encodeURIComponent(KEY)+'&id='+encodeURIComponent(it.id)+'&page='+i+'" alt="صفحة '+(i+1)+'">').join('');
  box.scrollIntoView({behavior:'smooth'});
}
document.getElementById('go').onclick=load; load();
</script>`;
            const css = `
#arc .hdr{text-align:center;margin:6px 0 12px}
#arc .hdr .t{color:#D4AF37;font-weight:800;font-size:20px;font-family:'Aref Ruqaa','Cairo',serif}
#arc .hdr .s{color:#C8B8B5;font-size:12.5px;margin-top:4px}
#arc .nav-scroll{display:flex;gap:6px;overflow-x:auto;margin-bottom:12px;padding-bottom:4px}
#arc .chip{flex:0 0 auto;padding:8px 12px;border-radius:999px;border:1.2px solid #D4AF37;color:#D4AF37;text-decoration:none;font-weight:700;font-size:12.5px;background:#2A040B}
#arc .chip.on{background:#5A0817;color:#fff}
#arc .filters{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-bottom:12px}
#arc .filters input{width:100%;box-sizing:border-box;padding:10px 8px;border-radius:8px;border:1.2px solid #D4AF37;background:#FAF4F1;color:#1E1E1E;font-family:inherit;font-weight:600;font-size:13px;min-width:0}
#arc .filters .btn{grid-column:1/-1;margin-top:0}
#arc .row{background:#2A040B;border:1.2px solid #4A1018;border-radius:10px;padding:12px;margin-bottom:8px;text-align:right;cursor:pointer}
#arc .row:hover{border-color:#D4AF37}
#arc .row .r1{color:#FAF4F1;font-weight:800;font-size:14px}
#arc .row .r2{color:#C8B8B5;font-size:12.5px;margin-top:4px}
#arc .empty{color:#C8B8B5;text-align:center;padding:20px}
#arc .pg{display:block;width:100%;max-width:640px;margin:10px auto;border:1px solid #4A1018;border-radius:6px;background:#fff}`;
            return sendHtml(res, 200, shell('أرشيف الطباعة', body, '').replace('</style>', css + '</style>'));
        }

        if (pathname === '/screens' && req.method === 'GET') {
            const agency_key = String(query.key || '').trim();
            const session = verifySession(sessionTokenFromRequest(req) || req.headers['x-session-token'], agency_key);
            if (!session) {
                res.statusCode = 302;
                res.setHeader('Location', '/login?key=' + encodeURIComponent(agency_key));
                res.end();
                return true;
            }

            if (terms.shouldAsk(await terms.acceptedVersion(agency_key))) {
                return sendHtml(res, 200, termsPage(agency_key));
            }

            const agency = await redis.get(`agency:${agency_key}`) || {};
            const rawRole = String(session.r || session.role || '').trim();
            const role = /admin|مدير/i.test(rawRole) ? 'admin'
                : /manager|مشرف/i.test(rawRole) ? 'manager'
                : /account|محاسب/i.test(rawRole) ? 'accountant'
                : 'viewer';

            const allowed = screens.SCREENS.filter(sc => sc.roles.includes(role));
            const wanted = String(query.screen || '').trim();
            const current = screens.getScreen(wanted) || allowed[0] || null;
            if (!current || !current.roles.includes(role)) {
                return sendHtml(res, 403, shell('غير مصرح', '<div class="wrap"><p>الشاشة دي مش متاحة لدورك.</p></div>'));
            }

            // نفس منطق /api/web/screen: لقطة أولاً، ثم أجزاء المرجعيات.
            let rows = Array.isArray(agency[current.table]) ? agency[current.table] : null;
            if (rows === null && Array.isArray(agency[String(current.table).toLowerCase()])) {
                rows = agency[String(current.table).toLowerCase()];
            }
            if (rows === null && current.source === 'ref') {
                try {
                    const sec = await redis.get(`ref:${agency_key}:sec:${current.table}`);
                    if (sec && Number(sec.parts) > 0) {
                        let text = '';
                        for (let i = 0; i < Number(sec.parts); i++) {
                            let chunk = await redis.get(`ref:${agency_key}:${current.table}:${i}`);
                            if (typeof chunk !== 'string') chunk = JSON.stringify(chunk);
                            if (chunk.startsWith('J')) chunk = chunk.slice(1);
                            text += chunk;
                        }

                        const parsed = JSON.parse(text);
                        rows = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.rows) ? parsed.rows : null);
                    }
                } catch { rows = null; }
            }

            const q = String(query.q || '').trim();
            const from = String(query.from || '').trim();
            const to = String(query.to || '').trim();
            const detailId = String(query.id || '').trim();
            const customerFilter = String(query.customer || '').trim();
            let filtered = rows || [];

            // فلتر الطرف (عميل/مورد) — بيتعرض بس لو الشاشة معلنة الفلتر ده في السجل.
            const partyField = (current.filters || []).includes('customer') ? 'Customer'
                : (current.filters || []).includes('supplier') ? 'Supplier' : null;

            // فلاتر متقدمة: طريقة الدفع والحالة — خياراتها بتتولد من البيانات نفسها، مش قايمة ثابتة.
            const payFilter = (current.filters || []).includes('paymentMethod') ? String(query.pay || '').trim() : '';
            const payChoices = (current.filters || []).includes('paymentMethod')
                ? Array.from(new Set((rows || []).map(r => String(r.PaymentMethod ?? '')).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'ar'))
                : [];
            if (payFilter) {
                filtered = filtered.filter(r => String(r.PaymentMethod ?? '') === payFilter);
            }

            const statusFilter = (current.filters || []).includes('status') ? String(query.status || '').trim() : '';
            const statusChoices = (current.filters || []).includes('status')
                ? Array.from(new Set((rows || []).map(r => String(r.Status ?? '')).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'ar'))
                : [];
            if (statusFilter) {
                filtered = filtered.filter(r => String(r.Status ?? '') === statusFilter);
            }
            const partyChoices = partyField
                ? Array.from(new Set((rows || []).map(r => String(r[partyField] ?? '')).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'ar'))
                : [];
            if (partyField && customerFilter) {
                filtered = filtered.filter(r => String(r[partyField] ?? '') === customerFilter);
            }
            if (q) {
                const lower = q.toLowerCase();
                filtered = filtered.filter(r => current.columns.some(c => String(r[c.field] ?? '').toLowerCase().includes(lower)));
            }
            const dateField = (current.columns.find(c => c.type === 'date') || {}).field;
            if (dateField && (from || to)) {
                filtered = filtered.filter(r => {
                    const d = String(r[dateField] ?? '').slice(0, 10);
                    if (!d) return false;
                    if (from && d < from) return false;
                    if (to && d > to) return false;
                    return true;
                });
            }
            const sortField = (current.sort && current.sort.field) || '';
            const dir = (current.sort && current.sort.dir) === 'asc' ? 1 : -1;
            if (sortField) {
                filtered = filtered.slice().sort((a, b) => {
                    const an = Number(a[sortField]), bn = Number(b[sortField]);
                    if (Number.isFinite(an) && Number.isFinite(bn)) return (an - bn) * dir;
                    return String(a[sortField] ?? '').localeCompare(String(b[sortField] ?? ''), 'ar') * dir;
                });
            }

            const fmt = (v, type) => {
                if (v === null || v === undefined || v === '') return '—';
                if (type === 'money') return Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                if (type === 'bool') return (v === true || v === 1 || v === '1') ? '✔' : '—';
                if (type === 'date') return esc(String(v).slice(0, 10));
                return esc(String(v));
            };

            const options = allowed.map(sc => `<option value="${esc(sc.key)}"${sc.key === current.key ? ' selected' : ''}>${esc(sc.title)}</option>`).join('');
            const filterBar = `
              <form class="filters" method="get" action="/screens">
                <input type="hidden" name="key" value="${esc(agency_key)}">
                <select name="screen" onchange="this.form.submit()">${options}</select>
                ${(current.filters || []).includes('search') || !current.filters || current.filters.length ? `<input type="search" name="q" value="${esc(q)}" placeholder="بحث">` : ''}
                ${dateField ? `<input type="text" name="from" value="${esc(from)}" placeholder="من: سنة-شهر-يوم" inputmode="numeric" dir="ltr"><input type="text" name="to" value="${esc(to)}" placeholder="إلى: سنة-شهر-يوم" inputmode="numeric" dir="ltr">` : ''}
                ${partyField ? `<select name="customer"><option value="">كل ${partyField === 'Supplier' ? 'الموردين' : 'العملاء'}</option>` +
                    partyChoices.map(c => `<option value="${esc(c)}"${c === customerFilter ? ' selected' : ''}>${esc(c)}</option>`).join('') + `</select>` : ''}
                ${payChoices.length ? `<select name="pay"><option value="">كل طرق الدفع</option>` +
                    payChoices.map(c => `<option value="${esc(c)}"${c === payFilter ? ' selected' : ''}>${esc(c)}</option>`).join('') + `</select>` : ''}
                ${statusChoices.length ? `<select name="status"><option value="">كل الحالات</option>` +
                    statusChoices.map(c => `<option value="${esc(c)}"${c === statusFilter ? ' selected' : ''}>${esc(c)}</option>`).join('') + `</select>` : ''}
                <button type="submit">اعرض</button>
              </form>`;

            let content = '';
            if (detailId) {
                const row = (rows || []).find(r => String(r.Id ?? r.id ?? '') === detailId);
                const idCol = current.columns.find(c => c.type === 'ltr') || current.columns[0];
                const idLabel = row && idCol ? String(row[idCol.field] ?? '') : '';

                // مستند (فاتورة/مشتريات): كل سطر صنف صف في نفس الجدول بنفس رقم المستند.
                let linesHtml = '';
                if (row && current.document) {
                    const kf = current.document.keyField;
                    const key = String(row[kf] ?? '');
                    const lines = (rows || []).filter(r => String(r[kf] ?? '') === key);
                    if (lines.length > 1) {
                        const lcols = current.document.lineColumns || [];
                        const head = lcols.map(c => `<th>${esc(c.label || c.field)}</th>`).join('');
                        const body = lines.map(r => '<tr>' + lcols.map(c => {
                            const isNum = typeof r[c.field] === 'number';
                            return `<td dir="${isNum ? 'ltr' : 'rtl'}" class="${isNum ? 'money' : ''}">${fmt(r[c.field], isNum ? (c.type || 'money') : 'text')}</td>`;
                        }).join('') + '</tr>').join('');
                        const total = lines.reduce((a, r) => a + (Number(r.Value) || 0), 0);
                        linesHtml = `<div class="card"><h3>سطور المستند (${lines.length})</h3><div class="tablewrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>` +
                            `<div class="kv" style="margin-top:8px"><span>إجمالي السطور</span><b dir="ltr">${total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b></div></div>`;
                    }
                }

                content = row
                    ? `<div class="card"><h3>${esc(current.title)} — ${esc(idLabel || detailId)}</h3>` +
                      current.columns.map(c => `<div class="kv"><span>${esc(c.label)}</span><b dir="${c.type === 'ltr' || c.type === 'money' || c.type === 'date' ? 'ltr' : 'rtl'}">${fmt(row[c.field], c.type)}</b></div>`).join('') +
                      `<p><a class="back" href="/screens?key=${encodeURIComponent(agency_key)}&screen=${esc(current.key)}">رجوع للقايمة</a></p></div>` + linesHtml
                    : `<div class="card"><p>السجل مش موجود.</p></div>`;
            } else {
                const head = current.columns.map(c => `<th class="${c.narrow ? 'narrow' : ''}">${esc(c.label)}</th>`).join('');
                const body = filtered.slice(0, 200).map(r => {
                    const id = String(r.Id ?? r.id ?? '');
                    const cells = current.columns.map(c => `<td class="${c.type === 'money' ? 'money' : ''}${c.narrow ? ' narrow' : ''}" dir="${c.type === 'ltr' || c.type === 'money' || c.type === 'date' ? 'ltr' : 'rtl'}">${fmt(r[c.field], c.type)}</td>`).join('');
                    return id ? `<tr onclick="location.href='/screens?key=${encodeURIComponent(agency_key)}&screen=${esc(current.key)}&id=${encodeURIComponent(id)}'">${cells}</tr>` : `<tr>${cells}</tr>`;
                }).join('');
                const exportHref = `/api/web/screen.csv?key=${encodeURIComponent(agency_key)}&screen=${esc(current.key)}&q=${encodeURIComponent(q)}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
                content = `<div class="card"><div class="count"><b dir="ltr">${esc(String(filtered.length))}</b><span>سجل</span> <a class="back" style="margin:0 8px" href="${exportHref}">تصدير CSV</a><a class="back" href="/screens.print?key=${encodeURIComponent(agency_key)}&screen=${esc(current.key)}&q=${encodeURIComponent(q)}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&customer=${encodeURIComponent(customerFilter)}&pay=${encodeURIComponent(payFilter)}&status=${encodeURIComponent(statusFilter)}" target="_blank">طباعة / PDF</a></div><div class="tablewrap"><table><thead><tr>${head}</tr></thead><tbody>${body || `<tr><td colspan="${current.columns.length}">مفيش بيانات.</td></tr>`}</tbody></table></div></div>`;
            }

            const body = `<div class="wrap">
              <header><div class="brand">${esc(agency.agency_name || 'ميزان')}</div><div class="who">${esc(session.n || '')} — عرض فقط</div></header>
              <div style="margin:0 2px 8px"><a class="back" href="/screens?key=${encodeURIComponent(agency_key)}&screen=${esc(current.key)}">الشاشات</a><span style="color:#6B5B3E;margin:0 8px">·</span><a class="back" href="/reports?key=${encodeURIComponent(agency_key)}">التقارير</a></div>
              ${filterBar}
              ${content}
            </div>`;
            return sendHtml(res, 200, shell('شاشات ميزان', body));
        }

        // ===== أرشيف الطباعة على السحابة (lib/archive.js) =====
        if (pathname === '/api/archive/upload-url' && req.method === 'POST') return archive.postUploadToken(req, res, query);
        if (pathname === '/api/archive/index' && req.method === 'POST') return archive.postIndex(req, res, query);
        if (pathname === '/api/archive/list' && req.method === 'GET') return archive.getList(req, res, query);
        if (pathname === '/api/archive/file' && req.method === 'GET') return archive.getFile(req, res, query);
        if (pathname === '/api/archive/config' && req.method === 'POST') return archive.postConfig(req, res, query);

        // ===== النسخة الاحتياطية السحابية (lib/backups.js) =====
        // كل المسارات بمفتاح الوكالة: الملف مشفّر، والمفتاح اللي بيفك التشفير عند الوكالة بس.
        if (pathname === '/api/backup/upload-url' && req.method === 'POST') return backups.postUploadToken(req, res, query);
        if (pathname === '/api/backup/commit' && req.method === 'POST') return backups.postCommit(req, res, query);
        if (pathname === '/api/backup/failed' && req.method === 'POST') return backups.postFailure(req, res, query);
        if (pathname === '/api/backup/list' && req.method === 'GET') return backups.getList(req, res, query);
        if (pathname === '/api/backup/file' && req.method === 'GET') return backups.getFile(req, res, query);

        // ===== شاشات الويب العامة (قراءة فقط) =====
        // الشاشة بتتعرّف من السجل lib/screens.js: نفس الأعمدة والترتيب على الويب والموبايل.
        // البيانات من نفس لقطة السحابة اللي الموبايل بياخدها، فمفيش مصدر بيانات تاني للويب.
        if (pathname === '/api/web/screen' && req.method === 'GET') {
            const agency_key = String(query.key || '').trim();
            const session = verifySession(sessionTokenFromRequest(req) || req.headers['x-session-token'], agency_key);
            if (!session) return sendJson(res, 401, { success: false, message: 'سجّل الدخول الأول.' });
            if (!(await requireKnownAgencyKey(agency_key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف.' });

            const screen = screens.getScreen(query.screen);
            if (!screen) {
                return sendJson(res, 404, { success: false, message: 'شاشة غير معروفة: ' + String(query.screen || '') });
            }

            // الأدوار بتتخزن عربي أو إنجليزي حسب مسار الدخول، فبنوحّدها قبل الفحص.
            const rawRole = String(session.r || session.role || '').trim();
            const role = /admin|مدير/i.test(rawRole) ? 'admin'
                : /manager|مشرف/i.test(rawRole) ? 'manager'
                : /account|محاسب/i.test(rawRole) ? 'accountant'
                : 'viewer';
            if (!screen.roles.includes(role)) {
                return sendJson(res, 403, { success: false, message: 'الشاشة دي مش متاحة لدورك.' });
            }

            const agency = await redis.get(`agency:${agency_key}`);
            if (!agency) return sendJson(res, 404, { success: false, snapshotMissing: true, message: 'لا توجد لقطة بعد.' });

            // اللقطة بتحتفظ بالجداول بأسماء صغيرة (recent_sales, collections...) وأقسام المرجعيات منفصلة.
            let rows = Array.isArray(agency[screen.table]) ? agency[screen.table] : null;
            if (rows === null && Array.isArray(agency[String(screen.table).toLowerCase()])) {
                rows = agency[String(screen.table).toLowerCase()];
            }

            // أقسام المرجعيات بتوصل مقسّمة أجزاء (ref:<key>:sec:<name> + ref:<key>:<name>:<i>)، فبنقرأها ونضمّها.
            if (rows === null && screen.source === 'ref') {
                try {
                    const sec = await redis.get(`ref:${agency_key}:sec:${screen.table}`);
                    if (sec && Number(sec.parts) > 0) {
                        let text = '';
                        for (let i = 0; i < Number(sec.parts); i++) {
                            let chunk = await redis.get(`ref:${agency_key}:${screen.table}:${i}`);
                            if (typeof chunk !== 'string') chunk = JSON.stringify(chunk);
                            if (chunk.startsWith('J')) chunk = chunk.slice(1);
                            text += chunk;
                        }

                        const parsed = JSON.parse(text);
                        rows = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.rows) ? parsed.rows : null);
                    }
                } catch (refErr) {
                    rows = null;
                }
            }

            if (rows === null) {
                return sendJson(res, 501, {
                    success: false,
                    code: 'section_not_in_snapshot',
                    message: 'القسم ده مش في لقطة السحابة؛ بياناته بتوصل كمرجعيات منفصلة (المرحلة الجاية).',
                    screen: screen.key
                });
            }

            // الفلاتر: بحث نصي + مدى تواريخ، بنفس أسماء الحقول في السجل.
            const q = String(query.q || '').trim();
            const from = String(query.from || '').trim();
            const to = String(query.to || '').trim();
            let filtered = rows;
            if (q) {
                const lower = q.toLowerCase();
                filtered = filtered.filter(r => screen.columns.some(c => String(r[c.field] ?? '').toLowerCase().includes(lower)));
            }
            if (from || to) {
                const dateField = (screen.columns.find(c => c.type === 'date') || {}).field;
                if (dateField) {
                    filtered = filtered.filter(r => {
                        const d = String(r[dateField] ?? '').slice(0, 10);
                        if (!d) return false;
                        if (from && d < from) return false;
                        if (to && d > to) return false;
                        return true;
                    });
                }
            }

            const sortField = (query.sort || (screen.sort && screen.sort.field) || '').trim();
            const dir = String(query.dir || (screen.sort && screen.sort.dir) || 'desc') === 'asc' ? 1 : -1;
            if (sortField) {
                filtered = filtered.slice().sort((a, b) => {
                    const av = a[sortField], bv = b[sortField];
                    if (av === bv) return 0;
                    if (av === null || av === undefined) return 1;
                    if (bv === null || bv === undefined) return -1;
                    const an = Number(av), bn = Number(bv);
                    if (Number.isFinite(an) && Number.isFinite(bn)) return (an - bn) * dir;
                    return String(av).localeCompare(String(bv), 'ar') * dir;
                });
            }

            const limit = Math.min(Number(query.limit) || 200, 1000);
            const offset = Math.max(Number(query.offset) || 0, 0);
            // إسقاط على أعمدة الشاشة بس: اللقطة فيها حقول زيادة (زي PasswordHash في المستخدمين)،
            // وما ينفعش أي حقل مش معلن في السجل يطلع للعميل.
            const fields = screen.columns.map(c => c.field);
            const page = filtered.slice(offset, offset + limit).map(row => {
                const out = {};
                for (const f of fields) out[f] = row[f] === undefined ? null : row[f];
                return out;
            });

            return sendJson(res, 200, {
                success: true,
                screen: { key: screen.key, title: screen.title, columns: screen.columns, filters: screen.filters || [], sort: screen.sort || null },
                total: filtered.length,
                count: page.length,
                offset,
                limit,
                rows: page
            });
        }

        // سجل النشاط (للمدير فقط)
        if (pathname === '/api/web/activity' && req.method === 'GET') {
            const agency_key = String(query.key || '').trim();
            const session = verifySession(req.headers['x-session-token'], agency_key);
            if (!session || !session.p) return sendJson(res, 403, { success: false, message: 'غير مصرح.' });
            if (!(await gateAgency(agency_key)).ok) return payRequired(res, agency_key);
            const list = (await redis.lrange(`activity:${agency_key}`, 0, 199)) || [];

            // الأوامر اللي فشلت على الكمبيوتر كانت بتتخزن في orders_failed/orders_errors ومحدش بيقراها،
            // فالبوابة كانت بتقول «تم» لأمر ما وصلش. بقت تظهر هنا بسببها، وليها زرار إعادة محاولة.
            let failedOrders = [];
            try {
                const failedHash = (await redis.hgetall(`orders_failed:${agency_key}`)) || {};
                const errHash = (await redis.hgetall(`orders_errors:${agency_key}`)) || {};
                const attemptsHash = (await redis.hgetall(`orders_attempts:${agency_key}`)) || {};
                failedOrders = Object.keys(failedHash).map(id => {
                    let order = null;
                    try { order = JSON.parse(failedHash[id]); } catch { order = null; }
                    return {
                        id,
                        action: (order && order.ActionType) || '',
                        invoice: (order && order.InvoiceNo) || '',
                        item: (order && order.Item) || '',
                        customer: (order && order.Customer) || '',
                        date: (order && order.Date) || '',
                        error: errHash[id] || 'فشل غير معروف',
                        attempts: Number(attemptsHash[id]) || 0,
                    };
                });
            } catch (e) { console.error('failed orders read failed', e); }

            let settledOrders = [];
            try {
                const settledHash = (await redis.hgetall(`orders_settled:${agency_key}`)) || {};
                settledOrders = Object.keys(settledHash).map(id => {
                    let v = null;
                    try { v = JSON.parse(settledHash[id]); } catch { v = null; }
                    if (!v) return null;
                    return {
                        id,
                        net: Number(v.net) || 0,
                        sales: Number(v.sales) || 0,
                        commission: Number(v.commission) || 0,
                        freight: Number(v.freight) || 0,
                        wastage: Number(v.wastage) || 0,
                        advances: Number(v.advances) || 0,
                        settledAt: v.settledAt || '',
                    };
                }).filter(Boolean).sort((a, b2) => String(b2.settledAt).localeCompare(String(a.settledAt)));
            } catch (e) { console.error('settled read failed', e); }

            return sendJson(res, 200, {
                success: true,
                items: list.map(x => { if (typeof x !== 'string') return x; try { return JSON.parse(x); } catch { return { ts: '', user: '', summary: x }; } }),
                failedOrders,
                settledOrders,
            });
        }

        // 13. بوابة الويب السحابية الشاملة لكافة الأقسام الـ 16
        // ===== شروط الاستخدام =====
        if (pathname === '/api/terms' && req.method === 'GET') {
            return sendJson(res, 200, { success: true, version: terms.version(), text: terms.text() });
        }

        if (pathname === '/api/terms/accept' && req.method === 'POST') {
            let body = {};
            try { body = await readJson(req); } catch (e) { body = {}; }
            const key = String((body && (body.agency_key || body.key)) || query.key || '').trim();
            if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
            if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });
            const v = await terms.record(key);
            return sendJson(res, 200, { success: true, version: v });
        }

        // تحميل ملف التحديث: راوت عام على دوميننا، بيقرا الملف من التخزين بالتوكن (المخزن خاص) ويرجّعه.
        // كل المنصات (ديسك توب/هاتف) بتمر من هنا، فمفيش حاجة لرابط تخزين عام، والبصمة والتوقيع زي ما هما.
        if (pathname === '/api/update/download' && req.method === 'GET') {
            const plat = String(query.platform || 'desktop').toLowerCase() === 'android' ? 'android' : 'desktop';
            let cur = null;
            try { cur = await billing.getUpdateInfo(plat); } catch (e) { cur = null; }
            if (!cur) return sendJson(res, 404, { success: false, message: 'مفيش إصدار منشور للتحميل.' });
            // نفس المفتاح بيحكم التحميل كمان: مقفول = مفيش ملف بيتسلّم لحد.
            if (!(await billing.getUpdatesEnabled())) return sendJson(res, 404, { success: false, message: 'التحديثات موقوفة من لوحة الأدمن.' });
            const src = String(cur.source_url || '');
            if (!src) {
                // إصدار قديم برابط خارجي مباشر: بنحوّل عليه زي الأول.
                if (cur.download_url) { res.statusCode = 302; res.setHeader('Location', cur.download_url); return res.end(); }
                return sendJson(res, 404, { success: false, message: 'مفيش ملف للإصدار ده.' });
            }
            try {
                const mod = require('@vercel/blob');
                const acc = String(process.env.BLOB_ACCESS || 'private').toLowerCase() === 'public' ? 'public' : 'private';
                const got = await mod.get(src, { access: acc, token: process.env.BLOB_READ_WRITE_TOKEN });
                if (!got || !got.stream) return sendJson(res, 404, { success: false, message: 'الملف مش موجود في التخزين.' });
                const name = String(cur.file_name || (plat === 'android' ? 'Mizan_Mobile.apk' : 'Mizan_Setup.exe')).replace(/[^\w.\-]+/g, '_');
                res.statusCode = 200;
                res.setHeader('Content-Type', plat === 'android' ? 'application/vnd.android.package-archive' : 'application/octet-stream');
                if (Number(cur.size) > 0) res.setHeader('Content-Length', String(Number(cur.size)));
                res.setHeader('Content-Disposition', 'attachment; filename="' + name + '"');
                res.setHeader('Cache-Control', 'no-store');
                for await (const chunk of got.stream) {
                    if (!res.write(chunk)) await new Promise(r => res.once('drain', r));
                }
                return res.end();
            } catch (e) {
                return sendJson(res, 502, { success: false, message: 'تعذّر قراءة الملف من التخزين: ' + e.message });
            }
        }

        if (pathname === '/app') {
            // الجلسة هي الهوية: الكوكي HttpOnly بتحمل كود الوكالة، والمفتاح في الرابط بقى اختيارياً.
            const cookieToken = sessionTokenFromRequest(req);
            const cookieKey = cookieToken ? sessionAgencyKey(cookieToken) : '';
            const sessNow = cookieKey ? verifySession(cookieToken, cookieKey) : null;
            const urlKey = String(query.key || '').trim();
            // الجلسة تسبق الرابط: رابط فيه كود وكالة تانية ما يقلبش هوية الجالس.
            const key = sessNow ? cookieKey : urlKey;
            if (!key) {
                // بلا جلسة وبلا كود: شاشة الدخول، لا "بانتظار المزامنة" ولا أي رقم محقون في الصفحة.
                return sendHtml(res, 200, appLoginPage());
            }
            if (!(await gateAgency(key)).ok) return redirect(res, `/pay?key=${encodeURIComponent(key)}`);
            // شروط الاستخدام: بوابة مرة واحدة لكل وكالة (تغطي كل مستخدمي الويب للوكالة).
            if (terms.shouldAsk(await terms.acceptedVersion(key))) {
                return sendHtml(res, 200, termsPage(key));
            }
            // الصفحة فيها أرقام الوكالة، فما تتحفظش في كاش مشترك ولا في كاش المتصفح:
            // نفس اللينك بيتفتح بجلسات مختلفة، والرد لازم يختلف معاها.
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            res.setHeader('Vary', 'Cookie');
            const webSess = verifySession(sessionTokenFromRequest(req), key);
            const sessPriv = !!(webSess && webSess.p);
            // «ملخص اليوم» صلاحية مستقلة عن صلاحيات الأرباح: صاحبها لازم يوصل لكارته
            // من غير ما يشوف أي رقم ربح ولا يحتاج صلاحية تانية.
            const sessPerms = String((webSess && webSess.perms) || '').split(',').map(x => x.trim()).filter(Boolean);
            // كروت الشاشة: صلاحية المستخدم ∩ الترخيص — البند المقفول في الترخيص مايظهرش كارت بتاعه.
            const deniedCards = await licensing.deniedFor(key, ['Reports_DaySummary', 'VehicleSupply']);
            const licDay = deniedCards.includes('Reports_DaySummary');
            const licLoadProfit = deniedCards.includes('VehicleSupply');
            // البند المقفول في الترخيص مايختفيش: يفضل ظاهر باهت وعليه 🔒 والضغط عليه بيطلع رسالة الترقية.
            const userCanDay = sessPriv || sessPerms.includes('Reports_DaySummary');
            const userCanLoadProfit = sessPriv || sessPerms.includes('VehicleSupply');
            const canDay = userCanDay && !licDay;
            const canLoadProfit = userCanLoadProfit && !licLoadProfit;
            const data = key ? await redis.get(`agency:${key}`) : null;

            if (!data) {
                // "بانتظار المزامنة" للحساب المسجّل اللي بياناته لم تُزامَن بعد فقط؛ الزائر بلا جلسة يشوف الدخول.
                if (!sessNow) return sendHtml(res, 200, appLoginPage());
                return sendHtml(res, 200, shell('بانتظار المزامنة | ميزان', `
                    <div class="box" style="text-align:center">
                        <h2>⏳ الحساب جاهز وبانتظار المزامنة</h2>
                        <p style="color:#C8B8B5;font-size:13px;line-height:1.8;">
                            1. افتح برنامج <b>ميزان</b> على الكمبيوتر.<br>
                            2. ادخل على <b>(الإعدادات ⚙️ ➔ الربط والمزامنة السحابية 📱)</b>.<br>
                            3. تأكد من إدخال كود الوكالة التالي:<br>
                            <b style="color:#D4AF37;font-size:16px;background:#1A0206;padding:4px 8px;border-radius:4px;display:inline-block;margin:6px 0;">${esc(key || 'يرجى تسجيل الدخول أولاً')}</b><br>
                            4. اضغط على زر <b>(🔄 مزامنة فورية الآن)</b> بالكمبيوتر.<br>
                        </p>
                        <button class="btn" onclick="location.reload()">🔄 تحديث الصفحة بعد المزامنة</button>
                    </div>`));
            }

            // الأرباح والخزنة أرقام مدير: مش بتتحقن في الصفحة لغير المصرح له أصلاً، بدل ما تتحقن وتتخفي بـ CSS.
            const m = sessPriv ? (data.metrics || {}) : {};
            // من غير جلسة صحيحة مفيش أي بيانات بتتحقن في الصفحة: مش الأقسام السبعة بس، كمان كل جدول
            // بيتبني على السيرفر من نفس المصفوفات (كشف الحساب، المديونيات، البنوك، الأصناف، الفواتير).
            const V = arr => (webSess && Array.isArray(arr)) ? arr : [];
            const customers = V(data.customers);
            const suppliers = V(data.suppliers);
            const items = V(data.items);
            const loads = V(data.loads);
            const users = Array.isArray(data.users) ? data.users : [];
            const floorStock = V(data.floor_stock);
            const recentSales = V(data.recent_sales);
            const collections = V(data.collections);
            const expenses = V(data.expenses);
            const purchases = V(data.purchases);
            const crates = V(data.crates);
            // أرصدة البنوك أرقام خزنة: لغير المصرح له بتتصفّر، والحسابات نفسها بتفضل عشان تحويلات الموظفين.
            const bankAccounts = sessPriv ? V(data.bank_accounts) : V(data.bank_accounts).map(b => Object.assign({}, b, { Balance: 0, balance: 0 }));
            const checks = V(data.checks);
            // حركات الدرج (حقن/سحب نقدية) من نفس اللقطة اللي الكمبيوتر بيرفعها.
            const cashInjections = V(data.cash_injections);
            const weighbridgeTickets = V(data.weighbridge_tickets);

            // ===== أرقام الشاشات المشتقة =====
            // كل رقم هنا محسوب بنفس قواعد استعلام الكمبيوتر اللي بيغذي نفس الشاشة (lib/webdata.js).
            // قبل كده كانت الخزنة = مجموع الورديات المفتوحة بس (صفر لو مفيش وردية)، والأرصدة من
            // عمود Balance غير الموجود في قاعدة الكمبيوتر، فالويب كان بيوري أرقام مختلفة عن الديسكتوب.
            const todayC = cairoToday();
            const logicalDay = String(data.logical_date || todayC).slice(0, 10);
            const ledger = await webdata.ledgerFigures(redis, key);
            const closedYears = await webdata.readSection(redis, key, 'ClosedFiscalYears');
            // أقسام الأرشيف والتسويات: ممكن تيجي على مقاطع (Version/Chunk/Complete)، فبنمرّها على
            // بروتوكول التجميع قبل أي حساب — الأرصدة ما بتتحسبش على أرشيف نصّه وصل.
            const archivedSalesSec = await webdata.resolveSection(redis, key, 'archived_sales', V(data.archived_sales), data.archived_sales_meta);
            const archivedCollectionsSec = await webdata.resolveSection(redis, key, 'archived_collections', V(data.archived_collections), data.archived_collections_meta);
            const settlementsSec = await webdata.resolveSection(redis, key, 'settlements', V(data.settlements), data.settlements_meta);
            const balanceCutoffDate = data.balance_cutoff_date || null;
            const archiveState = {
                archivedSales: archivedSalesSec,
                archivedCollections: archivedCollectionsSec,
                settlements: settlementsSec,
                cutoff: webdata.balanceCutoff(balanceCutoffDate, closedYears, logicalDay),
                incomplete: !archivedSalesSec.complete || !archivedCollectionsSec.complete || !settlementsSec.complete,
            };
            const balances = webdata.customerBalances({
                customers,
                sales: recentSales,
                collections,
                closedYears,
                logicalDate: logicalDay,
                archivedSales: archivedSalesSec.rows,
                archivedCollections: archivedCollectionsSec.rows,
                settlements: settlementsSec.rows,
                cutoffDate: balanceCutoffDate,
            });
            // الأرشيف والتسويات لو لسه بيتحمّلوا على مقاطع، الأرصدة ممكن تكون ناقصة —
            // الشاشة بتقول ده صريح بدل ما رقم ناقص يعدّي كأنه نهائي.
            const archiveWarn = archiveState.incomplete
                ? `<div class="sync-note stale">⚠️ سجل الأرشيف والتسويات لسه بيتحمّل من الكمبيوتر (مقاطع ${esc(String((archiveState.archivedSales.rowsSoFar || 0)))} من ${esc(String(archiveState.archivedSales.totalRows || '?'))}). الأرصدة المعروضة على أساس آخر مجموعة كاملة، وبتتطابق لما التحميل يكتمل.</div>`
                : '';
            const pendingList = webdata.pendingInvoices(recentSales);
            const allChecks = await webdata.allChecks(redis, key, checks);
            const dayFigures = webdata.daySales(recentSales, logicalDay);
            const openCarsTotal = webdata.openCarsCount(floorStock);
            // ورديات مفتوحة من المرجعيات (نفس قسم OpenShifts اللي بيقراه الهاتف) — للشريط العلوي
            // ولشارة الحالة زي الديسكتوب.
            const openShifts = await webdata.readSection(redis, key, 'OpenShifts');
            // الدفاتر والقوائم المخصصة: نفس قسم CustomScreens اللي الديسكتوب بيرفعه للمرجعيات.
            const customScreens = await webdata.readSection(redis, key, 'CustomScreens');
            const openShift = Array.isArray(openShifts) && openShifts.length ? openShifts[0] : null;
            const shiftBadge = sessPriv
                ? '👑 الإدارة العامة (الخزينة مطابقة 100%)'
                : (openShift ? `🟢 وردية: ${esc(openShift.UserName || openShift.userName || '')} (#${esc(openShift.Id || openShift.id || '')})` : '⚠️ الوردية مغلقة');

            const getName = o => o.Name || o.name || o.FullName || o.fullName || '';
            const getSupplier = o => o.Supplier || o.supplier || '';
            const getPrice = o => Number(o.DefaultPrice || o.defaultPrice || o.Price || o.price || 0);
            // رصيد الطرف من نفس معادلة عرض الكمبيوتر (افتتاحي + مبيعات + ضريبة − مدفوع − تحصيلات).
            const balanceOf = name => {
                const b = balances.byName.get(String(name || '').trim());
                return b ? b.balance : 0;
            };
            const getBalance = o => balanceOf(getName(o));
            const getVehicle = o => o.Vehicle || o.vehicle || '';
            const getDate = o => o.Date || o.date || '';
            const getItem = o => o.Item || o.item || '';

            const toN = v => Number(v) || 0;
            // المبالغ بخانتين عشريتين زي N2 على الديسكتوب (كانت بتتقرب لعدد صحيح).
            const fm = v => webdata.round2(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            const fm0 = v => toN(v).toLocaleString('en-US');
            const AR_COLS = { Id: 'م', Date: 'التاريخ', DueDate: 'الاستحقاق', Amount: 'المبلغ', Total: 'الإجمالي', Value: 'القيمة', Supplier: 'المورد', Customer: 'العميل',
                Status: 'الحالة', CheckNo: 'رقم الشيك', CheckNumber: 'رقم الشيك', Number: 'الرقم', BankName: 'البنك', Description: 'البيان', Notes: 'ملاحظات',
                InvoiceNo: 'الفاتورة', Item: 'الصنف', Weight: 'الوزن', Qty: 'الكمية', Price: 'السعر', Type: 'النوع', Kind: 'النوع', PaymentMethod: 'طريقة الدفع',
                Category: 'البند', Payee: 'المستفيد', Drawer: 'الساحب', Vehicle: 'السيارة', TicketNo: 'رقم الكارتة',
                // أعمدة كانت بتطلع بالاسم الإنجليزي الخام في الجداول المبنية على المفاتيح
                Name: 'الاسم', FullName: 'الاسم', Phone: 'الهاتف', Balance: 'الرصيد', PriceLevel: 'فئة السعر',
                DefaultPrice: 'السعر الافتراضي', Unit: 'الوحدة', RemainingAmount: 'المتبقي', PaidAmount: 'المدفوع',
                AccountNo: 'رقم الحساب', NetWeight: 'الوزن الصافي', Location: 'المكان', ReceiptNo: 'السند',
                JobTitle: 'الوظيفة', Role: 'الدور', IsActive: 'نشط', Grade: 'الدرجة', Code: 'الكود', Barcode: 'الباركود',
                GrossSales: 'إجمالي البيع', Commission: 'العمولة', WastageAgency: 'هالك الوكالة', AgencyProfit: 'ربح الوكالة',
                SupplierDue: 'مستحق المورد', StatusText: 'الحالة', Paid: 'المدفوع', Remaining: 'المتبقي',
                LoadKey: 'السيارة', TruckNo: 'رقم السيارة', CrateType: 'نوع البرنيكة', CrateQty: 'عدد البرانيك',
                OpeningBalance: 'رصيد افتتاحي', CurrentBalance: 'الرصيد الحالي', CreditLimit: 'سقف الائتمان',
                Sales: 'المبيعات', Collections: 'التحصيلات', Expenses: 'المصروفات', Profit: 'الربح',
                TicketDate: 'تاريخ الكارتة', CheckDate: 'تاريخ الشيك', DueIn: 'الاستحقاق', Alert: 'التنبيه' };
            const colName = k => AR_COLS[k] || AR_COLS[k.charAt(0).toUpperCase() + k.slice(1)] || k;
            const genTable = (arr, emptyText) => {
                if (!arr.length) return `<div class="empty">${emptyText}</div>`;
                const cols = Object.keys(arr[0]).filter(k => typeof arr[0][k] !== 'object').slice(0, 7);
                return `<div class="tbl-wrap"><table><tr>${cols.map(c => `<th>${esc(colName(c))}</th>`).join('')}</tr>` +
                    arr.slice(0, 300).map(o => `<tr>${cols.map(c => `<td>${typeof o[c] === 'number' ? o[c].toLocaleString() : esc(o[c] == null ? '' : String(o[c]))}</td>`).join('')}</tr>`).join('') + `</table></div>`;
            };
            const bankTotal = sessPriv ? bankAccounts.reduce((a, b) => a + toN(b.Balance || b.balance), 0) : 0;
            // نقدية الدرج: رصيد الأستاذ (نفس كارت «رصيد الدرج» على لوحة الديسكتوب). متوقع الوردية
            // المفتوحة بيتعرض جنبه باسمه، مش بدله — كان هو اللي بيتعرض لوحده فبيطلع صفر بلا وردية.
            const shiftCash = toN(m.drawer_cash);
            const drawerCash = ledger.hasData ? ledger.cash : shiftCash;
            const receivables = ledger.hasData ? ledger.receivables : null;
            const profitToday = ledger.hasData ? ledger.profitOn(logicalDay) : toN(m.net_profit);
            const partyBalances = Array.from(balances.byName.values());
            const debtors = partyBalances.filter(x => x.balance > 0).map(x => ({ name: x.name, bal: x.balance })).sort((a, b) => b.bal - a.bal);
            const creditors = partyBalances.filter(x => x.balance < 0).map(x => ({ name: x.name, bal: x.balance })).sort((a, b) => a.bal - b.bal);
            const totalDebt = webdata.round2(debtors.reduce((a, x) => a + x.bal, 0));
            const totalCredit = webdata.round2(creditors.reduce((a, x) => a + x.bal, 0));
            const pendingInv = pendingList;
            const pendingTotal = webdata.round2(pendingList.reduce((a, s) => a + s.remaining, 0));
            const syncAgeMin = Math.max(0, Math.round((Date.now() - new Date(data.last_sync).getTime()) / 60000));
            const syncAgeText = syncAgeMin < 1 ? 'الآن' : syncAgeMin < 60 ? `منذ ${syncAgeMin} دقيقة` : syncAgeMin < 1440 ? `منذ ${Math.round(syncAgeMin / 60)} ساعة` : `منذ ${Math.round(syncAgeMin / 1440)} يوم`;
            const syncStale = syncAgeMin > 1440;
            const syncLine = `<div class="sync-note${syncStale ? ' stale' : ''}">🔄 آخر بيانات مستلمة من الكمبيوتر: ${syncAgeText}${syncStale ? ' — افتح برنامج ميزان واضغط «مزامنة فورية»' : ''} <a href="javascript:location.reload()" style="color:inherit;margin-right:8px;">تحديث الصفحة</a></div>`;
            // القايمة الفاضية ما تفضلش صامتة: بتقول للمستخدم إن المشكلة في الرفع من الكمبيوتر مش في الشاشة.
            const noParties = customers.length + suppliers.length === 0;
            const partiesWarn = noParties ? `<div class="sync-note stale">⚠️ قايمة العملاء والموردين في السحابة فاضية (${customers.length} عميل / ${suppliers.length} مورد) رغم إن آخر مزامنة ${syncAgeText}. دي مش مشكلة شاشة: الكمبيوتر مش بيبعت القايمتين في الرفع. اضغط «مزامنة فورية» من الكمبيوتر (الإعدادات ⚙️ ← الربط والمزامنة السحابية 📱)، ولو فضلت فاضية يبقى نسخة الكمبيوتر محتاجة تحديث.</div>` : '';

            const dayDiff = d => Math.floor((new Date(todayC + 'T00:00:00Z') - new Date(String(d).slice(0, 10) + 'T00:00:00Z')) / 86400000);
            const pick = (o, ...ks) => { for (const k of ks) { if (o[k] != null && o[k] !== '') return o[k]; } return ''; };
            const jsonS = o => JSON.stringify(o).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

            const DONE_RE = /(محصل|مصروف|تم|مسدد|paid|cleared|collected)/i;
            const checkInfo = c => {
                const due = String(pick(c, 'DueDate', 'dueDate', 'due_date')).slice(0, 10);
                const st = String(pick(c, 'Status', 'status'));
                if (!due || DONE_RE.test(st)) return null;
                const diff = dayDiff(due);
                if (diff > 0) return { lvl: 'red', text: `متأخر ${diff} يوم` };
                if (diff >= -3) return { lvl: 'amber', text: diff === 0 ? 'يستحق اليوم' : `يستحق خلال ${-diff} يوم` };
                return null;
            };
            const checksTable = arr => {
                if (!arr.length) return '<div class="empty">لا توجد شيكات.</div>';
                const cols = Object.keys(arr[0]).filter(k => typeof arr[0][k] !== 'object').slice(0, 7);
                return `<div class="tbl-wrap"><table><thead><tr>${cols.map(c => `<th>${esc(colName(c))}</th>`).join('')}<th>التنبيه</th></tr></thead><tbody>` +
                    arr.slice(0, 300).map(o => { const ci = checkInfo(o); return `<tr>${cols.map(c => `<td>${typeof o[c] === 'number' ? o[c].toLocaleString() : esc(o[c] == null ? '' : String(o[c]))}</td>`).join('')}<td>${ci ? `<span class="bdg ${ci.lvl}">${esc(ci.text)}</span>` : ''}</td></tr>`; }).join('') + `</tbody></table></div>`;
            };
            const pendingTable = arr => arr.length ? `<div class="tbl-wrap"><table><thead><tr><th>الفاتورة</th><th>التاريخ</th><th>العميل</th><th>الأصناف</th><th>الإجمالي</th><th>المدفوع</th><th>المتبقي</th><th>إجراء</th></tr></thead><tbody>${arr.map(s => {
                const cust = s.customer || '';
                const rem = s.remaining;
                return `<tr><td><b>${esc(s.invoiceNo)}</b></td><td>${esc(s.date)}</td><td>${esc(cust)}</td><td>${esc(s.itemsSummary || '')}</td><td>${fm(s.total)} ج</td><td>${fm(s.paid)} ج</td><td style="color:#DC2626;font-weight:bold;">${fm(rem)} ج</td><td><button type="button" class="mini-btn" data-cust="${esc(cust)}" data-amt="${rem}" onclick="quickCollect(this)">💵 تحصيل</button> <button type="button" class="mini-btn" data-n="${esc(cust)}" onclick="openStatement('c', this.getAttribute('data-n'))">📄 كشف</button></td></tr>`;
            }).join('')}</tbody></table></div>` : '<div class="empty">لا توجد فواتير آجلة.</div>';

            // التنبيهات
            const alerts = [];
            allChecks.forEach(c => {
                const ci = checkInfo(c);
                if (ci) alerts.push({ lvl: ci.lvl, txt: `شيك ${pick(c, 'CheckNo', 'CheckNumber', 'Number')} ${pick(c, 'Payee', 'Drawer', 'Customer', 'Supplier')} بمبلغ ${fm(pick(c, 'Amount', 'amount'))} ج — ${ci.text}` });
            });
            customers.forEach(c => {
                const lim = toN(pick(c, 'CreditLimit', 'creditLimit', 'credit_limit'));
                if (lim > 0 && getBalance(c) > lim) alerts.push({ lvl: 'red', txt: `العميل ${getName(c)} تعدّى الحد الائتماني (${fm(getBalance(c))} من ${fm(lim)} ج)` });
            });
            const openCars = {};
            floorStock.forEach(f => {
                const q = toN(f.QtyRemaining || f.qtyRemaining), w = toN(f.WeightRemaining || f.weightRemaining);
                if (q <= 0 && w <= 0) return;
                const ve = f.Vehicle || f.vehicle || '', su = f.Supplier || f.supplier || '';
                const ld = loads.find(l => getVehicle(l) === ve && getSupplier(l) === su);
                const days = ld && getDate(ld) ? dayDiff(getDate(ld)) : -1;
                const k = su + '|' + ve;
                if (!openCars[k]) openCars[k] = { ve, su, days };
            });
            Object.values(openCars).forEach(o => { if (o.days >= 3) alerts.push({ lvl: o.days >= 7 ? 'red' : 'amber', txt: `سيارة ${o.ve} (المورد ${o.su}) ما زال بها بضاعة منذ ${o.days} يوم` }); });
            if (syncStale) alerts.push({ lvl: 'amber', txt: 'لم تصل مزامنة من الكمبيوتر منذ أكثر من يوم، افتح برنامج ميزان واضغط «مزامنة فورية».' });
            alerts.sort((a, b) => (a.lvl === b.lvl ? 0 : a.lvl === 'red' ? -1 : 1));
            const alertsHtml = alerts.length ? `<div class="alerts">${alerts.map(a => `<div class="al ${a.lvl}">${a.lvl === 'red' ? '🔴' : '🟠'} ${esc(a.txt)}</div>`).join('')}</div>` : '<div class="empty">✅ لا توجد تنبيهات حالياً.</div>';

            // ملخص اليوم
            const dayStr = String(data.logical_date || todayC).slice(0, 10);
            const dOf = o => String(o.Date || o.date || '').slice(0, 10);
            const salesDay = recentSales.filter(x => dOf(x) === dayStr);
            // المبيعات من نفس حساب لوحة الديسكتوب: الصافي والإجمالي والمرتجعات مع بعض.
            const dSales = dayFigures.net;
            const dGross = dayFigures.gross;
            const dReturns = dayFigures.returns;
            const dPaid = salesDay.reduce((a, x) => a + toN(x.PaidAmount || x.paidAmount), 0);
            const dRem = salesDay.reduce((a, x) => a + toN(x.RemainingAmount || x.remainingAmount), 0);
            const dInv = dayFigures.invoices;
            const dCol = collections.filter(x => dOf(x) === dayStr).reduce((a, x) => a + toN(x.Amount || x.amount), 0);
            const dExp = expenses.filter(x => dOf(x) === dayStr).reduce((a, x) => a + toN(x.Amount || x.amount), 0);
            const dPur = purchases.filter(x => dOf(x) === dayStr).reduce((a, x) => a + toN(x.Value || x.value), 0);
            const dayText = `ملخص يوم ${dayStr} - ${data.agency_name}\nالمبيعات: ${fm(dSales)} ج (${dInv} فاتورة)\nمقبوض عند البيع: ${fm(dPaid)} ج\nآجل: ${fm(dRem)} ج\nسندات التحصيل: ${fm(dCol)} ج\nالمصروفات: ${fm(dExp)} ج\nالمشتريات: ${fm(dPur)} ج\nنقدية الدرج: ${fm(drawerCash)} ج`;

            // بيانات مضغوطة للمتصفح (الكشوف، التعديل، التصفية، الرسم البياني)
            // ضريبة القيمة المضافة كما هي محفوظة على المحل (مفتاح + نسبة). الويب يعرضها ويحسب الإجمالي
            // اللي العميل بيدفعه؛ الحساب النهائي والحفظ على الكمبيوتر في نفس مسار الفاتورة.
            const shopSettings = (data.settings && typeof data.settings === 'object') ? data.settings : {};
            const settingVal = k => { const x = shopSettings[k]; return x && typeof x === 'object' ? String(x.v == null ? '' : x.v) : (x == null ? '' : String(x)); };
            const VAT_RATE = Number(settingVal('AgencyVatRate')) || 0;
            const VAT_ACTIVE = settingVal('AgencyVatEnabled') === '1' && VAT_RATE > 0;

            // «سعر فاضي» = null أو غير موجود أو نص فاضي. الصفر متسعّر (سعر صفر مقصود)،
            // فنفس تعريف حارس السيرفر (lib/zero-invoice.js) بالحرف.
            const unpricedLine = (x) => {
                const raw = x.Price !== undefined ? x.Price : x.price;
                if (raw === undefined || raw === null) return 1;
                if (typeof raw === 'string' && raw.trim() === '') return 1;
                return 0;
            };
            const unpricedInvoices = new Set(
                recentSales
                    .filter(x => unpricedLine(x) === 1)
                    .map(x => String(x.InvoiceNo || x.invoiceNo || ''))
            );
            // نفس أعمدة سجل المبيعات على الديسكتوب: الصنف/المورد/الفرز/العدد/الوزن/السعر/الإجمالي/المدفوع/المتبقي/الطريقة/المحاسب.
            const C_SALES = recentSales.map(x => ({ n: String(x.InvoiceNo || x.invoiceNo || ''), d: dOf(x), c: x.Customer || x.customer || '', i: x.Item || x.item || '', su: x.Supplier || x.supplier || '', gr: x.Grade || x.grade || '', lk: x.LoadKey || x.loadKey || '', ve: x.Vehicle || x.vehicle || '', v: toN(x.Value || x.value), p: toN(x.PaidAmount || x.paidAmount), r: toN(x.RemainingAmount || x.remainingAmount), q: toN(x.Qty || x.qty), w: toN(x.Weight || x.weight), pr: toN(x.Price || x.price), u: unpricedLine(x), ds: toN(x.Discount || x.discount), pm: x.PaymentMethod || x.paymentMethod || '', by: x.CreatedBy || x.createdBy || '', tx: toN(x.TaxAmount || x.taxAmount), rt: (x.IsReturn === true || x.IsReturn === 1 || x.IsReturn === 'true') ? 1 : 0 }));
            const C_COLS = collections.map(x => ({ n: String(x.ReceiptNo || x.receiptNo || ''), d: dOf(x), c: x.Customer || x.customer || '', a: toN(x.Amount || x.amount), m: x.PaymentMethod || x.paymentMethod || '' }));
            const C_EXP = expenses.map(x => ({ d: dOf(x), a: toN(x.Amount || x.amount) }));
            const C_PUR = purchases.map(x => ({ d: dOf(x), s: x.Supplier || x.supplier || '', i: x.Item || x.item || '', v: toN(x.Value || x.value), p: toN(x.PaidAmount || x.paidAmount) }));
            const C_LOADS = loads.map(l => ({ k: `${getSupplier(l)} | ${getVehicle(l)} | ${getDate(l)}`, s: getSupplier(l), ve: getVehicle(l), d: String(getDate(l)).slice(0, 10), i: getItem(l), f: toN(l.Freight || l.freight), ft: l.FreightType || l.freightType || 'fixed', cm: toN(l.Commission != null ? l.Commission : (l.commission != null ? l.commission : 5)), ct: l.CommissionType || l.commissionType || 'percent' }));
            const C_CUST = customers.map(c => ({ n: getName(c), b: getBalance(c) }));
    // الفواتير الآجلة (مجمعة بالفاتورة زي شاشة الديسكتوب) — بيستخدمها مربع «سداد لفاتورة محددة» في العميل.
    const PENDING_LIST = pendingList.map(p => ({ invoiceNo: p.invoiceNo, customer: p.customer, remaining: p.remaining, date: p.date }));
            const C_SUPP = suppliers.map(x => ({ n: getName(x), cm: toN(x.DefaultCommission || x.defaultCommission || 5) }));
            // ===== صفوف شاشة البيانات الأساسية (MasterDataWindow) بنفس أعمدتها =====
            // كل حقل هنا من نفس عمود الكمبيوتر اللي الشاشة بتقراه؛ الرصيد من معادلة v_customer_balances_live
            // (بقى فيها الأرشيف والتسويات بعد ما الكمبيوتر بقى يرفعهم).
            const M_CUST = customers.map(c => ({
                id: toN(c.Id || c.id), code: String(c.Code || c.code || ''),
                name: getName(c), phone: String(c.Phone || c.phone || ''),
                nationalId: String(c.NationalId || c.nationalId || ''), address: String(c.Address || c.address || ''),
                creditLimit: toN(c.CreditLimit || c.creditLimit), creditDays: toN(c.CreditDays || c.creditDays),
                openingBalance: toN(c.OpeningBalance || c.openingBalance),
                openingBalanceType: String(c.OpeningBalanceType || c.openingBalanceType || 'عليه (مدين)'),
                openingCrates: toN(c.OpeningCrates || c.openingCrates), openingCratesPrice: toN(c.OpeningCratesPrice || c.openingCratesPrice),
                priceLevelId: toN(c.PriceLevelId || c.priceLevelId),
                taxRegistered: c.TaxRegistered === true || c.taxRegistered === true,
                taxNo: String(c.TaxRegistrationNo || c.taxRegistrationNo || ''),
                totalPurchases: toN(c.TotalPurchases || c.totalPurchases), totalPaid: toN(c.TotalPaid || c.totalPaid),
                isActive: c.IsActive === undefined ? (c.isActive === undefined ? true : c.isActive !== false) : c.IsActive !== false,
                balance: getBalance(c),
            }));
            const M_SUPP = suppliers.map(x => ({
                id: toN(x.Id || x.id), code: String(x.Code || x.code || ''), name: getName(x),
                phone: String(x.Phone || x.phone || ''), address: String(x.Address || x.address || ''),
                commission: toN(x.DefaultCommission || x.defaultCommission),
                taxRegistered: x.TaxRegistered === true || x.taxRegistered === true,
                taxNo: String(x.TaxRegistrationNo || x.taxRegistrationNo || ''),
                isActive: x.IsActive === undefined ? (x.isActive === undefined ? true : x.isActive !== false) : x.IsActive !== false,
            }));
            const M_ITEMS = items.map(x => ({
                id: toN(x.Id || x.id), code: String(x.Code || x.code || ''), name: getName(x),
                supplier: String(x.Supplier || x.supplier || ''), unit: String(x.Unit || x.unit || 'كجم'),
                defaultPrice: toN(x.DefaultPrice || x.defaultPrice), defaultCostPrice: toN(x.DefaultCostPrice || x.defaultCostPrice),
                barcode: String(x.Barcode || x.barcode || ''),
            }));

            // بضاعة الأرضية مع عمر السيارة
            const stockRows = floorStock.map(f => {
                const ve = f.Vehicle || f.vehicle || '', su = f.Supplier || f.supplier || '';
                const ld = loads.find(l => getVehicle(l) === ve && getSupplier(l) === su);
                const days = ld && getDate(ld) ? dayDiff(getDate(ld)) : null;
                return { f, ve, su, days };
            });

            // ===== كروت سيارات الأمانة (VehicleSupplyWindow): نفس حقول الكارت على الكمبيوتر =====
            const vehCards = (() => {
                const byKey = new Map();
                for (const l of loads) {
                    const su = getSupplier(l), ve = getVehicle(l), d = String(getDate(l)).slice(0, 10);
                    const k = `${su} | ${ve} | ${getDate(l)}`;
                    if (!byKey.has(k)) {
                        byKey.set(k, {
                            key: k, supplier: su, vehicle: ve, date: d,
                            freight: toN(l.Freight || l.freight),
                            freightType: String(l.FreightType || l.freightType || 'fixed'),
                            commission: toN(l.Commission != null ? l.Commission : (l.commission != null ? l.commission : 5)),
                            commissionType: String(l.CommissionType || l.commissionType || 'percent'),
                            settled: l.IsSettled === true || l.isSettled === true,
                            ageDays: d ? dayDiff(d) : null,
                            items: [],
                        });
                    }
                    byKey.get(k).items.push({ name: getItem(l), qtyIn: toN(l.QtyIn || l.qtyIn), weightIn: toN(l.WeightIn || l.weightIn), remainingQty: 0, remainingWeight: 0 });
                }
                const cards = Array.from(byKey.values());
                for (const c of cards) {
                    const rows = floorStock.filter(f => getVehicle(f) === c.vehicle && getSupplier(f) === c.supplier);
                    for (const it of c.items) {
                        const row = rows.find(f => getItem(f) === it.name);
                        it.remainingQty = row ? toN(row.QtyRemaining ?? row.qtyRemaining) : 0;
                        it.remainingWeight = row ? toN(row.WeightRemaining ?? row.weightRemaining) : 0;
                    }
                    c.qtyIn = c.items.reduce((n, x) => n + x.qtyIn, 0);
                    c.weightIn = c.items.reduce((n, x) => n + x.weightIn, 0);
                    c.remainingQty = c.items.reduce((n, x) => n + x.remainingQty, 0);
                    c.remainingWeight = c.items.reduce((n, x) => n + (x.remainingWeight || 0), 0);
                }
                cards.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
                return cards;
            })();
            const openVehiclesCount = vehCards.filter(v => !v.settled && v.remainingQty > 0.01).length;
            const closedVehiclesCount = vehCards.length - openVehiclesCount;

            // صفحات بوابة الويب → مفاتيح كتالوج الترخيص. أي صفحة مقفولة تفضل ظاهرة باهتة وعليها 🔒،
            // والضغط عليها بيطلع رسالة الترقية بدل ما يفتحها (زي الكمبيوتر والموبايل بالظبط).
            const WEB_PAGE_KEYS = {
                'tab-dash': null,
                'tab-profit': 'AdvancedProfits',
                'tab-treasury': 'Expenses',
                'tab-payments': 'Treasury_PaymentVoucher',
                'tab-debts': 'Overdue',
                'tab-day': 'Reports_DaySummary',
                'tab-alerts': 'Notifications',
                'tab-shift': 'Shift_OpenClose',
                'tab-pos': 'POS',
                'tab-sales-reg': 'SalesRegister',
                'tab-pending': 'PendingInvoices',
                'tab-load': 'VehicleSupply',
                'tab-settle': 'Loads',
                'tab-stock': 'FloorStock',
                'tab-crate': 'Crates',
                'tab-wb': 'Weighbridge',
                'tab-col': 'Collections',
                'tab-exp': 'Expenses',
                'tab-pur': 'Purchases_Add',
                'tab-bank': 'BankingAndChecks',
                'tab-master': 'MasterData',
                'tab-statement': 'MasterData',
                'tab-key': 'Settings_CloudSync',
                'tab-shop': 'Settings_Vat',
                'tab-settlements': 'SettlementsAndAging',
                'tab-settings': 'Settings',
                'tab-ai': 'AI_Studio',
                'tab-dashprofits': 'View_Dashboard_Profits',
                'tab-postingrules': 'PostingRules',
                'tab-printer': 'Settings_Printers',
                'tab-log': 'AuditLogs',
                'tab-ledger': 'GeneralLedger',
                'tab-ifrs': 'IFRS',
                'tab-deleted': 'DeletedRecords',
                'tab-zeroprice': 'ZeroPriceInvoices',
                'tab-shifthist': 'ShiftHistory',
                'tab-variance': 'ShiftVarianceDecide',
                'tab-archive': 'Archive',
                'tab-eta': 'Feature_EInvoice',
                'tab-loadprofit': 'VehicleSupply'
            };
            const webPageKeys = Array.from(new Set(Object.values(WEB_PAGE_KEYS).filter(Boolean).concat(navModel.pageLicences())));
            const deniedPages = new Set(await licensing.deniedFor(key, webPageKeys));
            // بنود أزرار الشاشات (مش التبويبات): نفس الحساب، عشان الزرار المقفول يقول رسالة الترقية.
            const deniedActionKeys = await licensing.deniedFor(key, LICENCE_CATALOG_KEYS);
            const licLockedTab = (tabId) => !!WEB_PAGE_KEYS[tabId] && deniedPages.has(WEB_PAGE_KEYS[tabId]);
            const lockedTabsJs = {};
            Object.keys(WEB_PAGE_KEYS).forEach(t => { if (licLockedTab(t)) lockedTabsJs[t] = t; });

            // القائمة الجانبية = قائمة الديسكتوب الجانبية بالحرف (lib/nav.js): نفس الستة أقسام
            // بنفس الترتيب والأسماء والبنود. المقفول في الترخيص بيفضل ظاهر باهت وعليه 🔒 وبيقول
            // رسالة الترقية (زي الديسكتوب)، واللي المستخدم مش مصرح له بيفضل ظاهر وبيرفض برسالة صلاحية.
            const NAV = navModel.SECTIONS.map(sec => ({
                title: sec.title,
                open: sec.open,
                items: sec.items.map(it => {
                    const locked = it.lic ? deniedPages.has(it.lic) : false;
                    const allowed = !it.perm || sessPriv || sessPerms.includes(it.perm);
                    return { tab: it.tab || '', href: it.href || '', icon: it.icon, label: it.label, locked, allowed };
                }),
            }));

            // أزرار الشريط العلوي: نفس بوابة الترخيص — المقفول بيفضل ظاهر باهت وعليه 🔒 وبيقول رسالة الترقية.
            const licLocked = k => !!(k && deniedPages.has(k));
            // المقفول: الضغط بينادي رسالة الترقية بالحرف (نفس نص الديسكتوب)، والمفتوح بيمشي للشاشة.
            const tbBtn = (tab, lic, label) => licLocked(lic)
                ? `<button type="button" class="tb-btn nav-locked" onclick="licenceNotice('${label}')">${label} 🔒</button>`
                : `<button type="button" class="tb-btn" onclick="topAction('${tab}','${lic}','${label}')">${label}</button>`;
            const tbMenuBtn = (action, lic, label) => licLocked(lic)
                ? `<button type="button" class="nav-locked" onclick="licenceNotice('${label}')">${label} 🔒</button>`
                : `<button type="button" onclick="shiftAction('${action}','${lic}','${label}')">${label}</button>`;

            const currentOrigin = originOf(req);
            const pairingConfigJson = JSON.stringify({
                LocalUrl: currentOrigin,
                CloudUrl: currentOrigin,
                AgencyKey: key,
                AgencyName: data.agency_name || "وكالة ميزان"
            });
            const qrImageUrl = `https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(pairingConfigJson)}`;

            return sendHtml(res, 200, `<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="apple-touch-icon" sizes="180x180" href="/icon-180.png">
<link rel="icon" type="image/png" sizes="180x180" href="/icon-180.png">
<title>${esc(data.agency_name)} | منظومة ميزان السحابية</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700;800&family=Aref+Ruqaa:wght@700&display=swap');
body { font-family: 'Cairo', -apple-system, Tahoma, sans-serif; background: #200308; margin: 0; padding: 12px; padding-top: calc(12px + env(safe-area-inset-top)); padding-bottom: calc(12px + env(safe-area-inset-bottom)); color: #FAF4F1; }
#loginScreen { display: flex; justify-content: center; align-items: center; min-height: 90vh; }
.login-box { background: #2A040B; border: 1.8px solid #D4AF37; border-radius: 16px; max-width: 430px; width: 100%; padding: 28px; text-align: right; box-shadow: 0 15px 40px rgba(0,0,0,0.6); }
.login-header { text-align: center; margin-bottom: 20px; }
.login-header h2 { margin: 0 0 6px 0; color: #D4AF37; font-size: 24px; font-family: 'Aref Ruqaa', 'Cairo', serif; }
.login-header p { margin: 0; color: #C8B8B5; font-size: 13px; }
.badge { background: #5A0817; color: #FAF4F1; padding: 6px 10px; border-radius: 6px; font-weight: bold; font-size: 12.5px; text-align: center; margin-bottom: 15px; border: 1px solid #D4AF37; }

#mainAppScreen { display: none; background: #FAF4F1; border-radius: 12px; padding: 12px; color: #1E1E1E; box-shadow: 0 8px 30px rgba(0,0,0,0.5); }
.header { background: #2A040B; color: #FFF; padding: 16px; border-radius: 12px; text-align: center; border-bottom: 3px solid #D4AF37; margin-bottom: 10px; }
.header h2 { margin: 0; color: #D4AF37; font-size: 22px; font-family: 'Aref Ruqaa', 'Cairo', serif; }
.user-bar { background: #38050E; color: #D4AF37; padding: 8px 12px; border-radius: 8px; margin-top: 8px; font-size: 13px; display: flex; justify-content: space-between; align-items: center; }

.date-bar { background: #FFF; border: 1px solid #D4AF37; border-radius: 10px; padding: 10px 14px; margin-bottom: 12px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; box-shadow: 0 2px 6px rgba(0,0,0,0.05); }
.date-bar label { margin: 0; font-size: 12px; font-weight: bold; color: #5A0817; }
.date-bar input[type=date] { width: 135px; padding: 6px 8px; margin: 0; font-size: 12px; border: 1px solid #C8B8B5; }
.date-bar .quick-btn { width: auto; padding: 6px 10px; margin: 0; font-size: 11.5px; background: #2A040B; border: 1px solid #D4AF37; color: #D4AF37; border-radius: 6px; cursor: pointer; }
.date-bar .quick-btn:hover { background: #5A0817; color: white; }

.nav-scroll { display: flex; gap: 6px; overflow-x: auto; margin-bottom: 12px; padding-bottom: 6px; }
.tab-btn { background: #2A040B; color: #FAF4F1; border: 1px solid #D4AF37; padding: 9px 12px; border-radius: 8px; font-weight: bold; cursor: pointer; white-space: nowrap; font-size: 12px; font-family: inherit; }
.tab-btn.active { background: #5A0817; color: #D4AF37; border-color: #D4AF37; }
.tab-content { display: none; }
.tab-content.active { display: block; }

.card { background: #FFF; border-radius: 10px; padding: 14px; margin-bottom: 10px; box-shadow: 0 2px 8px rgba(0,0,0,0.06); border-right: 4px solid #5A0817; color: #1E1E1E; }
.val { font-size: 20px; font-weight: bold; color: #0D7857; margin-top: 4px; }
.form-card { background: #FFF; border-radius: 10px; padding: 16px; margin-bottom: 14px; border: 1.5px solid #D4AF37; box-shadow: 0 4px 12px rgba(0,0,0,0.08); color: #1E1E1E; }
label { font-size: 12.5px; font-weight: bold; margin-top: 8px; display: block; color: #5A0817; }
input, select, textarea { width: 100%; box-sizing: border-box; padding: 10px; margin-top: 4px; border-radius: 6px; border: 1.2px solid #C8B8B5; font-size: 13.5px; background: #FFF; color: #1E1E1E; font-family: inherit; font-weight: 600; }
.submit-btn { width: 100%; background: #5A0817; color: white; border: 1px solid #D4AF37; padding: 12px; border-radius: 8px; font-weight: bold; font-size: 14.5px; cursor: pointer; margin-top: 14px; font-family: inherit; }
.submit-btn:hover { background: #7A0B20; }
.logout-btn { background: #DC2626; color: white; border: 1px solid #D4AF37; padding: 4px 10px; border-radius: 6px; font-weight: bold; font-size: 11.5px; cursor: pointer; }
.logout-btn:hover { background: #B91C1C; }
table { width: 100%; border-collapse: collapse; margin-top: 10px; background: white; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 6px rgba(0,0,0,0.05); color: #1E1E1E; }
th, td { padding: 8px; border-bottom: 1px solid #EEE; text-align: right; font-size: 12px; }
th { background: #5A0817; color: white; }
.grid-2 { display: flex; gap: 8px; }
.grid-2 > div { flex: 1; }
.msg { color: #ff8a8a; font-size: 13.5px; margin-top: 10px; min-height: 18px; text-align: center; font-weight: bold; }
.topbar { position: sticky; top: 0; z-index: 30; background: #2A040B; color: #D4AF37; border: 1px solid #D4AF37; border-radius: 10px; padding: 8px 12px; margin-bottom: 10px; display: flex; align-items: center; gap: 12px; font-weight: 800; }
.hamb { width: auto; background: #D4AF37; color: #200308; border: none; border-radius: 8px; font-size: 22px; line-height: 1; padding: 6px 13px; cursor: pointer; }
.drawer-overlay { position: fixed; top: 0; right: 0; bottom: 0; left: 0; background: rgba(0,0,0,0.55); opacity: 0; pointer-events: none; transition: opacity .2s; z-index: 80; }
.drawer-overlay.show { opacity: 1; pointer-events: auto; }
.drawer { position: fixed; top: 0; right: 0; height: 100%; width: 300px; max-width: 86vw; background: #2A040B; border-left: 2px solid #D4AF37; transform: translateX(105%); transition: transform .25s; z-index: 90; display: flex; flex-direction: column; overflow-y: auto; color: #FAF4F1; }
.drawer.open { transform: translateX(0); }
.drawer-head { display: flex; justify-content: space-between; align-items: center; padding: 14px; border-bottom: 1px solid #5A0817; color: #D4AF37; font-size: 15px; }
.drawer-x { width: auto; background: transparent; color: #FAF4F1; border: none; font-size: 18px; cursor: pointer; }
.drawer-user { padding: 8px 14px; font-size: 12.5px; color: #C8B8B5; border-bottom: 1px solid #5A0817; }
.nav-group { border-bottom: 1px solid #38050E; }
.nav-gh { width: 100%; display: flex; justify-content: space-between; align-items: center; background: transparent; color: #D4AF37; border: none; padding: 12px 14px; font-weight: 800; font-size: 13.5px; cursor: pointer; font-family: inherit; }
.nav-gh i { font-style: normal; transition: transform .2s; }
.nav-group.open .nav-gh i { transform: rotate(180deg); }
.nav-gb { display: none; padding: 0 8px 8px; }
.nav-group.open .nav-gb { display: block; }
.nav-item { width: 100%; display: flex; align-items: center; gap: 8px; background: transparent; color: #FAF4F1; border: none; border-radius: 8px; padding: 10px 12px; font-size: 13.5px; cursor: pointer; text-align: right; font-family: inherit; }
.nav-item span { width: 24px; text-align: center; }
.nav-item:hover { background: #38050E; }
.nav-item.active { background: #5A0817; color: #D4AF37; font-weight: 800; }
.nav-item.nav-locked { opacity: .45; cursor: not-allowed; }
.drawer-foot { margin-top: auto; padding: 12px 14px; display: flex; gap: 8px; border-top: 1px solid #5A0817; }
.drawer-foot a, .drawer-foot button { flex: 1; text-align: center; text-decoration: none; background: #38050E; color: #D4AF37; border: 1px solid #D4AF37; border-radius: 8px; padding: 9px; font-size: 12.5px; cursor: pointer; font-family: inherit; }
.sync-note { background: #FFF; border: 1px solid #D4AF37; border-radius: 10px; padding: 8px 12px; margin-bottom: 12px; font-size: 12.5px; color: #5A0817; font-weight: bold; }
.sync-note.stale { background: #FEF3C7; border-color: #B45309; color: #92400E; }
.home-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 12px; margin-bottom: 12px; }
.big-card { background: linear-gradient(135deg, #2A040B, #4A0A14); color: #FAF4F1; border-radius: 14px; padding: 16px; cursor: pointer; border: 1.5px solid #D4AF37; border-top-width: 5px; box-shadow: 0 6px 18px rgba(0,0,0,0.25); transition: transform .12s; }
.big-card:hover { transform: translateY(-2px); }
.big-card.c-profit { border-top-color: #22c55e; } .big-card.c-treasury { border-top-color: #D4AF37; } .big-card.c-pay { border-top-color: #38bdf8; } .big-card.c-debt { border-top-color: #ef4444; }
.bc-top { display: flex; align-items: center; gap: 8px; font-weight: 800; font-size: 15px; color: #D4AF37; }
.bc-ico { font-size: 24px; }
.bc-val { font-size: 28px; font-weight: 800; margin: 10px 0 4px; }
.bc-sub { font-size: 12.5px; color: #C8B8B5; min-height: 18px; }
.bc-go { margin-top: 10px; font-size: 12px; color: #D4AF37; font-weight: bold; }
.mini-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; }
.mini { background: #FFF; border-radius: 10px; padding: 10px; border-right: 4px solid #5A0817; font-size: 12.5px; }
.mini b { display: block; font-size: 17px; color: #0D7857; margin-top: 3px; }
.pg-head { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
.pg-head h3 { margin: 0; color: #5A0817; }
.back-btn { width: auto; background: #5A0817; color: #D4AF37; border: 1px solid #D4AF37; border-radius: 8px; padding: 6px 12px; font-weight: bold; cursor: pointer; font-family: inherit; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; margin: 10px 0; }
.tile { background: #FFF; border-radius: 10px; padding: 10px; border: 1px solid #D4AF37; text-align: center; font-size: 12.5px; color: #5A0817; font-weight: bold; }
.tile b { display: block; font-size: 19px; color: #0D7857; margin-top: 4px; }
.tile.red b { color: #DC2626; }
.tbl-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
/* تنسيق موحّد للشاشات الضيقة: الجداول ما تخرجش برة الكارت، والكروت تترتب فوق بعض، والأزرار تفضل ظاهرة. */
@media (max-width: 900px) {
    .grid-2 { grid-template-columns: 1fr !important; }
    .tiles { grid-template-columns: 1fr 1fr !important; }
    table { font-size: 11px; }
    th, td { padding: 5px 4px; }
    .form-card { padding: 12px; }
    .submit-btn { width: 100%; }
}
@media (max-width: 560px) {
    .tiles { grid-template-columns: 1fr !important; }
    .date-bar { gap: 6px; }
    .date-bar input[type=date] { width: 100%; }
}
img, canvas, video { max-width: 100%; height: auto; }

/* ==== تمريرة التنسيق الموحّدة: نفس المسافات والكروت والعناوين في كل الشاشات ==== */
.tab-content { display: none; }
.tab-content.active { display: block; }
.tab-content > * + * { margin-top: 10px; }
.pg-head { display: flex; align-items: center; gap: 10px; margin: 0 0 8px; flex-wrap: wrap; }
.pg-head h3, .form-card h3, .card h3 { font-size: 15px; line-height: 1.6; margin: 0; }
h4.sec { font-size: 13px; color: #5A0817; margin: 14px 0 6px; padding-bottom: 4px; border-bottom: 1px solid #E5D6D2; }
.form-card, .card { padding: 14px; border-radius: 12px; }
.form-card > label, .form-card > div > label { display: block; margin: 10px 0 4px; font-size: 12.5px; font-weight: 700; color: #5A3A40; }
.form-card input, .form-card select, .form-card textarea { width: 100%; }
.grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 14px; }
.tbl-wrap { border: 1px solid #E5D6D2; border-radius: 10px; overflow-x: auto; background: #fff; }
.tbl-wrap table { margin: 0; }
th { white-space: nowrap; }
td { vertical-align: middle; }
.empty-cell { color: #8A6A70; text-align: center; padding: 16px; font-size: 12.5px; }
.muted { color: #5A3A40; }
.submit-btn { margin-top: 12px; }

.empty { color: #888; font-size: 13px; padding: 8px; }
.note { color: #666; font-size: 12px; line-height: 1.7; }
h4.sec { margin: 16px 0 4px; color: #5A0817; }
body.nonpriv .priv-only { display: none !important; }
body.busy .submit-btn { opacity: .6; pointer-events: none; }
.toast { position: fixed; bottom: 18px; left: 50%; transform: translateX(-50%); background: #2A040B; color: #FAF4F1; border: 1px solid #D4AF37; border-radius: 10px; padding: 10px 16px; z-index: 200; font-size: 13px; max-width: 90vw; box-shadow: 0 6px 20px rgba(0,0,0,.4); }
.toast.err { background: #7f1d1d; }
.mini-btn { width: auto; background: #5A0817; color: #D4AF37; border: 1px solid #D4AF37; border-radius: 6px; padding: 3px 8px; cursor: pointer; font-size: 11.5px; font-family: inherit; margin: 1px; }
.mini-btn.red { background: #DC2626; color: #fff; }
.tb-tools { display: flex; gap: 6px; align-items: center; margin: 8px 0 0; flex-wrap: wrap; }
.tb-tools input { flex: 1; min-width: 140px; margin: 0; padding: 7px 9px; }
.bdg { display: inline-block; border-radius: 10px; padding: 2px 8px; font-size: 11px; font-weight: bold; }
.bdg.red { background: #FEE2E2; color: #B91C1C; }
.bdg.amber { background: #FEF3C7; color: #92400E; }
.alerts .al { border-radius: 8px; padding: 8px 10px; margin: 6px 0; font-size: 12.5px; font-weight: bold; }
.al.red { background: #FEE2E2; color: #991B1B; border: 1px solid #F87171; }
.al.amber { background: #FEF3C7; color: #92400E; border: 1px solid #F59E0B; }
.modal-bg { position: fixed; top: 0; right: 0; bottom: 0; left: 0; background: rgba(0,0,0,.6); z-index: 150; display: flex; align-items: flex-start; justify-content: center; overflow: auto; padding: 16px; }
.modal { background: #FAF4F1; color: #1E1E1E; border: 2px solid #D4AF37; border-radius: 14px; padding: 16px; max-width: 560px; width: 100%; }
.line-box { background: #FFF; border: 1px solid #D4AF37; border-radius: 10px; padding: 8px; margin: 8px 0; }
#offlineBadge { display: none; background: #B45309; color: #fff; border-radius: 8px; padding: 3px 10px; font-size: 11.5px; font-weight: bold; }
.chart-card { background: #FFF; border: 1px solid #D4AF37; border-radius: 12px; padding: 10px; margin: 10px 0; }
.act-row { display: flex; gap: 8px; flex-wrap: wrap; margin: 10px 0; }
.act-row .submit-btn { width: auto; margin-top: 0; padding: 9px 14px; font-size: 13px; }

/* ===== تمريرة التنسيق على كل المقاسات (360 / 768 / 1366) — نفس الألوان والستايل ===== */
/* 1) الحاوية: عرض أقصى مريح، فالشاشة الواسعة ما تمدّش الكروت والجداول على 1300 بكسل */
#mainAppScreen { max-width: 1240px; margin: 0 auto; }

/* 2) الهيدر: مضغوط، والعنوان يمين وشريط الموظف شمال على الشاشات الواسعة */
.header { padding: 12px 16px; }
.header h2 { font-size: 20px; line-height: 1.45; }
.user-bar { display: inline-flex; align-items: center; justify-content: flex-start; gap: 10px; flex-wrap: wrap; width: auto; max-width: 100%; margin-top: 8px; padding: 6px 12px; font-size: 12.5px; }
@media (min-width: 900px) {
  .header { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; column-gap: 18px; row-gap: 3px; text-align: right; }
  .header h2 { grid-column: 1; text-align: right; margin: 0; }
  .header > div:not(.user-bar) { grid-column: 1; text-align: right; }
  .user-bar { grid-column: 2; grid-row: 1 / span 2; justify-self: end; margin-top: 0; }
}

/* 3) الشريط العلوي: عنوان الشاشة في سطر واحد، ما يدفعش زرار القائمة */
.topbar { min-height: 46px; padding: 6px 12px; flex-wrap: wrap; }
.topbar #topTitle { flex: 1 1 auto; min-width: 0; text-align: right; font-size: 15px; line-height: 1.5; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* شريط أدوات الديسكتوب: نفس أزراره بنفس الترتيب (فاتورة/تغذية/إشعارات/واتساب/عمليات الوردية) */
.tb-btn { width: auto; background: #38050E; color: #D4AF37; border: 1px solid #D4AF37; border-radius: 8px; padding: 6px 10px; font-size: 12px; font-weight: 800; cursor: pointer; font-family: inherit; }
.tb-btn:hover { background: #5A0817; }
.tb-btn.nav-locked, .tb-menu button.nav-locked { opacity: .45; cursor: not-allowed; }
.tb-menu-wrap { position: relative; }
.tb-menu { display: none; position: absolute; top: 110%; right: 0; z-index: 120; min-width: 230px; background: #2A040B; border: 1px solid #D4AF37; border-radius: 10px; padding: 6px; box-shadow: 0 10px 26px rgba(0,0,0,.5); }
.tb-menu.open { display: block; }
.tb-menu button { display: block; width: 100%; text-align: right; background: transparent; color: #FAF4F1; border: 0; border-radius: 8px; padding: 9px 10px; font-size: 12.5px; font-family: inherit; cursor: pointer; }
.tb-menu button:hover { background: #5A0817; color: #D4AF37; }
/* تخطيط الشاشات اللي على الديسكتوب مقسومة عمودين (التحصيل، نقطة البيع) */
.split-2 { display: grid; grid-template-columns: minmax(300px, 380px) minmax(0, 1fr); gap: 12px; align-items: start; }
@media (max-width: 900px) { .split-2 { grid-template-columns: 1fr; } }
.filters-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: end; }
.filters-row label { display: flex; flex-direction: column; font-size: 11.5px; font-weight: 800; color: #5A0817; margin: 0; }
.filters-row input, .filters-row select { margin-top: 3px; padding: 6px 8px; font-size: 12.5px; }
.debt-card { display: flex; justify-content: space-between; align-items: center; gap: 8px; background: #FFF; border: 1px solid #D4AF37; border-radius: 8px; padding: 8px 10px; margin: 8px 0; font-size: 12px; font-weight: 800; color: #5A0817; }
.debt-card b { font-size: 15px; color: #DC2626; }
label.chk { display: flex; align-items: center; gap: 8px; font-weight: 800; color: #5A0817; margin: 8px 0; }
#salesRegTable th, #salesRegTable td, #colTable th, #colTable td { white-space: nowrap; }
/* ترويسة لوحة الديسكتوب */
.hero { background: linear-gradient(135deg,#2A040B,#4A0A14); border: 1.5px solid #D4AF37; border-radius: 14px; padding: 14px 16px; margin-bottom: 10px; color: #FAF4F1; text-align: right; }
.hero-name { font-size: 20px; font-weight: 800; color: #FAF4F1; }
.hero-tag { font-size: 12px; color: #D4AF37; margin-top: 2px; }
.hero-meta { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-top: 8px; font-size: 12px; color: #E5D6D2; }
.badge-shift { background: #38050E; border: 1px solid #D4AF37; color: #D4AF37; border-radius: 999px; padding: 3px 10px; font-weight: 800; font-size: 11.5px; }
.big-card.c-sales { border-top-color: #38bdf8; }
.nav-item.nav-noperm { opacity: .55; }

/* 4) رأس الشاشة + شريط الأزرار المقفولة: الأزرار في سطر مستقل، بحجم المحتوى */
.pg-head { flex-wrap: wrap; row-gap: 8px; }
.pg-head h3 { flex: 1 1 60%; min-width: 0; }
.locked-bar { flex: 1 1 100% !important; display: flex; flex-wrap: wrap; gap: 6px; }
.locked-bar .btn { width: auto !important; flex: 0 0 auto; margin-top: 0 !important; }

/* 5) الجداول: العناوين تتلف في سطرين بدل ما تتقطع، والأرقام ما تتكسرش */
.tbl-wrap { width: 100%; max-width: 100%; overflow-x: auto; }
.tbl-wrap > table { table-layout: auto; width: auto; min-width: 100%; }
th { white-space: normal; vertical-align: bottom; line-height: 1.35; }
td { white-space: nowrap; }
/* على الموبايل: خط وبادينج أضيق عشان أكبر عدد أعمدة يدخل من غير ما يتقص؛
   الجداول العريضة (٧ أعمدة زي سجل المبيعات) بتتحرك جوه الكارت، وخلاياها ما تتقصش من نص الرقم */
@media (max-width: 560px) {
  .tbl-wrap th, .tbl-wrap td { padding: 6px 5px; font-size: 11px; line-height: 1.4; }
}

/* 5ب) سجل المبيعات على الموبايل: كارت لكل فاتورة بنفس الأعمدة ونفس الترتيب،
   والجدول زي ما هو على التابلت واللابتوب */
@media (max-width: 560px) {
  .tbl-wrap > table.cards-m { display: block; width: 100%; min-width: 0; background: transparent; box-shadow: none; border-radius: 0; margin: 0; }
  .cards-m thead { display: none; }
  .cards-m tbody { display: block; }
  .cards-m tr { display: block; background: #FFF; border: 1px solid #E5D6D2; border-radius: 10px; padding: 8px 10px; margin: 0 0 8px; }
  .cards-m td { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; border: 0; padding: 4px 0; text-align: left; white-space: normal; }
  .cards-m td::before { content: attr(data-label); color: #5A0817; font-weight: bold; font-size: 11px; flex: 0 0 auto; }
  .cards-m td[data-label="إجراء"] { justify-content: flex-start; padding-top: 6px; }
  .cards-m td[data-label="إجراء"]::before { display: none; }
}

/* 6) الكروت والمربعات: أعمدة تلقائية على الواسع، وعمود واحد على الضيق */
.tiles, .mini-row { grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); }
.home-grid { grid-template-columns: repeat(auto-fit, minmax(235px, 1fr)); }

/* 7) الحقول: ما تتمددش على 1200 بكسل في شاشة كبيرة */
@media (min-width: 1000px) {
  .form-card input:not([type=checkbox]):not([type=radio]), .form-card select, .form-card textarea,
  .card input:not([type=checkbox]):not([type=radio]), .card select, .card textarea { max-width: 620px; }
  .tb-tools input { max-width: 420px; }
}

/* 8) الرسم البياني: حجمه طبيعي على الشاشة الكبيرة */
#chart7 svg { max-width: 720px; height: auto; display: block; margin: 0 auto; }

/* 9) النافذة المنبثقة والتنبيه: ما يخرجوش برة الشاشة */
.modal { max-width: min(560px, 100%); }
.toast { max-width: min(520px, 92vw); }
@media (max-width: 480px) {
  .modal-bg { padding: 8px; }
  .modal { padding: 12px; }
  .header h2 { font-size: 18px; }
  th, td { font-size: 11.5px; }
}
</style>
</head>
<body>

    <!-- 1. شاشة تسجيل الدخول المسبقة للموظفين -->
    <div id="loginScreen">
        <div class="login-box">
            <div class="login-header">
                <h2>🏢 ${esc(data.agency_name)}</h2>
                <p>منظومة ميزان | تسجيل دخول الموظفين</p>
            </div>
            
            <div class="badge">🔐 بوابة تسجيل الدخول الآمنة</div>

            <form onsubmit="handleUserLogin(event)">
                <label style="color:#D4AF37;">اختر المستخدم / الموظف</label>
                ${users && users.length > 0 ? `
                <select id="loginUserSelect" onchange="syncSelectedUserText()" required style="background:#FAF4F1;">
                    ${users.map(u => `<option value="${esc(u.Username || u.username)}">${esc(u.FullName || u.fullName || u.Username)} (${esc(u.JobTitle || u.job_title || u.Role || 'محاسب')})</option>`).join('')}
                </select>
                <input type="hidden" id="loginUserInput" value="${esc(users[0].Username || users[0].username)}" />
                ` : `
                <input type="text" id="loginUserInput" placeholder="اسم المستخدم أو admin" required style="background:#FAF4F1;" />
                `}

                <label style="color:#D4AF37;">كلمة المرور</label>
                <input type="password" id="loginPassInput" placeholder="أدخل كلمة المرور الخاصة بك" required style="background:#FAF4F1;" />

                <button type="submit" class="submit-btn" style="background:#5A0817;margin-top:20px;">🚀 دخول للمنظومة</button>
                <div class="msg" id="loginErrorMsg"></div>
            </form>
        </div>
    </div>

    <!-- 2. الشاشة الرئيسية لجميع الأقسام والخدمات -->
    <div id="mainAppScreen">
        <div class="header">
            <h2>🏢 ${esc(data.agency_name)}</h2>
            <div style="font-size:11px; color:#C8B8B5; margin-top:4px;">اليومية: ${esc(data.logical_date)} | آخر مزامنة: ${new Date(data.last_sync).toLocaleTimeString('ar-EG', { timeZone: 'Africa/Cairo' })}</div>
            <div class="user-bar">
                <span id="activeUserLabel">👤 الموظف: --</span>
                <span id="offlineBadge" onclick="flushOffline()" style="cursor:pointer"></span>
            </div>
        </div>

        <!-- شريط الفلترة التاريخية: بيظهر على شاشة التقارير/الأرباح بس.
             القرار في updateDateBar() — الباقي كله (بيع، تحصيل، مصروفات، عملاء، إعدادات، طابعات، أصناف، اقتران) مخفي منه. -->
        <div class="date-bar" id="dateBar" style="display:none">
            <label>📅 من:</label>
            <input type="date" id="filterFromDate" onchange="applyGlobalDateFilter()" />
            <label>إلى:</label>
            <input type="date" id="filterToDate" onchange="applyGlobalDateFilter()" />
            <button type="button" class="quick-btn" onclick="setDateRange('today')">اليوم</button>
            <button type="button" class="quick-btn" onclick="setDateRange('month')">الشهر الحالي</button>
            <button type="button" class="quick-btn" onclick="setDateRange('all')">عرض الكل</button>
            <span id="rangeLabel" class="note" style="margin-right:auto;"></span>
        </div>

        <!-- شريط علوي = شريط أدوات الديسكتوب (MainWindow.xaml/MainHeaderToolbar) -->
        <div class="topbar">
            <button type="button" class="hamb" onclick="openDrawer()" aria-label="قائمة الأقسام والدفاتر" title="قائمة الأقسام والدفاتر">☰</button>
            <button type="button" class="tb-btn" onclick="goHome()" title="الرئيسية">🏠</button>
            ${tbBtn('tab-pos', 'POS', 'فاتورة (F1)')}
            ${tbBtn('tab-exp', 'Treasury_CashInjection', 'تغذية (F8)')}
            ${tbBtn('tab-alerts', 'Notifications', '🔔 الإشعارات (' + alerts.length + ')')}
            ${tbBtn('tab-day', 'Reports_DaySummary', '💬 تقرير واتساب')}
            <div class="tb-menu-wrap">
                <button type="button" class="tb-btn" onclick="toggleShiftMenu(event)">⚡ عمليات الوردية ▼</button>
                <div class="tb-menu" id="shiftMenu">
                    ${tbBtn('tab-shift', 'Shift_OpenClose', '🔄 تبديل مستخدم / وردية')}
                    ${tbBtn('tab-shift', 'Shift_OpenClose', '🏁 تقفيل الوردية الحالية')}
                    ${tbMenuBtn('freeze', 'Day_Freeze', '🔒 تجميد وإغلاق اليومية')}
                    ${tbMenuBtn('catchup', 'Day_Reopen', '⏭️ ترحيل اليومية إلى اليوم')}
                    <button type="button" onclick="handleLogout()">🚪 تسجيل الخروج</button>
                </div>
            </div>
            <span id="topTitle">🏠 الرئيسية</span>
        </div>
        <div id="drawerOverlay" class="drawer-overlay" onclick="closeDrawer()"></div>
        <aside id="drawer" class="drawer">
            <div class="drawer-head"><b>📌 أقسام ودفاتر المنظومة</b><button type="button" class="drawer-x" onclick="closeDrawer()">✖</button></div>
            <div class="drawer-user" id="drawerUser">👤 --</div>
            <nav>
                ${NAV.map((g, gi) => `<div class="nav-group${g.open ? ' open' : ''}">
                    <button type="button" class="nav-gh" onclick="toggleGroup(this)"><span>${g.title}${navModel.SECTIONS[gi] && navModel.SECTIONS[gi].id === 'reports' ? ' <a href="javascript:switchTab(\'tab-reports\')" style="color:#D4AF37;font-size:11px;font-weight:800">(قائمة)</a>' : ''}</span><i>▾</i></button>
                    <div class="nav-gb">${g.items.map(it => {
                        const cls = `nav-item${it.locked ? ' nav-locked' : (it.allowed ? '' : ' nav-noperm')}`;
                        const click = it.locked ? `licenceNotice('${String(it.label).replace(/[\"']/g, '').replace(/^[^\u0600-\u06FF]+/, '')}')` : (it.allowed ? (it.href ? `location.href='${it.href}'` : `switchTab('${it.tab}')`) : `toast('ليس لديك صلاحية فتح هذه الشاشة','err')`);
                        return `<button type="button" class="${cls}" data-tab="${it.tab || ''}" data-title="${esc(it.label)}" onclick="${click}"><span>${it.icon || ''}</span>${esc(it.label)}${it.locked ? ' 🔒' : ''}</button>`;
                    }).join('')}</div>
                </div>`).join('')}
                <div class="nav-group open">
                    <button type="button" class="nav-gh" onclick="toggleGroup(this)"><span>${navModel.CUSTOM_SECTION.title}</span><i>▾</i></button>
                    <div class="nav-gb" id="customScreensNav"><button type="button" class="nav-item" onclick="switchTab('tab-customscreens')"><span>📑</span>الدفاتر المسجلة</button></div>
                </div>
            </nav>
            <div class="drawer-foot"><a href="/account">👤 حسابي وتراخيصي</a><button type="button" onclick="handleLogout()">🚪 خروج</button></div>
        </aside>

        <!-- 1. الرئيسية = لوحة الديسكتوب (MainWindow.xaml): نفس الكروت الأربعة بنفس الترتيب
             والأسماء والأسطر التفصيلية، وكل كارت بيفتح نفس الشاشة اللي بيفتحها على الكمبيوتر. -->
        <div id="tab-dash" class="tab-content active">
            <div class="hero">
                <div class="hero-name">${esc(data.agency_name)}</div>
                <div class="hero-tag">دقة الحساب.. وعدالة الميزان</div>
                <div class="hero-meta">
                    <span class="badge-shift">${shiftBadge}</span>
                    <span>📅 اليومية: ${esc(logicalDay)}</span>
                </div>
            </div>
            ${syncLine}
            ${partiesWarn}
            ${archiveWarn}
            <div class="home-grid">
                <div class="big-card c-treasury" onclick="switchTab('tab-treasury')">
                    <div class="bc-top"><span class="bc-ico">💰</span>رصيد الدرج</div>
                    <div class="bc-val">${fm(drawerCash)} ج</div>
                    <div class="bc-sub">المتوقع في الوردية المفتوحة: ${fm(shiftCash)} ج</div>
                    <div class="bc-go">عرض حركة الخزينة ↗</div>
                </div>
                <div class="big-card c-sales" onclick="switchTab('tab-sales-reg')">
                    <div class="bc-top"><span class="bc-ico">💵</span>مبيعات اليوم</div>
                    <div class="bc-val">${fm(dSales)} ج</div>
                    <div class="bc-sub">إجمالي المبيعات: ${fm(dGross)} ج | مرتجعات: ${fm(dReturns)} ج | الصافي: ${fm(dSales)} ج</div>
                    <div class="bc-go">عرض سجل الفواتير ↗</div>
                </div>
                <div class="big-card c-profit" onclick="switchTab('tab-profit')">
                    <div class="bc-top"><span class="bc-ico">📈</span>أرباح اليوم</div>
                    <div class="bc-val">${fm(profitToday)} ج</div>
                    <div class="bc-sub">${ledger.hasData ? 'من قيود اليوم في الأستاذ' : 'من حساب الكمبيوتر وقت المزامنة'}</div>
                    <div class="bc-go">تقرير الأرباح ↗</div>
                </div>
                <div class="big-card c-debt" onclick="switchTab('tab-debts')">
                    <div class="bc-top"><span class="bc-ico">👥</span>ديون السوق (لينا)</div>
                    <div class="bc-val">${fm(receivables == null ? totalDebt : receivables)} ج</div>
                    <div class="bc-sub">${fm0(debtors.length)} عميل مدين • آجل غير مسدد: ${fm(pendingTotal)} ج</div>
                    <div class="bc-go">أعمار الديون ↗</div>
                </div>
            </div>
            ${alerts.length ? `<div onclick="switchTab('tab-alerts')" style="cursor:pointer">${alertsHtml}</div>` : ''}
            <div class="mini-row">
                <div class="mini">💵 مبيعات اليوم<b>${fm(dSales)} ج</b></div>
                <div class="mini">🚚 سيارات مفتوحة<b>${fm0(openCarsTotal)}</b></div>
                <div class="mini">📦 برانيك بالسوق<b>${fm0(m.crates_in_market)}</b></div>
            </div>
            <div class="chart-card"><b style="color:#5A0817">📊 آخر 7 أيام (من بيانات المزامنة)</b><div id="chart7"></div></div>
            <p class="note">رصيد الدرج وديون السوق وأرباح اليوم محسوبين من نفس أستاذ الكمبيوتر (lib/webdata.js) — نفس أرقام لوحة الديسكتوب.</p>
        </div>

        <!-- تفاصيل: الأرباح -->
        <div id="tab-zeroprice" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>🏷️ الفواتير الصفرية غير المسعرة</h3></div>
            <div class="card">
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end">
                    <label>من <input type="date" id="zpFrom"></label>
                    <label>إلى <input type="date" id="zpTo"></label>
                    <button type="button" class="btn" onclick="loadZeroPrice()">عرض</button>
                </div>
                <div id="zpState" style="margin-top:8px;font-size:13px;color:#666">تعديل سعر الفاتورة الصفرية متاح من هنا — اضغط «عرض» بعد التعديل.</div>
                <div id="zpBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-shifthist" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>🗂️ أرشيف الورديات</h3></div>
            <div class="card">
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end">
                    <label>من <input type="date" id="shFrom"></label>
                    <label>إلى <input type="date" id="shTo"></label>
                    <button type="button" class="btn" onclick="loadShiftHistory()">عرض</button>
                </div>
                <div id="shState" style="margin-top:8px;font-size:13px;color:#666">عرض فقط — هتبقى متاحة في التحديثات الجاية.</div>
                <div id="shBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-variance" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>⚖️ فروق الورديات المعلّقة</h3></div>
            <div class="card">
                <button type="button" class="btn" onclick="loadVariances()">عرض الفروق</button>
                <div id="vrState" style="margin-top:8px;font-size:13px;color:#666">عرض فقط — هتبقى متاحة في التحديثات الجاية.</div>
                <div id="vrBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-settlements" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>⚖️ التسويات والمقاصة وأعمار الديون</h3></div>
            <div class="card">
                <button type="button" class="btn" onclick="loadSettlements()">تحديث</button>
                <div id="stState" style="margin-top:8px;font-size:13px;color:#666">عرض فقط — هتبقى متاحة في التحديثات الجاية.</div>
                <div id="stBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-settings" class="tab-content">
<div class="act-row"><button type="button" class="btn" style="background:#2A040B" onclick="switchTab('tab-key')">🔑 كود الوكالة والاقتران</button><button type="button" class="btn" style="background:#2A040B" onclick="switchTab('tab-shop')">🧾 ضريبة القيمة المضافة</button><button type="button" class="btn" style="background:#2A040B" onclick="switchTab('tab-eta')">🧾 الفاتورة الإلكترونية</button><button type="button" class="btn" style="background:#2A040B" onclick="switchTab('tab-printer')">🖨️ إعدادات الطابعات</button><button type="button" class="btn" style="background:#2A040B" onclick="switchTab('tab-postingrules')">🧩 قواعد الترحيل</button><button type="button" class="btn" style="background:#2A040B" onclick="switchTab('tab-ai')">🤖 استوديو الذكاء الاصطناعي</button><button type="button" class="btn" style="background:#2A040B" onclick="switchTab('tab-dashprofits')">📈 أرباح لوحة المعلومات</button><button type="button" class="btn" style="background:#2A040B" onclick="switchTab('tab-customscreens')">📑 الدفاتر المخصصة</button></div>
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>⚙️ لوحة الإعدادات</h3></div>

            <!-- المستخدمون والصلاحيات: نفس أعمدة UsersWindow على الكمبيوتر (الحالة/اسم الدخول/الاسم/المسمى/الدور/الصلاحيات) -->
            <h4 class="sec">👥 المستخدمون والصلاحيات</h4>
            <div class="act-row"><button type="button" class="btn" style="background:#5A0817" onclick="usersLoad()">🔄 تحديث من الكمبيوتر</button></div>
            <div id="usersState" class="note" style="margin:6px 0">اضغط «تحديث من الكمبيوتر» لعرض حسابات المستخدمين وصلاحياتهم.</div>
            <div id="usersBody"></div>
            <div class="form-card" style="margin-top:10px">
                <h3 style="margin-top:0;color:#5A0817;" id="userFormTitle">➕ مستخدم جديد</h3>
                <form onsubmit="userSave(event)">
                    <input type="hidden" name="id" value="0" />
                    <div class="grid-2">
                        <div><label>اسم الدخول</label><input type="text" name="username" required /></div>
                        <div><label>الاسم بالكامل</label><input type="text" name="fullName" required /></div>
                    </div>
                    <div class="grid-2">
                        <div><label>كلمة السر (فاضية في التعديل = تفضل زي ما هي)</label><input type="password" name="password" autocomplete="new-password" /></div>
                        <div><label>المسمى الوظيفي</label><input type="text" name="jobTitle" value="محاسب" /></div>
                    </div>
                    <div class="grid-2">
                        <div><label>الدور</label><select name="role"><option value="محاسب">محاسب</option><option value="admin">مدير عام</option></select></div>
                        <div><label>الحالة</label>
                            <label style="display:flex;gap:8px;align-items:center;font-weight:normal;margin-top:6px"><input type="checkbox" name="isActive" checked style="width:auto;margin:0" /> الحساب نشط</label>
                        </div>
                    </div>
                    <div class="act-row">
                        <button type="submit" class="submit-btn" data-write="user.save" data-lic="Settings_Users" style="width:auto">💾 حفظ المستخدم</button>
                        <button type="button" class="btn" id="userCancel" style="display:none;background:#B91C1C" onclick="userReset()">إلغاء التعديل</button>
                    </div>
                    <p class="note" style="margin:8px 0 0">تعديل الصلاحيات التفصيلية (سطح المكتب/الموبايل/السيرفر) من شاشة الكمبيوتر «المستخدمون والصلاحيات» — الويب بيعرض الصلاحيات الممنوحة زي ما هي.</p>
                </form>
            </div>

            <div class="card" style="margin-top:10px">
                <button type="button" class="btn" onclick="loadSettingsSummary()">تحديث</button>
                <div id="setState" style="margin-top:8px;font-size:13px;color:#666">عرض فقط — هتبقى متاحة في التحديثات الجاية.</div>
                <div id="setBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-ai" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>🤖 استوديو الذكاء الاصطناعي</h3></div>
            <div class="card">
                <button type="button" class="btn" onclick="loadAiStatus()">تحديث</button>
                <div id="aiState" style="margin-top:8px;font-size:13px;color:#666">عرض فقط — هتبقى متاحة في التحديثات الجاية.</div>
                <div id="aiBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-dashprofits" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>📈 أرباح لوحة المعلومات</h3></div>
            <div class="card">
                <button type="button" class="btn" onclick="loadDashboardProfits()">تحديث</button>
                <div id="dpState" style="margin-top:8px;font-size:13px;color:#666">أرقام الكمبيوتر الرسمية.</div>
                <div id="dpBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-postingrules" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>🧩 قواعد الترحيل</h3></div>
            <div class="card">
                <button type="button" class="btn" onclick="loadPostingRules()">تحديث</button>
                <div id="prState" style="margin-top:8px;font-size:13px;color:#666">عرض فقط — هتبقى متاحة في التحديثات الجاية.</div>
                <div id="prBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-archive" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>📦 أرشيف العمليات</h3></div>
            <div class="card">
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end">
                    <label>النوع <select id="arKind" onchange="loadArchive()">
                        <option value="invoices">فواتير</option>
                        <option value="loads">حمولات</option>
                        <option value="collections">تحصيلات</option>
                        <option value="expenses">مصروفات</option>
                    </select></label>
                    <button type="button" class="btn" onclick="loadArchive()">تحديث</button>
                </div>
                <div id="arState" style="margin-top:8px;font-size:13px;color:#666">اضغط «تحديث» لعرض أرشيف الكمبيوتر.</div>
                <div id="arBody" style="margin-top:8px"></div>
            </div>

            <!-- النسخ الاحتياطي: إنشاء/استرجاع النسخة بيتم من الكمبيوتر (مفيش أمر للويب)،
                 والترحيل اليدوي للأرشيف ليه أمر backup.runArchive ومقفول ببوابة الكتابة. -->
            <div class="card" style="margin-top:10px">
                <h3 style="margin-top:0;color:#5A0817;">💾 النسخ الاحتياطي والأرشفة</h3>
                <div class="grid-2">
                    <div><label>ترحيل يدوي للأرشيف: أقدم من (أيام)</label><input type="number" id="arDays" step="1" min="1" value="90" /></div>
                    <div style="display:flex;align-items:end"><button type="button" class="btn" style="background:#5A0817" data-write="backup.runArchive" data-lic="Manual_Archive" onclick="arRunArchive()">🗄️ ترحيل يدوي للأرشيف</button></div>
                </div>
                <p class="note" style="margin:8px 0 0">إنشاء النسخة الاحتياطية واسترجاعها بيتعملوا من شاشة الكمبيوتر «النسخ الاحتياطي والأرشيف» (ملف على جهاز الكمبيوتر). الويب بيعرض الأرشيف ويرجّع منه، ومش بينزّل نسخة كاملة من قاعدة البيانات.</p>
            </div>
        </div>

        <div id="tab-eta" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>🧾 الفاتورة الإلكترونية والضريبة</h3></div>
            <div class="card">
                <button type="button" class="btn" onclick="loadEta()">عرض الإعدادات</button>
                <div id="etaState" style="margin-top:8px;font-size:13px;color:#666">عرض فقط — هتبقى متاحة في التحديثات الجاية.</div>
                <div id="etaBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-ledger" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>📚 دفتر الأستاذ وميزان المراجعة</h3></div>
            <div class="card">
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end">
                    <label>من <input type="date" id="glFrom"></label>
                    <label>إلى <input type="date" id="glTo"></label>
                    <button type="button" class="btn" onclick="loadLedger()">عرض ميزان المراجعة</button>
                </div>
                <div id="glState" style="margin-top:8px;font-size:13px;color:#666">الأرقام من نفس شاشة «دفتر الأستاذ» على الكمبيوتر، ومفيش أي رقم بيتحسب في الويب.</div>
                <div id="glBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-ifrs" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>📑 القوائم المالية IFRS</h3></div>
            <div class="card">
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end">
                    <label>من <input type="date" id="ifFrom"></label>
                    <label>إلى <input type="date" id="ifTo"></label>
                    <button type="button" class="btn" onclick="loadIfrs()">عرض القوائم</button>
                </div>
                <div id="ifState" style="margin-top:8px;font-size:13px;color:#666">القوايم من نفس شاشة «التقارير المالية» على الكمبيوتر.</div>
                <div id="ifBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-deleted" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>🗑️ سجل المحذوفات</h3></div>
            <div class="card">
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end">
                    <label>الجدول <select id="dlTable" onchange="loadDeleted()"><option value="">الكل</option></select></label>
                    <button type="button" class="btn" onclick="loadDeleted()">تحديث</button>
                </div>
                <div id="dlState" style="margin-top:8px;font-size:13px;color:#666">عرض فقط — هتبقى متاحة في التحديثات الجاية.</div>
                <div id="dlBody" style="margin-top:8px"></div>
            </div>
        </div>

        ${userCanLoadProfit ? `<div id="tab-loadprofit" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>🚚 ربح السيارات</h3></div>
            <div class="card" id="lpPanel">
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end">
                    <label>من <input type="date" id="lpFrom" onchange="lpReset()"></label>
                    <label>إلى <input type="date" id="lpTo" onchange="lpReset()"></label>
                    <label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="lpSettled" checked onchange="lpReset()"> يشمل المسدَّد</label>
                    <button type="button" class="btn" onclick="loadLoadProfit()">عرض أرباح السيارات</button>
                </div>
                <div id="lpState" style="margin-top:8px;font-size:13px;color:#666">الأرقام من نفس شاشة «ربح السيارات» على الكمبيوتر، ومفيش أي رقم بيتحسب في الويب.</div>
                <div id="lpBody" style="margin-top:8px"></div>
            </div>
        </div>` : ''}
        ${sessPriv ? `        <div id="tab-profit" class="tab-content" data-priv="1">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>📈 الأرباح</h3></div>
            ${syncLine}
            <div class="tiles">
                <div class="tile">أرباح اليوم (من الأستاذ)<b>${fm(profitToday)} ج</b></div>
                <div class="tile">مبيعات اليوم (الصافي)<b>${fm(dSales)} ج</b></div>
                <div class="tile">مبيعات الفترة<b data-sum="sale" data-unit=" ج">0 ج</b></div>
                <div class="tile">عدد الفواتير<b data-cnt="sale">0</b></div>
                <div class="tile red">مصروفات الفترة<b data-sum="exp" data-unit=" ج">0 ج</b></div>
                <div class="tile">تحصيلات الفترة<b data-sum="in" data-unit=" ج">0 ج</b></div>
            </div>
            <p class="note">صافي الربح يحسبه برنامج الكمبيوتر وقت المزامنة. مبيعات ومصروفات وتحصيلات الفترة هنا <b>مجموع جزئي</b> لآخر الصفوف اللي وصلت من الكمبيوتر (بحد أقصى 600 صف)، مش تقرير الفترة الكامل — استخدم تقرير الكمبيوتر للأرقام النهائية.</p>
            <h4 class="sec">🔐 الإقفال: اليومية والشهر والسنة</h4>
            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">⏸️ اليومية</h3>
                <div class="act-row">
                    <button type="button" class="btn" style="background:#5A0817" data-write="day.close" data-lic="Day_Freeze" onclick="fiscalDayClose()">⏸️ تجميد وإنهاء اليومية وبدء يومية جديدة</button>
                </div>
                <div class="grid-2" style="margin-top:8px">
                    <div><label>تاريخ اليومية المراد فك تجميدها</label><input type="date" id="fcReopenDate" value="${esc(logicalDay)}" /></div>
                    <div style="display:flex;align-items:end"><button type="button" class="btn" style="background:#B45309" data-write="day.reopen" data-lic="Day_Reopen" onclick="fiscalDayReopen()">🔓 إلغاء تجميد اليومية</button></div>
                </div>
                <p class="note" style="margin:8px 0 0">تجميد اليومية بيرفض لو فيه ورديات مفتوحة (زي الكمبيوتر)، وبياخد نسخة احتياطية قبل ما يبدأ يومية جديدة.</p>
            </div>

            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">📅 إقفال الشهر</h3>
                <div class="grid-2">
                    <div><label>السنة</label><select id="fcMonthYear"></select></div>
                    <div><label>الشهر</label><select id="fcMonth">
                        <option value="1">1 — يناير</option><option value="2">2 — فبراير</option><option value="3">3 — مارس</option>
                        <option value="4">4 — أبريل</option><option value="5">5 — مايو</option><option value="6">6 — يونيو</option>
                        <option value="7">7 — يوليو</option><option value="8">8 — أغسطس</option><option value="9">9 — سبتمبر</option>
                        <option value="10">10 — أكتوبر</option><option value="11">11 — نوفمبر</option><option value="12">12 — ديسمبر</option>
                    </select></div>
                </div>
                <button type="button" class="btn" style="background:#5A0817;margin-top:8px" data-write="fiscal.closeMonth" data-lic="Fiscal_CloseYear" onclick="fiscalCloseMonth()">🔒 اعتماد وإقفال الشهر وتجميد أيامه</button>
            </div>

            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">🗓️ الإقفال السنوي</h3>
                <div class="grid-2">
                    <div><label>السنة المالية</label><select id="fcYear"></select></div>
                    <div><label>خيارات الإقفال</label>
                        <label style="display:flex;gap:8px;align-items:center;font-weight:normal;margin-top:6px"><input type="checkbox" id="fcRollover" checked style="width:auto;margin:0" /> ترحيل الأرصدة للسنة الجديدة</label>
                        <label style="display:flex;gap:8px;align-items:center;font-weight:normal"><input type="checkbox" id="fcGenerateOpening" checked style="width:auto;margin:0" /> توليد قيود الأرصدة الافتتاحية</label>
                    </div>
                </div>
                <label style="display:flex;gap:8px;align-items:center;font-weight:normal;margin-top:6px"><input type="checkbox" id="fcNoBackup" style="width:auto;margin:0" /> أكمل حتى لو تعذّرت النسخة الاحتياطية التلقائية (غير مُستحسن)</label>
                <button type="button" class="btn" style="background:#B91C1C;margin-top:8px" data-write="fiscal.closeYear" data-lic="Fiscal_CloseYear" onclick="fiscalCloseYear()">🔒 تنفيذ الإقفال السنوي وترحيل الأرباح</button>
                <p class="note" style="margin:8px 0 0">الكمبيوتر بياخد نسخة احتياطية قبل الإقفال؛ لو فشلت بيرفض ويكمّل بس لو أكّدت الخيار فوق.</p>
            </div>

            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">🔓 فك إقفال فترة</h3>
                <p class="note" style="margin-top:0">فك الإقفال على الكمبيوتر بيطلب رقم الفترة (recordId) ومتاح للمدير العام فقط. اكتبه هنا لو عندك رقمه من شاشة الكمبيوتر.</p>
                <div class="grid-2">
                    <div><label>رقم فترة الإقفال (recordId)</label><input type="number" id="fcReopenId" step="1" min="1" /></div>
                    <div style="display:flex;align-items:end"><button type="button" class="btn" style="background:#B45309" data-write="fiscal.reopen" data-lic="Fiscal_CloseYear" onclick="fiscalReopen()">🔓 إلغاء وفك الإقفال</button></div>
                </div>
            </div>

            <h4 class="sec">فواتير المبيعات</h4>
            <div class="tbl-wrap"><table>
                <thead><tr><th>الفاتورة</th><th>التاريخ</th><th>العميل</th><th>الصنف</th><th>الإجمالي</th></tr></thead>
                <tbody id="profSalesBody">${recentSales.map(s => `<tr data-date="${esc((s.Date || s.date || '').slice(0, 10))}" data-k="sale" data-amt="${toN(s.Value || s.value)}"><td><b>${esc(s.InvoiceNo || s.invoiceNo)}</b></td><td>${esc(s.Date || s.date)}</td><td>${esc(s.Customer || s.customer)}</td><td>${esc(s.Item || s.item)}</td><td>${fm(s.Value || s.value)} ج</td></tr>`).join('')}</tbody>
            </table></div>
            <h4 class="sec">💸 مصروفات الفترة</h4>
            <div class="tbl-wrap"><table>
                <thead><tr><th>التاريخ</th><th>البند</th><th>البيان</th><th>المبلغ</th></tr></thead>
                <tbody id="profExpBody">${expenses.map(e => `<tr data-date="${esc((e.Date || e.date || '').slice(0, 10))}"><td>${esc(e.Date || e.date)}</td><td>${esc(e.Category || e.category)}</td><td>${esc(e.Description || e.description)}</td><td>${fm(e.Amount || e.amount)} ج</td></tr>`).join('')}</tbody>
            </table></div>
            <h4 class="sec">📥 تحصيلات الفترة</h4>
            <div class="tbl-wrap"><table>
                <thead><tr><th>السند</th><th>التاريخ</th><th>العميل</th><th>المبلغ</th><th>الطريقة</th></tr></thead>
                <tbody id="profColBody">${collections.map(c => `<tr data-date="${esc((c.Date || c.date || '').slice(0, 10))}"><td><b>${esc(c.ReceiptNo || c.receiptNo)}</b></td><td>${esc(c.Date || c.date)}</td><td>${esc(c.Customer || c.customer)}</td><td>${fm(c.Amount || c.amount)} ج</td><td>${esc(c.PaymentMethod || c.paymentMethod)}</td></tr>`).join('')}</tbody>
            </table></div>

        <h4 class="sec">تقرير الفترة (حساب الكمبيوتر الرسمي)</h4>
        <div class="card" id="rptPanel">
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end">
                <label>من <input type="date" id="rptFrom" onchange="rptReset()"></label>
                <label>إلى <input type="date" id="rptTo" onchange="rptReset()"></label>
                <button type="button" class="btn" onclick="loadPeriodReport()">تقرير الفترة</button>
            </div>
            <div id="rptState" style="margin-top:8px;font-size:13px;color:#666">اختار الفترة واضغط «تقرير الفترة». الأرقام بتيجي من حساب الكمبيوتر الرسمي، مش من صفوف المزامنة.</div>
            <div id="rptBody"></div>
        </div>
        <h4 class="sec">كشف حساب</h4>
        <div class="card">
            <p class="note" style="margin:0 0 8px">كشف الحساب بقى شاشة واحدة في قسم «٢) البيانات الأساسية» — نفس الشاشة اللي بتتفتح من زر «📑 كشف حساب موحد (عميل/مورد)» على الديسكتوب.</p>
            <button type="button" class="submit-btn" style="width:auto" onclick="switchTab('tab-statement')">📑 فتح كشف الحساب</button>
        </div>
        </div>
        ` : ''}
        <!-- تفاصيل: الخزنة -->
        <div id="tab-treasury" class="tab-content" data-priv="1">
<div class="act-row"><button type="button" class="btn" style="background:#2A040B" onclick="switchTab('tab-payments')">🧾 المدفوعات</button></div>
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>💰 الخزنة</h3></div>
            ${syncLine}
            <div class="tiles">
                <div class="tile">نقدية الدرج<b>${fm(drawerCash)} ج</b></div>
                <div class="tile">أرصدة البنوك<b>${fm(bankTotal)} ج</b></div>
                <div class="tile">إجمالي الخزنة<b>${fm(drawerCash + bankTotal)} ج</b></div>
                <div class="tile red">مصروفات الفترة<b data-sum="exp" data-unit=" ج">0 ج</b></div>
            </div>
            <h4 class="sec">💵 حركة الدرج (حقن وسحب نقدية)</h4>
            <div class="form-card">
                <form onsubmit="cashInjectSubmit(event)">
                    <div class="grid-2">
                        <div><label>نوع الحركة</label>
                            <select name="type">
                                <option value="حقن">حقن نقدية للدرج</option>
                                <option value="سحب">سحب نقدية من الدرج</option>
                            </select>
                        </div>
                        <div><label>المبلغ (ج)</label><input type="number" name="amount" step="0.01" min="0.01" required /></div>
                    </div>
                    <div class="grid-2">
                        <div><label>البيان / السبب</label><input type="text" name="reason" placeholder="مثال: تغذية الدرج من الخزينة" /></div>
                        <div><label>التاريخ</label><input type="date" name="date" value="${esc(logicalDay)}" /></div>
                    </div>
                    <button type="submit" class="submit-btn" data-lic="Treasury_CashInjection" data-write="cash.inject" style="width:auto">💾 تسجيل حركة الدرج</button>
                    <p class="note" style="margin:8px 0 0">الحركة بتتنفّذ على الكمبيوتر (cash.inject) وبتتطلب وردية مفتوحة لنفس المستخدم — نفس شرط شاشة الدرج هناك.</p>
                </form>
            </div>
            ${cashInjections.length ? `<div class="tbl-wrap"><table><thead><tr><th>التاريخ</th><th>النوع</th><th>المبلغ</th><th>البيان</th><th>بواسطة</th></tr></thead><tbody>${cashInjections.slice(0, 50).map(c => `<tr>
                <td>${esc(String(c.Date || c.date || '').slice(0, 10))}</td>
                <td>${esc(c.Type || c.type || '')}</td>
                <td>${fm(c.Amount || c.amount)} ج</td>
                <td>${esc(c.Reason || c.reason || '')}</td>
                <td>${esc(c.CreatedBy || c.createdBy || '')}</td>
            </tr>`).join('')}</tbody></table></div>` : '<div class="empty">لا توجد حركات درج مسجلة.</div>'}

            <h4 class="sec">🏦 الحسابات البنكية</h4>
            ${bankAccounts.length ? `<div class="tbl-wrap"><table><tr><th>البنك / الحساب</th><th>رقم الحساب</th><th>الرصيد</th></tr>${bankAccounts.map(b => `<tr><td><b>${esc(b.BankName || b.bankName)}</b> (${esc(b.AccountName || b.accountName)})</td><td>${esc(b.AccountNumber || b.accountNumber)}</td><td>${fm(b.Balance || b.balance)} ج</td></tr>`).join('')}</table></div>` : '<div class="empty">لا توجد حسابات بنكية مسجلة.</div>'}
            <h4 class="sec">🧾 الشيكات</h4>
            ${checksTable(allChecks)}
            <button type="button" class="back-btn" style="margin-top:12px" onclick="switchTab('tab-exp')">عرض المصروفات وتسجيل مصروف ◂</button>
        </div>

        <!-- تفاصيل: المدفوعات -->
        <div id="tab-payments" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>🧾 المدفوعات</h3></div>
            ${syncLine}
            <div class="tiles">
                <div class="tile">مقبوض عند البيع<b data-sum="salepaid" data-unit=" ج">0 ج</b></div>
                <div class="tile">سندات التحصيل<b data-sum="in" data-unit=" ج">0 ج</b></div>
                <div class="tile">إجمالي المقبوضات<b data-sum="in+salepaid" data-unit=" ج">0 ج</b></div>
                <div class="tile red">المصروفات<b data-sum="exp" data-unit=" ج">0 ج</b></div>
            </div>
            <h4 class="sec">📥 سندات التحصيل</h4>
            <div class="tbl-wrap"><table>
                <thead><tr><th>السند</th><th>التاريخ</th><th>العميل</th><th>المبلغ</th><th>الطريقة</th></tr></thead>
                <tbody id="payInBody">${collections.map(c => `<tr data-date="${esc((c.Date || c.date || '').slice(0, 10))}" data-k="in" data-amt="${toN(c.Amount || c.amount)}"><td><b>${esc(c.ReceiptNo || c.receiptNo)}</b></td><td>${esc(c.Date || c.date)}</td><td>${esc(c.Customer || c.customer)}</td><td>${fm(c.Amount || c.amount)} ج</td><td>${esc(c.PaymentMethod || c.paymentMethod)}</td></tr>`).join('')}</tbody>
            </table></div>
            <h4 class="sec">💵 مبالغ مدفوعة عند البيع</h4>
            <div class="tbl-wrap"><table>
                <thead><tr><th>الفاتورة</th><th>التاريخ</th><th>العميل</th><th>المدفوع</th></tr></thead>
                <tbody id="salePaidBody">${recentSales.filter(s => toN(s.PaidAmount || s.paidAmount) > 0).map(s => `<tr data-date="${esc((s.Date || s.date || '').slice(0, 10))}" data-k="salepaid" data-amt="${toN(s.PaidAmount || s.paidAmount)}"><td><b>${esc(s.InvoiceNo || s.invoiceNo)}</b></td><td>${esc(s.Date || s.date)}</td><td>${esc(s.Customer || s.customer)}</td><td>${fm(s.PaidAmount || s.paidAmount)} ج</td></tr>`).join('')}</tbody>
            </table></div>
            <h4 class="sec">💸 المصروفات</h4>
            <div class="tbl-wrap"><table>
                <thead><tr><th>التاريخ</th><th>البند</th><th>البيان</th><th>المبلغ</th></tr></thead>
                <tbody id="payOutBody">${expenses.map(e => `<tr data-date="${esc((e.Date || e.date || '').slice(0, 10))}" data-k="exp" data-amt="${toN(e.Amount || e.amount)}"><td>${esc(e.Date || e.date)}</td><td>${esc(e.Category || e.category)}</td><td>${esc(e.Description || e.description)}</td><td>${fm(e.Amount || e.amount)} ج</td></tr>`).join('')}</tbody>
            </table></div>
            <h4 class="sec">📥 فواتير المشتريات</h4>
            ${genTable(purchases, 'لا توجد فواتير مشتريات.')}
        </div>

        <!-- تفاصيل: المديونيات -->
        <div id="tab-debts" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">▸ الرئيسية</button><h3>📒 المديونيات</h3></div>
            ${syncLine}
            <div class="tiles">
                <div class="tile red">إجمالي المديونيات<b>${fm(totalDebt)} ج</b></div>
                <div class="tile">عدد العملاء المدينين<b>${debtors.length}</b></div>
                <div class="tile red">فواتير آجلة غير مسددة<b>${fm(pendingTotal)} ج</b></div>
                <div class="tile">أرصدة دائنة للعملاء<b>${fm(Math.abs(totalCredit))} ج</b></div>
            </div>
            <input type="text" id="debtSearch" placeholder="🔎 ابحث باسم العميل..." oninput="filterDebts()" />
            <h4 class="sec">العملاء المدينون (الأعلى مديونية أولاً)</h4>
            ${debtors.length ? `<div class="tbl-wrap"><table><thead><tr><th>العميل</th><th>المديونية</th><th>إجراء</th></tr></thead><tbody id="debtBody">${debtors.map(x => `<tr data-name="${esc(x.name)}"><td><b>${esc(x.name)}</b></td><td style="color:#DC2626;font-weight:bold;">${fm(x.bal)} ج</td><td><button type="button" class="mini-btn" data-cust="${esc(x.name)}" data-amt="${x.bal}" onclick="quickCollect(this)">💵 تحصيل</button> <button type="button" class="mini-btn" data-n="${esc(x.name)}" onclick="openStatement('c', this.getAttribute('data-n'))">📄 كشف</button></td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">لا توجد مديونيات.</div>'}
            ${creditors.length ? `<h4 class="sec">أرصدة دائنة (للعميل عند الوكالة)</h4><div class="tbl-wrap"><table><thead><tr><th>العميل</th><th>الرصيد</th></tr></thead><tbody id="creditBody">${creditors.map(x => `<tr data-name="${esc(x.name)}"><td>${esc(x.name)}</td><td>${fm(Math.abs(x.bal))} ج</td></tr>`).join('')}</tbody></table></div>` : ''}
            <h4 class="sec">📄 الفواتير الآجلة غير المسددة</h4>
            ${pendingTable(pendingInv)}
        </div>

        <!-- شاشة عرض كود الوكالة والاقتران الفوري بالـ QR -->
        <!-- ضريبة القيمة المضافة: مفتاح المحل ونسبته. الحفظ بيمر على نفس أمر الكمبيوتر (shop.vat.set) -->
        <div id="tab-shop" class="tab-content" data-priv="1">
            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">🧾 ضريبة القيمة المضافة</h3>
                <p class="note" style="margin-top:0;">المفتاح لكل محل على حدة ويحدده التاجر. مقفول = لا تُحسب ضريبة ولا تظهر في فاتورة أو إيصال أو كشف حساب. مفتوح = تُحسب على صافي كل سطر بعد الخصم وتُضاف على الإجمالي، وتُرحَّل على حساب 2200.</p>
                <label style="display:flex;align-items:center;gap:8px;font-weight:bold;">
                    <input type="checkbox" id="vatEnabled" ${VAT_ACTIVE ? 'checked' : ''} style="width:auto;margin:0;" />
                    تفعيل ضريبة القيمة المضافة على فواتير البيع
                </label>
                <label style="margin-top:10px;">نسبة الضريبة % (مثال: 14)</label>
                <input type="number" id="vatRate" step="0.5" min="0" max="100" value="${VAT_ACTIVE ? VAT_RATE : (VAT_RATE || 0)}" />
                <div id="vatState" style="margin:10px 0;font-weight:bold;color:${VAT_ACTIVE ? '#15803D' : '#B45309'};">
                    ${VAT_ACTIVE ? `مفعّلة الآن بنسبة ${VAT_RATE}%` : 'مقفولة الآن: لا ضريبة على أي فاتورة'}
                </div>
                <button type="button" class="submit-btn" onclick="saveShopVat()">💾 حفظ إعداد الضريبة</button>
                <p class="note">الحفظ بيتم على الكمبيوتر (صاحب الحساب والدفاتر) وبينزل هنا مع أول مزامنة.</p>
            </div>
        </div>

        <div id="tab-key" class="tab-content" data-priv="1">
            <div class="form-card" style="text-align:center;">
                <h3 style="margin-top:0;color:#5A0817;">🔑 كود ربط الوكالة السحابي واقتران الهواتف</h3>
                <p style="color:#666;font-size:12.5px;">استخدم هذا الكود أو امسح الباركود بالكاميرا لربط أجهزة الكمبيوتر والهواتف بهذه الوكالة فوراً.</p>

                <div style="background:#FFF;border:2px dashed #D4AF37;border-radius:12px;padding:15px;display:inline-block;margin:10px auto;">
                    <img src="${esc(qrImageUrl)}" alt="QR Code" style="width:200px;height:200px;display:block;margin:auto;" />
                    <div style="font-size:11px;color:#888;margin-top:6px;">امسح من كاميرا الهاتف أو برنامج الكمبيوتر</div>
                </div>

                <div style="max-width:380px;margin:auto;text-align:right;">
                    <label>كود ربط الوكالة السري (Agency Sync Key):</label>
                    <div style="display:flex;gap:6px;">
                        <input type="text" id="dispKey" value="${esc(key)}" readonly style="text-align:center;font-weight:bold;font-family:Consolas;letter-spacing:1px;" />
                        <button type="button" class="btn" style="width:auto;margin:4px 0 0 0;padding:8px 14px;" onclick="copyText('dispKey')">📋 نسخ</button>
                    </div>

                    <label style="margin-top:12px;">رابط السيرفر السحابي (Cloud Server URL):</label>
                    <div style="display:flex;gap:6px;">
                        <input type="text" id="dispUrl" value="${esc(currentOrigin)}" readonly style="text-align:center;font-family:Consolas;" />
                        <button type="button" class="btn" style="width:auto;margin:4px 0 0 0;padding:8px 14px;" onclick="copyText('dispUrl')">📋 نسخ</button>
                    </div>
                </div>

                <div style="background:#FDF4DF;border:1px solid #D4AF37;border-radius:8px;padding:10px;margin-top:16px;text-align:right;font-size:12px;line-height:1.8;">
                    <b>💡 خطوات ربط برنامج الكمبيوتر:</b><br>
                    1. افتح برنامج <b>ميزان</b> على الكمبيوتر ➔ <b>الإعدادات</b> ➔ <b>الربط والمزامنة السحابية</b>.<br>
                    2. الصق <b>رابط السيرفر</b> في خانة (عنوان السيرفر السحابي).<br>
                    3. الصق <b>كود الوكالة</b> في خانة (كود ربط الوكالة السري) واضغط حفظ ثم <b>(مزامنة فورية الآن)</b>.
                </div>
            </div>
        </div>

        <!-- 2. نقطة البيع وسلة الفواتير (POS) -->
        <!-- 2أ. فتح الوردية: نفس أمر shift.open على الكمبيوتر، مفيش وردية بتتفتح هنا -->
        <div id="tab-shift" class="tab-content">
<div class="act-row"><button type="button" class="btn" style="background:#2A040B" onclick="switchTab('tab-shifthist')">🗂️ أرشيف الورديات</button></div>
            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">🕘 الوردية: فتح وتقفيل من الويب</h3>
                <p class="note" style="margin-top:0;">البيع والمصروفات والمشتريات وتوريد السيارات وميزان البسكول والبرانيك ما بيتسجلوش على الكمبيوتر غير لما يكون فيه وردية مفتوحة (ما عدا المدير). الفتح والتقفيل هنا بيتبعتوا للكمبيوتر كأوامر <b>shift.open</b> و <b>shift.close</b>، والكمبيوتر هو اللي بيحسب المتوقع والفرق ويقفل الوردية.</p>
                <label>اسم الدرج</label>
                <input type="text" id="shiftDrawerName" value="الدرج الرئيسي" />
                <p class="note" style="margin:6px 0 0 0;">اكتب نفس اسم الدرج اللي الوردية اتفتحت بيه (من الويب أو من الديسكتوب)، لأن الكمبيوتر بيدوّر على الوردية بنفس الاسم.</p>
            </div>

            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">🔓 فتح وردية</h3>
                <form onsubmit="handleShiftOpen(event)">
                    <label>رصيد افتتاح الدرج (جنيه)</label>
                    <input type="number" name="OpeningCash" value="0" step="0.5" min="0" required />
                    <button type="submit" class="submit-btn">🔓 فتح الوردية</button>
                </form>
            </div>

            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">🔒 تقفيل الوردية</h3>
                <p class="note" style="margin-top:0;">الأرقام بتيجي من الكمبيوتر (نفس شاشة تقفيل الوردية هناك). اضغط «عرض ملخص الوردية» الأول عشان تشوف المتوقع في الدرج، وبعدها اكتب النقدية اللي عدّيتها.</p>
                <button type="button" class="submit-btn" onclick="loadShiftSummary()">🔄 عرض ملخص الوردية المفتوحة</button>
                <div id="shiftSummaryBox" style="display:none;margin-top:12px;">
                    <div class="tiles">
                        <div class="tile">عهدة افتتاحية<b id="shiftOpening">0 ج</b></div>
                        <div class="tile">داخل الدرج<b id="shiftCashIn">0 ج</b></div>
                        <div class="tile">خارج من الدرج (مصروفات)<b id="shiftCashOut">0 ج</b></div>
                        <div class="tile">المتوقع في الدرج<b id="shiftExpected">0 ج</b></div>
                    </div>
                    <p class="note" id="shiftWho" style="margin:6px 0;"></p>
                    <form onsubmit="handleShiftClose(event)">
                        <label>النقدية الفعلية المعدودة (جنيه)</label>
                        <input type="number" name="ActualCash" id="shiftActualCash" value="0" step="0.5" min="0" required oninput="calcShiftVariance()" />
                        <div class="card" style="margin-top:10px;background:#FDF4DF;border-right-color:#D4AF37;">
                            <div>الفرق: <b id="shiftVarianceTxt" style="font-size:18px;color:#5A0817;">0 ج</b></div>
                        </div>
                        <div id="shiftDeficitBox" style="display:none;margin-top:10px;">
                            <label>معالجة العجز</label>
                            <select name="DeficitOption">
                                <option value="expense">اعتماده كمصروف عجز على الشركة</option>
                                <option value="employee">تحميله على الكاشير (سلفة تُستقطع من الراتب)</option>
                            </select>
                        </div>
                        <label>ملاحظات</label>
                        <textarea name="Notes" rows="2"></textarea>
                        <button type="submit" class="submit-btn">🔒 تقفيل الوردية</button>
                    </form>
                </div>
                <p class="note" style="margin-top:10px;">الفتح والتقفيل محتاجين صلاحية «فتح وتقفيل الورديات» لنفس المستخدم. التقفيل بيتنفّذ على الكمبيوتر زي شاشة التقفيل هناك، ومفيش وردية بتتقفل من السيرفر.</p>
            </div>
        </div>

        <!-- 2. نقطة البيع = POSCartWindow.xaml على الديسكتوب: نفس ترتيب الإدخال
             (١ العميل ومديونيته — ٢ سيارة المورد — ٣ الصنف المتاح على السيارة — العدد/الوزن/السعر/الخصم)،
             ونفس أعمدة السلة العشرة، ونفس بلوك الإجمالي (الإجمالي/طريقة الدفع/المستلم كاش والفكة/المتبقي آجل). -->
        <div id="tab-pos" class="tab-content">
            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">🛒 نقطة البيع وتحرير الفواتير</h3>
                <form id="f-pos" onsubmit="handlePosSubmit(event)">
                    <div id="partiesNote" class="note" style="display:none;margin-bottom:8px;"></div>

                    <label>👤 1. العميل</label>
                    <select name="Customer" id="posCustSelect" required onchange="posCustomerChanged()">
                        <option value="عميل نقدي">عميل نقدي</option>
                        ${customers.map(c => `<option value="${esc(getName(c))}" data-debt="${getBalance(c)}">${esc(getName(c))}</option>`).join('')}
                    </select>
                    <div class="debt-card"><span>المديونية وعهد البرانيك:</span><b id="posCustDebt">0.00 ج</b></div>

                    <label>🚚 2. سيارة المورد / الحمولة</label>
                    <select name="LoadKey" id="posLoadSelect">
                        <option value="" data-supplier="">مبيعات مباشرة (بدون سيارة)</option>
                        ${loads.map(l => `<option value="${esc(getSupplier(l))} | ${esc(getVehicle(l))} | ${esc(getDate(l))}" data-supplier="${esc(getSupplier(l))}">${esc(getSupplier(l))} | ${esc(getVehicle(l))} (${esc(getItem(l))})</option>`).join('')}
                    </select>

                    <label>3. الصنف المحمل بالسيارة: <span id="posAvailable" class="note" style="font-weight:800;color:#B91C1C;">متاح: 0</span></label>
                    <select name="Item" id="posItemSelect" required onchange="posItemChanged()">
                        ${items.map(i => `<option value="${esc(getName(i))}" data-supplier="${esc(getSupplier(i))}" data-price="${getPrice(i)}">${esc(getName(i))} - [${esc(getSupplier(i))}]</option>`).join('')}
                    </select>

                    <div class="grid-2">
                        <div>
                            <label>درجة الفرز</label>
                            <select name="Grade" id="posGrade">
                                <option value="فرز أول ممتاز">فرز أول ممتاز</option>
                                <option value="فرز أول">فرز أول</option>
                                <option value="فرز ثاني">فرز ثاني</option>
                                <option value="مرفوض">مرفوض</option>
                            </select>
                        </div>
                        <div>
                            <label>نوع الوعاء</label>
                            <select name="CrateType" id="posCrateType">
                                <option value="برنيكة بلاستيك">برنيكة بلاستيك</option>
                                <option value="صندوق خشب">صندوق خشب</option>
                                <option value="كرتونة">كرتونة</option>
                            </select>
                        </div>
                    </div>

                    <div class="grid-2">
                        <div>
                            <label>العدد (الصناديق)</label>
                            <input type="number" name="Qty" id="posQty" value="0" step="1" oninput="calcPosTotal()" />
                        </div>
                        <div>
                            <label>الوزن القائم (كجم) <span id="posNetHint" class="note" style="font-weight:800;color:#15803D;">الصافي: 0 ك</span></label>
                            <input type="number" name="Weight" id="posWeight" value="0" step="0.1" oninput="calcPosTotal()" />
                        </div>
                    </div>

                    <div class="grid-2">
                        <div>
                            <label>السعر</label>
                            <input type="number" name="Price" id="posPrice" value="0" step="0.5" required oninput="calcPosTotal()" />
                            <div id="posPriceSource" class="note" style="margin-top:4px;"></div>
                        </div>
                        <div>
                            <label>الخصم للسطر (ج)</label>
                            <input type="number" name="Discount" id="posDisc" value="0" step="0.5" oninput="calcPosTotal()" />
                        </div>
                    </div>

                    <div class="debt-card"><span>قيمة الصنف الحالي:</span><b id="posLineTotal">0.00 ج</b></div>

                    <div class="act-row">
                        <button type="submit" class="submit-btn">➕ إضافة صنف للفاتورة الحالية</button>
                    </div>

                    <h4 class="sec">📋 محتويات سلة الفاتورة الحالية</h4>
                    <div class="tbl-wrap">
                        <table id="posCartTable">
                            <thead><tr>
                                <th>#</th><th>الصنف/الفرز</th><th>بضاعة الوكالة</th><th>المورد</th><th>العدد</th>
                                <th>الوزن الصافي</th><th>السعر</th><th>الخصم</th><th>الإجمالي</th><th>حذف</th>
                            </tr></thead>
                            <tbody id="posCartBody"><tr><td colspan="10" class="empty-cell">السلة فاضية — املأ الصنف والكمية واضغط «إضافة صنف للفاتورة الحالية».</td></tr></tbody>
                        </table>
                    </div>
                    <div class="debt-card" style="background:#2A040B;color:#fff;border-color:#D4AF37;">
                        <span>إجمالي السلة: <b id="posCartTotal" style="color:#D4AF37;">0.00 ج</b></span>
                        <span id="posCartCount" style="font-size:12px;color:#C8B8B5;">0 صنف</span>
                    </div>

                    <h4 class="sec">💳 الإجمالي والدفع</h4>
                    <div class="debt-card"><span>إجمالي الفاتورة:</span><b id="posTotalTxt">0.00 ج</b></div>
                    <div id="posVatTxt" style="display:none;margin:6px 0;font-size:12.5px;font-weight:bold;color:#B45309;"></div>
                    <label>طريقة الدفع</label>
                    <select name="PaymentMethod" id="posPayMethod" onchange="posPayMethodChanged()">
                        <option value="نقدي (كاش)">نقدي (كاش)</option>
                        <option value="آجل على الحساب">آجل على الحساب</option>
                        <option value="إنستاباي (InstaPay)">إنستاباي (InstaPay)</option>
                        <option value="فودافون كاش / محفظة">فودافون كاش / محفظة</option>
                    </select>
                    <div class="grid-2">
                        <div>
                            <label>المستلم كاش <span id="posChange" class="note" style="font-weight:800;color:#15803D;">الفكة: 0.00 ج</span></label>
                            <input type="number" id="posPaid" value="0" step="0.5" oninput="posPaidChanged()" />
                        </div>
                        <div>
                            <label>المتبقي (الباقي آجل)</label>
                            <input type="text" id="posRemain" value="0.00 ج" readonly />
                        </div>
                    </div>
                    <label>بائع الأرضية</label>
                    <input type="text" id="posSalesman" value="عام" />

                    <div class="act-row">
                        <button type="button" class="submit-btn" style="background:#0D7857;border-color:#0D7857;" onclick="posSaveCart()">💾 حفظ الفاتورة (Enter)</button>
                    </div>
                    <p class="note" style="margin:6px 0 0 0;">لو الكمبيوتر رد بأن مفيش وردية مفتوحة، افتح وردية من «⚡ عمليات الوردية» في الشريط العلوي.</p>
                </form>
            </div>

            <h4 class="sec">🧾 الفواتير السابقة</h4>
            <div class="tbl-wrap">
                <table>
                    <thead><tr><th>الفاتورة</th><th>التاريخ</th><th>العميل</th><th>بائع الأرضية</th><th>الدفع</th><th>الإجمالي</th><th>المدفوع</th><th>المتبقي</th><th>السيارة/الحمولة</th><th>مرتجع</th><th>ملغاة</th></tr></thead>
                    <tbody id="posPrevBody">
                        ${recentSales.slice(0, 40).map(x => `<tr><td><b>${esc(x.InvoiceNo || x.invoiceNo)}</b></td><td>${esc(String(x.Date || x.date || '').slice(0, 10))}</td><td>${esc(x.Customer || x.customer)}</td><td>${esc(x.Salesman || x.salesman || 'عام')}</td><td>${esc(x.PaymentMethod || x.paymentMethod || '')}</td><td>${fm(x.Value || x.value)}</td><td>${fm(x.PaidAmount || x.paidAmount)}</td><td>${fm(x.RemainingAmount || x.remainingAmount)}</td><td>${esc(x.LoadKey || x.loadKey || '')}</td><td>${(x.IsReturn === true || x.IsReturn === 1) ? '✔' : ''}</td><td></td></tr>`).join('')}
                    </tbody>
                </table>
            </div>
        </div>

        <!-- 3. سجل المبيعات = SalesRegisterWindow.xaml على الديسكتوب:
             نفس الفلاتر (من/إلى/الصنف/المورد/العميل/السداد + بحث سريع)، ونفس الأعمدة الأربعتاشر
             بنفس الترتيب، ونفس شريط الإجماليات تحت (العمليات/الصناديق/الوزن/المبيعات/المدفوع/المتبقي). -->
        <div id="tab-sales-reg" class="tab-content">
            <div class="pg-head"><h3>📋 سجل فواتير المبيعات واليومية الشاملة</h3><span id="salesSummaryBadge" style="font-weight:bold;color:#5A0817;"></span></div>
            <div class="card">
                <div class="filters-row">
                    <label>من <input type="date" id="srFrom" onchange="renderSalesRegister()"></label>
                    <label>إلى <input type="date" id="srTo" onchange="renderSalesRegister()"></label>
                    <label>الصنف <select id="srItem" onchange="renderSalesRegister()"><option value="">الكل</option>${Array.from(new Set(recentSales.map(x => x.Item || x.item || '').filter(Boolean))).sort((a, b) => String(a).localeCompare(String(b), 'ar')).map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join('')}</select></label>
                    <label>المورد <select id="srSupplier" onchange="renderSalesRegister()"><option value="">الكل</option>${suppliers.map(x => `<option value="${esc(getName(x))}">${esc(getName(x))}</option>`).join('')}</select></label>
                    <label>العميل <select id="srCustomer" onchange="renderSalesRegister()"><option value="">الكل</option>${customers.map(x => `<option value="${esc(getName(x))}">${esc(getName(x))}</option>`).join('')}</select></label>
                    <label>السداد <select id="srPay" onchange="renderSalesRegister()"><option value="">الكل</option><option value="نقدي (كاش)">نقدي (كاش)</option><option value="آجل على الحساب">آجل على الحساب</option></select></label>
                    <button type="button" class="btn" onclick="renderSalesRegister()">🔍 تصفية</button>
                    <input type="text" id="srSearch" placeholder="بحث سريع: رقم فاتورة، عميل، صنف..." oninput="renderSalesRegister()" style="flex:1;min-width:160px" />
                </div>
                <div class="act-row">
                    <button type="button" class="submit-btn" onclick="printOut('salesRegWrap','كشف اليومية المجمع (A5)')">📄 كشف اليومية المجمع (A5)</button>
                    <button type="button" class="submit-btn" style="background:#0D7857" onclick="exportTableCsv('salesRegTable','sales')">📊 تصدير Excel</button>
                    <button type="button" class="submit-btn" style="background:#2A040B" onclick="printOut('salesRegWrap','سجل المبيعات')">🖨️ طباعة</button>
                </div>
            </div>
            <div class="tbl-wrap" id="salesRegWrap">
                <table id="salesRegTable">
                    <thead><tr>
                        <th>رقم الفاتورة</th><th>التاريخ</th><th>العميل</th><th>الصنف</th><th>المورد</th><th>الفرز</th>
                        <th>العدد</th><th>الوزن</th><th>السعر</th><th>الإجمالي</th><th>المدفوع</th><th>المتبقي (آجل)</th>
                        <th>طريقة الدفع</th><th>المحاسب</th><th>إجراء</th>
                    </tr></thead>
                    <tbody id="salesTableBody">${recentSales.slice(0, 50).map(x => {
                        const no = String(x.InvoiceNo || x.invoiceNo || '');
                        const isRet = (x.IsReturn === true || x.IsReturn === 1 || x.IsReturn === 'true');
                        return `<tr data-date="${esc(String(x.Date || x.date || '').slice(0, 10))}">` +
                            `<td><b${isRet ? ' style="color:#B91C1C"' : ''}>${esc(no)}</b>${isRet ? ' <span class="bdg red">مرتجع</span>' : ''}</td>` +
                            `<td>${esc(String(x.Date || x.date || '').slice(0, 10))}</td>` +
                            `<td>${esc(x.Customer || x.customer || '')}</td>` +
                            `<td>${esc(x.Item || x.item || '')}</td>` +
                            `<td>${esc(x.Supplier || x.supplier || '')}</td>` +
                            `<td>${esc(x.Grade || x.grade || '')}</td>` +
                            `<td>${fm0(x.Qty || x.qty)} ق</td>` +
                            `<td>${(toN(x.Weight || x.weight)).toFixed(1)} ك</td>` +
                            `<td>${fm(x.Price || x.price)} ج</td>` +
                            `<td>${fm(x.Value || x.value)} ج</td>` +
                            `<td>${fm(x.PaidAmount || x.paidAmount)} ج</td>` +
                            `<td style="color:#B91C1C">${fm(x.RemainingAmount || x.remainingAmount)} ج</td>` +
                            `<td>${esc(x.PaymentMethod || x.paymentMethod || '')}</td>` +
                            `<td>${esc(x.CreatedBy || x.createdBy || '')}</td>` +
                            `<td><button type="button" class="mini-btn priv-only" onclick="editInvoice('${esc(no)}')">✏️ تعديل</button> <button type="button" class="mini-btn red priv-only" onclick="deleteInvoiceAction('${esc(no)}')">🗑️ حذف</button></td>` +
                            `</tr>`;
                    }).join('')}</tbody>
                </table>
            </div>
            <div class="tiles" id="salesTotals">
                <div class="tile">العمليات<b id="srCount">0</b></div>
                <div class="tile">إجمالي الصناديق<b id="srQty">0</b></div>
                <div class="tile">إجمالي الوزن<b id="srWeight">0</b></div>
                <div class="tile">المبيعات<b id="srValue">0.00 ج</b></div>
                <div class="tile">المدفوع<b id="srPaid">0.00 ج</b></div>
                <div class="tile red">المتبقي (الآجل)<b id="srRemain">0.00 ج</b></div>
            </div>
            <p class="note" id="srNote"></p>
        </div>

        <!-- 4. ساحة توريد السيارات -->
        <div id="tab-load" class="tab-content">
            <div class="pg-head"><h3>🚛 ساحة توريد وتصفية السيارات (الأمانة)</h3></div>
            <!-- نفس شريط شاشة الكمبيوتر VehicleSupplyWindow: عدّادات + جرد الأرضية + إضافة سيارة + تصفية + تحديث -->
            <div class="act-row">
                <span class="bdg green" style="padding:6px 10px">${openVehiclesCount} سيارة مفتوحة</span>
                <span class="bdg red" style="padding:6px 10px">${closedVehiclesCount} سيارة منتهية</span>
                <button type="button" class="btn" style="background:#2A040B" onclick="switchTab('tab-stock')">📦 جرد بضاعة الأرضية</button>
                <button type="button" class="btn" style="background:#0D7857" onclick="document.getElementById('loadFormCard').scrollIntoView({behavior:'smooth'})">➕ إضافة سيارة جديدة</button>
                <button type="button" class="btn" data-lic="Vehicles_Settle" onclick="switchTab('tab-settle')">📑 تصفية سيارة أمانة</button>
                <button type="button" class="btn" onclick="location.reload()">🔄 تحديث القائمة</button>
            </div>

            <div id="vehCards" style="display:flex;flex-wrap:wrap;gap:10px;margin:10px 0">
            ${vehCards.length === 0 ? '<div class="note">مفيش سيارات مسجّلة في اللقطة. سجّل سيارة من الفورم تحت.</div>' : vehCards.map(v => `
                <div class="card" style="width:340px;border:1.5px solid #D4AF37;border-radius:10px;padding:10px;background:${v.settled || v.remainingQty <= 0.01 ? '#F6F1EE' : '#FFFFFF'}">
                    <div style="background:${v.settled || v.remainingQty <= 0.01 ? '#5A3A40' : '#5A0817'};color:#fff;border-radius:6px;padding:8px;margin-bottom:8px">
                        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                            <div>
                                <b style="font-size:14px">🚛 ${esc(v.vehicle || 'بدون رقم')}</b>
                                <div style="font-size:11.5px;color:#D4AF37">${esc(v.supplier)}</div>
                            </div>
                            <div style="text-align:left">
                                <div style="font-size:11px">${esc(v.date)}</div>
                                ${v.settled || v.remainingQty <= 0.01 ? '<span class="bdg green" style="margin-top:4px">✓ منتهية</span>' : `<span class="bdg" style="margin-top:4px">${v.ageDays == null ? '' : v.ageDays + ' يوم'}</span>`}
                            </div>
                        </div>
                    </div>
                    <div style="font-size:11.5px;line-height:1.9">
                        <div>النولون: <b>${fm(v.freight)} ج</b> ${v.freightType === 'per_kg' ? '(بالكيلو)' : '(ثابت)'}</div>
                        <div>العمولة: <b>${v.commission}${v.commissionType === 'percent' ? '%' : ' ج'}</b></div>
                        <div>الوارد: <b>${fm0(v.qtyIn)} ق / ${v.weightIn.toFixed(1)} ك</b></div>
                        <div>المتبقي: <b style="color:${v.remainingQty > 0.01 ? '#DC2626' : '#0D7857'}">${fm0(v.remainingQty)} ق / ${v.remainingWeight.toFixed(1)} ك</b></div>
                    </div>
                    <details style="margin-top:6px">
                        <summary style="cursor:pointer;color:#5A0817;font-weight:bold;font-size:12px">📦 قائمة أصناف الحمولة (اضغط للعرض)</summary>
                        <table style="margin-top:6px;width:100%;font-size:11px">
                            <thead><tr><th>الصنف</th><th>وارد</th><th>متبقي</th><th>الحالة</th></tr></thead>
                            <tbody>
                            ${v.items.map(it => `<tr>
                                <td><b>${esc(it.name)}</b></td>
                                <td>${fm0(it.qtyIn)} ق</td>
                                <td>${fm0(it.remainingQty)} ق</td>
                                <td>${it.remainingQty > 0.01 ? '<span class="bdg amber">متاح</span>' : '<span class="bdg green">خلص</span>'}</td>
                            </tr>`).join('')}
                            </tbody>
                        </table>
                    </details>
                    <div class="act-row" style="margin-top:8px;justify-content:center">
                        <button type="button" class="btn" data-lic="Vehicles_Edit" onclick="vehNotOnWeb('تعديل السيارة')">✏️ تعديل</button>
                        <button type="button" class="btn" style="background:#B91C1C" data-lic="Vehicles_Delete" data-write="vehicle.delete" onclick="vehDelete('${esc(v.key)}')">🗑️ حذف السيارة</button>
                        ${v.settled || v.remainingQty <= 0.01 ? `<button type="button" class="btn" style="background:#0D7857" data-lic="Vehicles_Settle" onclick="vehSettle('${esc(v.supplier)}','${esc(v.vehicle)}','${esc(v.date)}')">🔒 تصفية</button>` : ''}
                    </div>
                </div>`).join('')}
            </div>

            <div class="form-card" id="loadFormCard">
                <h3 style="margin-top:0;color:#5A0817;">🚚 توريد وتنزيل سيارة بالأرضية</h3>
                <div class="grid-2">
                    <div>
                        <label>المورد / التاجر</label>
                        <select id="loadSuppSelect" required>
                            ${suppliers.map(s => `<option value="${esc(getName(s))}">${esc(getName(s))}</option>`).join('')}
                        </select>
                    </div>
                    <div>
                        <label>رقم / بيان السيارة</label>
                        <input type="text" id="loadVehInput" placeholder="مثال: 5412 نقل" required />
                    </div>
                </div>

                <div class="grid-2">
                    <div>
                        <label>نولون النقل الإجمالي (ج)</label>
                        <input type="number" id="loadFreightInput" value="0" />
                    </div>
                    <div>
                        <label>نسبة العمولة (%)</label>
                        <input type="number" id="loadCommInput" value="5" step="0.5" />
                    </div>
                </div>

                <div style="background:#F9FAFB;border:1px solid #D4AF37;border-radius:8px;padding:10px;margin-top:12px;">
                    <h4 style="margin:0 0 8px 0;color:#5A0817;">📦 إضافة صنف لحمولة السيارة:</h4>
                    <div class="grid-2">
                        <div>
                            <label>الصنف</label>
                            <select id="loadItemSelect">
                                ${items.map(i => `<option value="${esc(getName(i))}">${esc(getName(i))}</option>`).join('')}
                            </select>
                        </div>
                        <div>
                            <label>العدد الوارد (صناديق)</label>
                            <input type="number" id="loadItemQty" value="50" step="1" />
                        </div>
                    </div>
                    <div>
                        <label>الوزن الوارد (كجم)</label>
                        <input type="number" id="loadItemWt" value="1250" step="0.5" />
                    </div>
                    <button type="button" class="btn" style="background:#0D7857;margin-top:10px;" onclick="addItemToLoadCart()">➕ إضافة الصنف للسيارة</button>
                </div>

                <h4 style="margin:12px 0 4px 0;">الأصناف المحملة:</h4>
                <table id="loadItemsTable">
                    <thead><tr><th>الصنف</th><th>العدد</th><th>الوزن</th><th>حذف</th></tr></thead>
                    <tbody id="loadItemsTbody">
                        <tr><td colspan="4" style="text-align:center;color:#666;">لم يتم إضافة أصناف للسيارة بعد</td></tr>
                    </tbody>
                </table>

                <button type="button" class="submit-btn" style="margin-top:16px;" onclick="submitFullVehicleLoad()">🚚 تثبيت وحفظ السيارة بالأرضية</button>
            </div>
        </div>

        <!-- 5. تصفية سيارات الأمانة -->
        <div id="tab-settle" class="tab-content" data-priv="1">
            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">🚛 تصفية وإقفال سيارة أمانة</h3>
                <label>اختر السيارة للتصفية</label>
                <select id="settleLoadSelect" onchange="updateSettlePreview()">
                    <option value="">-- اختر السيارة --</option>
                    ${loads.map(l => `<option value="${esc(getSupplier(l))} | ${esc(getVehicle(l))} | ${esc(getDate(l))}" data-supplier="${esc(getSupplier(l))}" data-vehicle="${esc(getVehicle(l))}" data-freight="${toN(l.Freight || l.freight)}" data-freighttype="${esc(l.FreightType || l.freightType || 'fixed')}" data-comm="${toN(l.Commission != null ? l.Commission : (l.commission != null ? l.commission : 5))}" data-commtype="${esc(l.CommissionType || l.commissionType || 'percent')}">${esc(getSupplier(l))} | ${esc(getVehicle(l))} (${esc(getItem(l))})</option>`).join('')}
                </select>
                <label>خصم الهالك / التالف (جنيه)</label>
                <input type="number" id="settleDamage" value="0" step="1" min="0" oninput="updateSettlePreview()" />
                <label>ملاحظات</label>
                <input type="text" id="settleNotes" placeholder="اختياري" />
                <div id="settlePreviewBox" class="card" style="margin-top:12px;display:none;"></div>
                <div class="act-row">
                    <button type="button" class="submit-btn" onclick="submitSettle()">✅ تأكيد التصفية</button>
                    <button type="button" class="submit-btn" style="background:#2A040B" onclick="printSettle()">🖨️ طباعة كشف المورد</button>
                </div>
                <p class="note">الحساب من مبيعات هذه السيارة المزامنة من الكمبيوتر. بعد التأكيد تُرسل التصفية للكمبيوتر وتُنفّذ عند المزامنة القادمة.</p>
            </div>
        </div>

        <!-- 6. جرد بضاعة الأرضية -->
        <div id="tab-stock" class="tab-content">
            <h3>🚚 بضاعة الأرضية والسيارات المفتوحة (${esc(floorStock.length)})</h3>
            <div class="tbl-wrap"><table>
                <thead><tr><th>الصنف</th><th>السيارة</th><th>المورد</th><th>باقي عدد</th><th>باقي وزن</th><th>عمر السيارة</th></tr></thead>
                <tbody>
                ${stockRows.map(r => `<tr>
                        <td><b>${esc(r.f.Item || r.f.item)}</b></td>
                        <td>${esc(r.ve)}</td>
                        <td>${esc(r.su)}</td>
                        <td>${Number(r.f.QtyRemaining || r.f.qtyRemaining || 0).toLocaleString()} ق</td>
                        <td>${Number(r.f.WeightRemaining || r.f.weightRemaining || 0).toLocaleString()} ك</td>
                        <td>${r.days == null ? '-' : `<span class="bdg ${r.days >= 7 ? 'red' : r.days >= 3 ? 'amber' : ''}">${r.days} يوم</span>`}</td>
                    </tr>`).join('')}
                </tbody>
            </table></div>
        </div>

        <!-- 7. سندات التحصيل = CollectionsWindow.xaml على الديسكتوب:
             نفس التقسيم (نموذج السند على اليمين + دفتر السندات على الشمال)، ونفس الحقول
             (العميل، المديونية الحالية، سداد فاتورة آجلة محددة، التاريخ، المبلغ، طريقة الدفع،
             الملاحظات)، ونفس أعمدة الدفتر السبعة، ونفس أزرار الحفظ والطباعة. -->
        <div id="tab-col" class="tab-content">
            <div class="split-2">
                <div class="form-card">
                    <h3 style="margin-top:0;color:#5A0817;">📝 تسجيل وسندات تحصيل النقدية</h3>
                    <form onsubmit="handleColSubmit(event)">
                        <label>العميل / التاجر</label>
                        <select name="Customer" id="colCust" required onchange="colPreview()">
                            ${customers.map(c => `<option value="${esc(getName(c))}">${esc(getName(c))} (مديونية: ${fm(getBalance(c))} ج)</option>`).join('')}
                        </select>

                        <div class="debt-card">
                            <span>المديونية الحالية المستحقة:</span>
                            <b id="colCurrentDebt">${fm(customers.length ? getBalance(customers[0]) : 0)} ج</b>
                        </div>

                        <label class="chk"><input type="checkbox" id="colSettleInv" style="width:auto;margin:0" onchange="toggleColSettle()" /> سداد لفاتورة آجلة محددة</label>
                        <select id="colInvSelect" style="display:none">
                            ${pendingInv.map(p => `<option value="${esc(p.invoiceNo)}">${esc(p.invoiceNo)} — ${esc(p.customer)} — متبقي ${fm(p.remaining)} ج</option>`).join('')}
                        </select>

                        <label>تاريخ السند</label>
                        <input type="date" name="Date" id="colDate" value="${esc(logicalDay)}" />

                        <label>المبلغ المحصل</label>
                        <input type="number" name="Amount" id="colAmount" step="0.01" required oninput="colPreview()" />

                        <label>طريقة الدفع</label>
                        <select name="PaymentMethod">
                            <option value="نقدي (كاش)">نقدي (كاش)</option>
                            <option value="إنستاباي (InstaPay)">إنستاباي (InstaPay)</option>
                            <option value="فودافون كاش / محفظة">فودافون كاش / محفظة</option>
                            <option value="شيك بنكي">شيك بنكي</option>
                        </select>

                        <label>ملاحظات</label>
                        <input type="text" name="Notes" value="سداد دفعة من الحساب القديم" />

                        <div id="colPreview" class="note" style="margin:8px 0 0;line-height:1.8;"></div>
                        <div class="act-row">
                            <button type="submit" class="submit-btn">💾 حفظ السند فقط</button>
                            <button type="button" class="submit-btn" style="background:#2A040B" onclick="printOut('colTableWrap','سند قبض')">🖨️ طباعة السند A5</button>
                        </div>
                    </form>
                </div>

                <div>
                    <div class="card">
                        <div class="filters-row">
                            <label>من تاريخ <input type="date" id="colFrom" onchange="filterCollectionRows()"></label>
                            <label>إلى <input type="date" id="colTo" onchange="filterCollectionRows()"></label>
                            <button type="button" class="btn" onclick="filterCollectionRows()">🔍 فلترة</button>
                            <button type="button" class="btn" style="background:#0D7857" onclick="exportTableCsv('colTable','collections')">📊 تصدير Excel</button>
                        </div>
                    </div>
                    <h3 style="margin:6px 0">📋 سجل سندات ومقبوضات التحصيل</h3>
                    <div class="tbl-wrap" id="colTableWrap">
                        <table id="colTable">
                            <thead><tr><th>رقم السند</th><th>التاريخ</th><th>العميل</th><th>المبلغ المحصل</th><th>طريقة الدفع</th><th>البيان</th><th>المحاسب المستلم</th><th>إجراء</th></tr></thead>
                            <tbody id="colTableBody">
                                ${collections.map(c => `
                                    <tr data-date="${esc((c.Date || c.date || '').slice(0, 10))}">
                                        <td><b>${esc(c.ReceiptNo || c.receiptNo)}</b></td>
                                        <td>${esc(c.Date || c.date)}</td>
                                        <td>${esc(c.Customer || c.customer)}</td>
                                        <td>${fm(c.Amount || c.amount)} ج</td>
                                        <td>${esc(c.PaymentMethod || c.paymentMethod)}</td>
                                        <td>${esc(c.Notes || c.notes || '')}</td>
                                        <td>${esc(c.CreatedBy || c.createdBy || '')}</td>
                                        <td><button type="button" class="mini-btn red priv-only" onclick="deleteColAction(${Number(c.Id || c.id || 0)}, '${esc(c.ReceiptNo || c.receiptNo)}')">🗑️ حذف</button></td>
                                    </tr>
                                `).join('')}
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
        </div>

        <!-- 8. الفواتير الآجلة والذمم -->
        <div id="tab-pending" class="tab-content">
            <h3>📄 كشف الفواتير الآجلة غير المسددة بالكامل</h3>
            ${pendingTable(pendingInv)}
        </div>

        <!-- 9. الخزينة والمصروفات والرواتب -->
        <div id="tab-exp" class="tab-content">
<div class="act-row"><button type="button" class="btn" style="background:#2A040B" onclick="switchTab('tab-pur')">📥 فواتير المشتريات</button></div>
            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">💸 صرف وتسجيل مصروف</h3>
                <form onsubmit="handleExpSubmit(event)">
                    <label>بند المصروف</label>
                    <select name="Category">
                        <option value="إكراميات وعتالة الأرضية">إكراميات وعتالة الأرضية</option>
                        <option value="بوفيه وضيافة">بوفيه وضيافة</option>
                        <option value="نولون ونقل">نولون ونقل</option>
                        <option value="صيانة ومستلزمات">صيانة ومستلزمات</option>
                        <option value="رواتب موظفين وعمال">رواتب موظفين وعمال</option>
                        <option value="مصاريف نثرية عامة">مصاريف نثرية عامة</option>
                    </select>
                    <label>البيان / تفاصيل الصرف</label>
                    <input type="text" name="Description" required />
                    <label>المبلغ المنصرف (جنيه)</label>
                    <input type="number" name="Amount" step="1" required />
                    <button type="submit" class="submit-btn">💸 خصم وصرف المصروف</button>
                </form>
            </div>

            <h3>المصروفات المسجلة</h3>
            <!-- نفس أعمدة ExpensesWindow: التاريخ / البند / البيان / المبلغ / طريقة الصرف / مركز التكلفة / المحاسب -->
            <div class="tbl-wrap"><table style="min-width:820px">
                <thead>
                    <tr><th>التاريخ</th><th>البند</th><th>البيان</th><th>المبلغ</th><th>طريقة الصرف</th><th>مركز التكلفة</th><th>المحاسب</th><th>إجراء</th></tr>
                </thead>
                <tbody id="expTableBody">
                    ${expenses.map(e => `
                        <tr data-date="${esc((e.Date || e.date || '').slice(0, 10))}">
                            <td>${esc(String(e.Date || e.date || '').slice(0, 10))}</td>
                            <td>${esc(e.Category || e.category)}</td>
                            <td>${esc(e.Description || e.description)}</td>
                            <td>${fm(e.Amount || e.amount)} ج</td>
                            <td>${esc(e.PaymentMethod || e.paymentMethod || '')}</td>
                            <td>${esc(e.CostCenterName || e.costCenterName || '')}</td>
                            <td>${esc(e.CreatedBy || e.createdBy || '')}</td>
                            <td><button type="button" class="priv-only" data-write="expense.delete" style="background:#DC2626;color:white;border:none;border-radius:4px;padding:3px 8px;cursor:pointer;" onclick="deleteExpAction(${e.Id || e.id || 0})">🗑️ حذف</button></td>
                        </tr>
                    `).join('')}
                </tbody>
            </table></div>
        </div>

        <!-- 10. فواتير المشتريات -->
        <div id="tab-pur" class="tab-content">
            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">📥 تسجيل فاتورة شراء بضاعة وأصول</h3>
                <form onsubmit="handlePurSubmit(event)">
                    <label>بند الشراء</label>
                    <select name="Category">
                        <option value="شراء بضاعة تجارية (تضاف للأرضية)">شراء بضاعة تجارية (تضاف للأرضية)</option>
                        <option value="شراء أثاث وديكور">شراء أثاث وديكور</option>
                        <option value="شراء أجهزة وموازين">شراء أجهزة وموازين</option>
                    </select>
                    <label>المورد / الجهة</label>
                    <select name="Supplier" required>
                        ${suppliers.map(s => `<option value="${esc(getName(s))}">${esc(getName(s))}</option>`).join('')}
                    </select>
                    <label>الصنف / البيان</label>
                    <input type="text" name="Item" required />
                    <div class="grid-2">
                        <div>
                            <label>الكمية</label>
                            <input type="number" name="Qty" value="1" oninput="calcPurTotal(this.form)" />
                        </div>
                        <div>
                            <label>الوزن (كجم)</label>
                            <input type="number" name="Weight" value="0" oninput="calcPurTotal(this.form)" />
                        </div>
                    </div>
                    <div class="grid-2">
                        <div>
                            <label>سعر الوحدة (ج)</label>
                            <input type="number" name="Price" step="0.5" required oninput="calcPurTotal(this.form)" />
                        </div>
                        <div>
                            <label>إجمالي القيمة (ج) — يُحسب على الكمبيوتر</label>
                            <input type="number" name="Value" step="1" readonly />
                        </div>
                    </div>
                    <div class="grid-2">
                        <div>
                            <label>المدفوع نقداً</label>
                            <input type="number" name="PaidAmount" value="0" />
                        </div>
                    </div>
                    <button type="submit" class="submit-btn">📥 حفظ فاتورة الشراء</button>
                </form>
            </div>

            <!-- نفس أعمدة تبويب المشتريات على الكمبيوتر (ExpensesWindow): 11 عمود بالترتيب -->
            <h3>سجل وفواتير المشتريات (بضاعة / مكاتب / أصول)</h3>
            <div class="tbl-wrap"><table style="min-width:1080px">
                <thead><tr>
                    <th>رقم الفاتورة</th><th>التاريخ</th><th>المورد / الجهة</th><th>البند / الصنف والبيان</th><th>العدد</th>
                    <th>الوزن</th><th>السعر</th><th>القيمة الإجمالية</th><th>المدفوع نقداً</th><th>المتبقي آجل</th><th>المحاسب</th>
                </tr></thead>
                <tbody>
                ${purchases.length ? purchases.map(x => `<tr>
                    <td><b>${esc(x.InvoiceNo || x.invoiceNo || '')}</b></td>
                    <td>${esc(String(x.Date || x.date || '').slice(0, 10))}</td>
                    <td>${esc(x.Supplier || x.supplier || '')}</td>
                    <td>${esc(x.Item || x.item || '')}${(x.Category || x.category) ? ' — ' + esc(x.Category || x.category) : ''}</td>
                    <td>${fm0(x.Qty || x.qty)} ق</td>
                    <td>${toN(x.Weight || x.weight).toFixed(1)} ك</td>
                    <td>${fm(x.Price || x.price)} ج</td>
                    <td>${fm(x.Value || x.value)} ج</td>
                    <td>${fm(x.PaidAmount || x.paidAmount)} ج</td>
                    <td style="color:#DC2626">${fm(x.RemainingAmount || x.remainingAmount)} ج</td>
                    <td>${esc(x.CreatedBy || x.createdBy || '')}</td>
                </tr>`).join('') : '<tr><td colspan="11" class="empty-cell">مفيش فواتير مشتريات في اللقطة.</td></tr>'}
                </tbody>
            </table></div>

            <!-- تبويب الرواتب على الكمبيوتر: كشف الرواتب بيتقرأ من أمر employee.list -->
            <h3>كشف رواتب الموظفين</h3>
            <div class="act-row"><button type="button" class="btn" style="background:#5A0817" onclick="loadPayroll()">🔄 تحديث من الكمبيوتر</button></div>
            <div id="payState" class="note" style="margin:6px 0">اضغط «تحديث من الكمبيوتر» لعرض الرواتب.</div>
            <div id="payBody"></div>
        </div>

        <!-- 11. حركة الصناديق والبرانيك -->
        <div id="tab-crate" class="tab-content">
            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">📦 حركة وتأمين الصناديق والبرانيك</h3>
                <form onsubmit="handleCrateSubmit(event)">
                    <label>العميل</label>
                    <select name="Customer" required>
                        ${customers.map(c => `<option value="${esc(getName(c))}">${esc(getName(c))}</option>`).join('')}
                    </select>
                    <label>نوع الحركة</label>
                    <select name="Kind">
                        <option value="تسليم">تسليم للعميل (+)</option>
                        <option value="استرجاع">استرجاع من العميل (-)</option>
                    </select>
                    <div class="grid-2">
                        <div>
                            <label>عدد الصناديق</label>
                            <input type="number" name="Qty" value="0" step="1" required />
                        </div>
                        <div>
                            <label>سعر التأمين (ج)</label>
                            <input type="number" name="Price" value="70" />
                        </div>
                    </div>
                    <label>
                        <input type="checkbox" name="IsCashCollected" style="width:auto;margin-left:6px;" checked />
                        تسوية رهن التأمين نقداً بالدرج
                    </label>
                    <button type="submit" class="submit-btn">📦 تثبيت حركة الصناديق</button>
                </form>
            </div>
        </div>

        <!-- 12. البنوك والشيكات -->
        <div id="tab-bank" class="tab-content" data-priv="1">
            <div class="pg-head"><h3>🏦 البنوك والشيكات ومراكز التكلفة</h3></div>
            <!-- نفس تبويبات BankingAndChecksWindow: دورة الشيكات / الحسابات البنكية / مراكز التكلفة -->
            <div class="act-row" style="gap:6px">
                <button type="button" class="btn bnk-btn active" data-bnk="checks" onclick="switchBankTab('checks')">📜 دورة الشيكات وأوراق القبض</button>
                <button type="button" class="btn bnk-btn" data-bnk="accounts" onclick="switchBankTab('accounts')">🏦 الحسابات البنكية والمحافظ</button>
                <button type="button" class="btn bnk-btn" data-bnk="centers" onclick="switchBankTab('centers')">🏢 مراكز التكلفة والمشاريع</button>
                <button type="button" class="btn" style="background:#5A0817" onclick="loadBankAll()">🔄 تحديث من الكمبيوتر</button>
            </div>
            <div id="bnkState" class="note" style="margin:6px 0">اضغط «تحديث من الكمبيوتر» لعرض الشيكات والحسابات ومراكز التكلفة.</div>

            <div id="bnk-checks" class="bnk-pane">
                <div class="tbl-wrap" id="bnkChecksBody"><div class="empty">لسه مفيش قراءة.</div></div>
                <div class="act-row" style="margin-top:8px">
                    <button type="button" class="btn" data-write="checks.manage" data-lic="Checks_Manage" onclick="bnkNotOnWeb('إدارة الشيكات (تحصيل / ارتداد / تظهير / إيداع)')">🧾 إدارة الشيكات</button>
                </div>
            </div>

            <div id="bnk-accounts" class="bnk-pane" style="display:none">
                <div class="tbl-wrap" id="bnkAccountsBody"><div class="empty">لسه مفيش قراءة.</div></div>
                <div class="form-card" style="margin-top:10px">
                    <h4 style="margin:0 0 8px;color:#5A0817;">➕ حساب بنكي جديد</h4>
                    <form onsubmit="bnkAddAccount(event)">
                        <div class="grid-2">
                            <div><label>اسم الحساب</label><input type="text" name="accountName" required /></div>
                            <div><label>البنك / الجهة</label><input type="text" name="bankName" required /></div>
                        </div>
                        <div class="grid-2">
                            <div><label>رقم الحساب</label><input type="text" name="accountNumber" required /></div>
                            <div><label>IBAN (اختياري)</label><input type="text" name="iban" /></div>
                        </div>
                        <div class="act-row">
                            <button type="submit" class="submit-btn" data-write="bank.add" data-lic="Banking_AccountsManage" style="width:auto">💾 حفظ الحساب البنكي</button>
                            <button type="button" class="btn" data-write="bank.transfer" data-lic="BankingAndChecks__BtnDepositCashToBankClick" onclick="bnkNotOnWeb('إيداع / سحب بين الدرج والبنك')">💵 إيداع / سحب بين الدرج والبنك</button>
                        </div>
                    </form>
                </div>
            </div>

            <div id="bnk-centers" class="bnk-pane" style="display:none">
                <div class="tbl-wrap" id="bnkCentersBody"><div class="empty">لسه مفيش قراءة.</div></div>
                <div class="form-card" style="margin-top:10px">
                    <h4 style="margin:0 0 8px;color:#5A0817;">➕ مركز تكلفة جديد</h4>
                    <form onsubmit="bnkAddCenter(event)">
                        <div class="grid-2">
                            <div><label>كود المركز</label><input type="text" name="code" /></div>
                            <div><label>اسم مركز التكلفة</label><input type="text" name="name" required /></div>
                        </div>
                        <div><label>الوصف والبيان</label><input type="text" name="description" /></div>
                        <button type="submit" class="submit-btn" data-write="costCenter.add" data-lic="BankingAndChecks__BtnSaveCostCenterClick" style="width:auto;margin-top:8px">💾 حفظ مركز التكلفة</button>
                    </form>
                </div>
            </div>
        </div>

        <!-- 13. ميزان بسكول السيارات -->
        <div id="tab-wb" class="tab-content">
            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">⚖️ تسجيل كارتة ميزان بسكول</h3>
                <form onsubmit="handleWbSubmit(event)">
                    <label>رقم السيارة</label>
                    <input type="text" name="Vehicle" required />
                    <label>اسم السائق</label>
                    <input type="text" name="DriverName" value="سائق حر" />
                    <label>المورد</label>
                    <select name="Supplier" required>
                        ${suppliers.map(s => `<option value="${esc(getName(s))}">${esc(getName(s))}</option>`).join('')}
                    </select>
                    <label>الصنف</label>
                    <select name="Item" required>
                        ${items.map(i => `<option value="${esc(getName(i))}">${esc(getName(i))}</option>`).join('')}
                    </select>
                    <div class="grid-2">
                        <div>
                            <label>الوزن القائم (كجم)</label>
                            <input type="number" name="GrossWeight" step="10" required />
                        </div>
                        <div>
                            <label>وزن الفارغ (كجم)</label>
                            <input type="number" name="TareWeight" step="10" required />
                        </div>
                    </div>
                    <button type="submit" class="submit-btn">⚖️ إصدار وحفظ كارتة البسكول</button>
                </form>
            </div>
        </div>

        <!-- 14. دليل الحسابات -->
        <div id="tab-master" class="tab-content">
            <div class="pg-head"><h3>🗂️ البيانات الأساسية</h3></div>

            <!-- نفس تبويبات شاشة الكمبيوتر MasterDataWindow: كروت العملاء / كروت الموردين / دليل الأصناف / درجات الفرز والصناديق -->
            <div class="act-row" style="gap:6px">
                <button type="button" class="btn msub-btn active" data-msub="cust" onclick="switchMasterTab('cust')">👥 كروت العملاء</button>
                <button type="button" class="btn msub-btn" data-msub="supp" onclick="switchMasterTab('supp')">🚛 كروت الموردين</button>
                <button type="button" class="btn msub-btn" data-msub="items" onclick="switchMasterTab('items')">📦 دليل الأصناف والباركود</button>
                <button type="button" class="btn msub-btn" data-msub="gc" onclick="switchMasterTab('gc')">🏷️ درجات الفرز والصناديق</button>
            </div>
            <div id="mstMsg" class="note" style="display:none;margin:6px 0"></div>

            <!-- ================= كروت العملاء ================= -->
            <div id="msub-cust" class="msub">
                <div class="form-card">
                    <h3 style="margin-top:0;color:#5A0817;" id="mstCustTitle">➕ تسجيل عميل جديد</h3>
                    <form onsubmit="mstSaveCustomer(event)">
                        <input type="hidden" name="id" value="0" />
                        <div class="grid-2">
                            <div><label>اسم العميل</label><input type="text" name="name" required /></div>
                            <div><label>الهاتف</label><input type="text" name="phone" /></div>
                        </div>
                        <div class="grid-2">
                            <div><label>الرقم القومي</label><input type="text" name="nationalId" /></div>
                            <div><label>العنوان</label><input type="text" name="address" /></div>
                        </div>
                        <div class="grid-2">
                            <div><label>سقف الائتمان (ج)</label><input type="number" step="0.01" name="creditLimit" value="0" /></div>
                            <div><label>أيام الائتمان</label><input type="number" step="1" name="creditDays" value="0" /></div>
                        </div>
                        <div class="grid-2">
                            <div><label>الرصيد الافتتاحي</label><input type="number" step="0.01" name="openingBalance" value="0" /></div>
                            <div><label>نوع الرصيد الافتتاحي</label>
                                <select name="openingBalanceType">
                                    <option value="عليه (مدين)" selected>عليه (مدين)</option>
                                    <option value="له (دائن)">له (دائن)</option>
                                </select>
                            </div>
                        </div>
                        <div class="grid-2">
                            <div><label>برانيك افتتاحية (عدد)</label><input type="number" step="1" name="openingCrates" value="0" oninput="mstCrateTotal(this.form)" /></div>
                            <div><label>سعر رهن الصندوق (ج)</label><input type="number" step="0.01" name="openingCratesPrice" value="0" oninput="mstCrateTotal(this.form)" /></div>
                        </div>
                        <div class="note" id="mstCrateTotalLine">إجمالي رهن البرانيك: 0 ج</div>
                        <div class="grid-2">
                            <div><label>مستوى السعر (رقم، اختياري)</label><input type="number" step="1" name="priceLevelId" value="0" /></div>
                            <div><label>مسجّل في الضريبة</label>
                                <label style="display:flex;gap:8px;align-items:center;font-weight:normal;margin-top:6px">
                                    <input type="checkbox" name="taxRegistered" style="width:auto;margin:0" onchange="this.form.taxRegistrationNo.disabled = !this.checked" />
                                    <span>مسجّل في الضريبة</span>
                                </label>
                            </div>
                        </div>
                        <div class="grid-2">
                            <div><label>رقم التسجيل الضريبي</label><input type="text" name="taxRegistrationNo" disabled /></div>
                            <div><label>ربط الكارت</label>
                                <label style="display:flex;gap:8px;align-items:center;font-weight:normal;margin-top:6px;color:#0D7857">
                                    <input type="checkbox" name="alsoSupplier" style="width:auto;margin:0" />
                                    <span>هذا العميل مورد أيضاً لدى الوكالة (إنشاء كارت مورد)</span>
                                </label>
                            </div>
                        </div>
                        <div class="act-row">
                            <button type="submit" class="submit-btn" data-lic="MasterData__BtnSaveCustomerClick" data-write="master.customer.save" style="width:auto">💾 حفظ العميل</button>
                            <button type="button" class="btn" id="mstCustCancel" style="display:none;background:#B91C1C" onclick="mstReset('cust')">إلغاء التعديل</button>
                        </div>
                    </form>
                </div>

                <div class="act-row">
                    <input type="text" id="mstCustSearch" placeholder="بحث بالاسم أو الكود أو الهاتف..." oninput="mstFilter('cust')" style="max-width:280px" />
                    <button type="button" class="btn" style="background:#5A0817" onclick="mstOpenStatement('c')">📑 كشف حساب موحد (عميل/مورد)</button>
                    <button type="button" class="btn" data-lic="Import_Excel" onclick="mstTemplate('customers')">📋 تحميل قالب استيراد</button>
                    <button type="button" class="btn" data-lic="Import_Excel" data-write="master.import" onclick="mstImport('customer')">📥 استيراد Excel</button>
                    <button type="button" class="btn" data-lic="Export_Excel" onclick="mstExport('customer')">📤 تصدير Excel</button>
                </div>
                <div class="act-row">
                    <label style="display:flex;gap:6px;align-items:center;font-weight:normal"><input type="checkbox" id="mstCustAll" style="width:auto;margin:0" onchange="mstSelectAll('cust', this.checked)" /> تحديد الكل</label>
                    <button type="button" class="btn" data-lic="Master_Customers_Edit" data-write="master.toggleActive" onclick="mstToggle('cust')">🔄 تفعيل/تعطيل المحددين</button>
                    <button type="button" class="btn" data-lic="Master_Customers_Edit" onclick="mstEditSelected('cust')">✏️ تعديل العميل المحدد</button>
                    <button type="button" class="btn" style="background:#B91C1C" data-lic="MasterData_Delete" data-write="master.delete" onclick="mstDelete('cust')">🗑️ حذف المحددين</button>
                </div>
                <div class="tbl-wrap"><table>
                    <thead><tr>
                        <th style="width:34px">✓</th><th>الكود</th><th>الاسم</th><th>الهاتف</th>
                        <th>سقف الائتمان</th><th>إجمالي المشتريات</th><th>المسدد</th><th>الرصيد المتبقي</th>
                        <th>الحالة</th><th>إجراء</th>
                    </tr></thead>
                    <tbody id="mstCustBody">
                    ${M_CUST.map(c => `<tr data-id="${c.id}" data-name="${esc(c.name)}" data-search="${esc((c.name + ' ' + c.code + ' ' + c.phone).toLowerCase())}">
                        <td><input type="checkbox" class="mst-chk-cust" value="${c.id}" style="width:auto;margin:0" /></td>
                        <td>${esc(c.code)}</td>
                        <td><b>${esc(c.name)}</b></td>
                        <td dir="ltr">${esc(c.phone)}</td>
                        <td>${fm(c.creditLimit)} ج</td>
                        <td>${fm(c.totalPurchases)} ج</td>
                        <td>${fm(c.totalPaid)} ج</td>
                        <td style="font-weight:bold;color:${c.balance > 0 ? '#DC2626' : (c.balance < 0 ? '#0D7857' : '#1E1E1E')}">${fm(c.balance)} ج</td>
                        <td>${c.isActive ? '🟢 نشط' : '⚪ موقوف'}</td>
                        <td style="white-space:nowrap">
                            <button type="button" class="mini-btn" onclick="mstFill('cust', ${c.id})">✏️</button>
                            <button type="button" class="mini-btn" onclick="openStatement('c', this.closest('tr').getAttribute('data-name'))">📄 كشف</button>
                        </td>
                    </tr>`).join('')}
                    </tbody>
                </table></div>
            </div>

            <!-- ================= كروت الموردين ================= -->
            <div id="msub-supp" class="msub" style="display:none">
                <div class="form-card">
                    <h3 style="margin-top:0;color:#5A0817;" id="mstSuppTitle">➕ تسجيل مورد جديد</h3>
                    <form onsubmit="mstSaveSupplier(event)">
                        <input type="hidden" name="id" value="0" />
                        <div class="grid-2">
                            <div><label>اسم المورد</label><input type="text" name="name" required /></div>
                            <div><label>الهاتف</label><input type="text" name="phone" /></div>
                        </div>
                        <div class="grid-2">
                            <div><label>العنوان</label><input type="text" name="address" /></div>
                            <div><label>نسبة العمولة %</label><input type="number" step="0.5" name="commission" value="0" /></div>
                        </div>
                        <div class="grid-2">
                            <div><label>رقم التسجيل الضريبي</label><input type="text" name="taxRegistrationNo" disabled /></div>
                            <div><label>مسجّل في الضريبة</label>
                                <label style="display:flex;gap:8px;align-items:center;font-weight:normal;margin-top:6px">
                                    <input type="checkbox" name="taxRegistered" style="width:auto;margin:0" onchange="this.form.taxRegistrationNo.disabled = !this.checked" />
                                    <span>مسجّل في الضريبة</span>
                                </label>
                            </div>
                        </div>
                        <label style="display:flex;gap:8px;align-items:center;font-weight:normal;color:#0D7857">
                            <input type="checkbox" name="alsoCustomer" style="width:auto;margin:0" />
                            <span>هذا المورد عميل أيضاً لدى الشركة (إنشاء كارت عميل)</span>
                        </label>
                        <label id="mstSuppConfirmBox" style="display:flex;gap:8px;align-items:center;font-weight:normal;margin-top:8px">
                            <input type="checkbox" name="commissionConfirmed" style="width:auto;margin:0" />
                            <span>أؤكد نسبة العمولة الافتراضية للمورد (نفس تأكيد شاشة الموردين على الكمبيوتر)</span>
                        </label>
                        <div class="act-row">
                            <button type="submit" class="submit-btn" data-lic="MasterData__BtnSaveSupplierClick" data-write="master.supplier.save" style="width:auto">💾 حفظ المورد</button>
                            <button type="button" class="btn" id="mstSuppCancel" style="display:none;background:#B91C1C" onclick="mstReset('supp')">إلغاء التعديل</button>
                        </div>
                    </form>
                </div>

                <div class="act-row">
                    <input type="text" id="mstSuppSearch" placeholder="بحث باسم المورد أو الكود..." oninput="mstFilter('supp')" style="max-width:280px" />
                    <button type="button" class="btn" style="background:#5A0817" onclick="mstOpenStatement('s')">📑 كشف حساب موحد (عميل/مورد)</button>
                    <button type="button" class="btn" data-lic="Import_Excel" onclick="mstTemplate('suppliers')">📋 تحميل قالب استيراد</button>
                    <button type="button" class="btn" data-lic="Import_Excel" data-write="master.import" onclick="mstImport('supplier')">📥 استيراد Excel</button>
                    <button type="button" class="btn" data-lic="Export_Excel" onclick="mstExport('supplier')">📤 تصدير Excel</button>
                </div>
                <div class="act-row">
                    <label style="display:flex;gap:6px;align-items:center;font-weight:normal"><input type="checkbox" id="mstSuppAll" style="width:auto;margin:0" onchange="mstSelectAll('supp', this.checked)" /> تحديد الكل</label>
                    <button type="button" class="btn" data-lic="Suppliers_Update" data-write="master.toggleActive" onclick="mstToggle('supp')">🔄 تفعيل/تعطيل المحددين</button>
                    <button type="button" class="btn" data-lic="Suppliers_Update" onclick="mstEditSelected('supp')">✏️ تعديل المورد المحدد</button>
                    <button type="button" class="btn" style="background:#B91C1C" data-lic="MasterData_Delete" data-write="master.delete" onclick="mstDelete('supp')">🗑️ حذف المحددين</button>
                </div>
                <div class="tbl-wrap"><table>
                    <thead><tr>
                        <th style="width:34px">✓</th><th>الكود</th><th>اسم المورد</th><th>الهاتف</th><th>العنوان</th>
                        <th>العمولة</th><th>الحالة</th><th>إجراء</th>
                    </tr></thead>
                    <tbody id="mstSuppBody">
                    ${M_SUPP.map(x => `<tr data-id="${x.id}" data-name="${esc(x.name)}" data-search="${esc((x.name + ' ' + x.code + ' ' + x.phone).toLowerCase())}">
                        <td><input type="checkbox" class="mst-chk-supp" value="${x.id}" style="width:auto;margin:0" /></td>
                        <td>${esc(x.code)}</td>
                        <td><b>${esc(x.name)}</b></td>
                        <td dir="ltr">${esc(x.phone)}</td>
                        <td>${esc(x.address)}</td>
                        <td>${x.commission}%</td>
                        <td>${x.isActive ? '🟢 نشط' : '⚪ موقوف'}</td>
                        <td style="white-space:nowrap">
                            <button type="button" class="mini-btn" onclick="mstFill('supp', ${x.id})">✏️</button>
                            <button type="button" class="mini-btn" onclick="openStatement('s', this.closest('tr').getAttribute('data-name'))">📄 كشف</button>
                        </td>
                    </tr>`).join('')}
                    </tbody>
                </table></div>
            </div>

            <!-- ================= دليل الأصناف ================= -->
            <div id="msub-items" class="msub" style="display:none">
                <div class="form-card">
                    <h3 style="margin-top:0;color:#5A0817;" id="mstItemTitle">➕ صنف جديد</h3>
                    <form onsubmit="mstSaveItem(event)">
                        <input type="hidden" name="id" value="0" />
                        <div class="grid-2">
                            <div><label>اسم الصنف</label><input type="text" name="name" required /></div>
                            <div><label>المورد</label><select name="supplier" required>
                                ${M_SUPP.map(x => `<option value="${esc(x.name)}">${esc(x.name)}</option>`).join('')}
                            </select></div>
                        </div>
                        <div class="grid-2">
                            <div><label>الوحدة</label><input type="text" name="unit" value="كجم" /></div>
                            <div><label>الباركود</label><input type="text" name="barcode" /></div>
                        </div>
                        <div class="grid-2">
                            <div><label>السعر الافتراضي (ج)</label><input type="number" step="0.01" name="defaultPrice" value="0" /></div>
                            <div><label>سعر التكلفة (ج)</label><input type="number" step="0.01" name="defaultCostPrice" value="0" /></div>
                        </div>
                        <div class="act-row">
                            <button type="submit" class="submit-btn" data-lic="Items_Add" data-write="master.item.save" style="width:auto">💾 حفظ الصنف</button>
                            <button type="button" class="btn" id="mstItemCancel" style="display:none;background:#B91C1C" onclick="mstReset('items')">إلغاء التعديل</button>
                        </div>
                    </form>
                </div>
                <div class="act-row">
                    <input type="text" id="mstItemSearch" placeholder="بحث باسم الصنف أو المورد أو الباركود..." oninput="mstFilter('items')" style="max-width:300px" />
                    <button type="button" class="btn" data-lic="Import_Excel" onclick="mstTemplate('items')">📋 تحميل قالب استيراد</button>
                    <button type="button" class="btn" data-lic="Import_Excel" data-write="master.import" onclick="mstImport('item')">📥 استيراد Excel</button>
                    <button type="button" class="btn" data-lic="Export_Excel" onclick="mstExport('item')">📤 تصدير Excel</button>
                </div>
                <div class="tbl-wrap"><table>
                    <thead><tr><th>الكود</th><th>اسم الصنف</th><th>المورد</th><th>الوحدة</th><th>السعر الافتراضي</th><th>سعر التكلفة</th><th>الباركود</th><th>إجراء</th></tr></thead>
                    <tbody id="mstItemBody">
                    ${M_ITEMS.map(x => `<tr data-id="${x.id}" data-search="${esc((x.name + ' ' + x.code + ' ' + x.supplier + ' ' + x.barcode).toLowerCase())}">
                        <td>${esc(x.code)}</td>
                        <td><b>${esc(x.name)}</b></td>
                        <td>${esc(x.supplier)}</td>
                        <td>${esc(x.unit)}</td>
                        <td>${fm(x.defaultPrice)} ج</td>
                        <td>${fm(x.defaultCostPrice)} ج</td>
                        <td dir="ltr">${esc(x.barcode)}</td>
                        <td><button type="button" class="mini-btn" onclick="mstFill('items', ${x.id})">✏️</button></td>
                    </tr>`).join('')}
                    </tbody>
                </table></div>
            </div>

            <!-- ================= درجات الفرز والصناديق ================= -->
            <div id="msub-gc" class="msub" style="display:none">
                <div class="note">درجات الفرز وأنواع الصناديق بتتقرأ من الكمبيوتر مباشرة (مش في لقطة السحابة). لو الكمبيوتر مقفول، الجدولين فاضيين لحد ما يفتح.</div>
                <div class="act-row"><button type="button" class="btn" style="background:#5A0817" onclick="mstLoadGradesCrates()">🔄 تحديث من الكمبيوتر</button></div>
                <div class="grid-2">
                    <div>
                        <h4 style="color:#5A0817">🏷️ مسميات درجات الفرز المخصصة</h4>
                        <form onsubmit="mstAddGrade(event)" class="act-row">
                            <input type="text" name="name" placeholder="اسم الدرجة" required style="max-width:220px" />
                            <button type="submit" class="btn" data-lic="Grades_Add" data-write="master.grade.add">➕ إضافة درجة</button>
                        </form>
                        <div class="tbl-wrap"><table>
                            <thead><tr><th>اسم الدرجة</th><th>حذف</th></tr></thead>
                            <tbody id="mstGradeBody"><tr><td colspan="2" class="note">اضغط «تحديث من الكمبيوتر».</td></tr></tbody>
                        </table></div>
                    </div>
                    <div>
                        <h4 style="color:#5A0817">📦 أنواع الصناديق والأوعية ورهن التأمين</h4>
                        <form onsubmit="mstSaveCrate(event)" class="act-row">
                            <input type="text" name="name" placeholder="نوع الصندوق" required style="max-width:150px" />
                            <input type="number" step="0.01" name="tareWeight" placeholder="وزن الفارغ" style="max-width:110px" />
                            <input type="number" step="0.01" name="defaultPrice" placeholder="سعر الرهن" style="max-width:110px" />
                            <button type="submit" class="btn" data-lic="CrateTypes_Update" data-write="master.crate.save">💾 حفظ</button>
                        </form>
                        <div class="tbl-wrap"><table>
                            <thead><tr><th>نوع الصندوق</th><th>وزن الفارغ (كجم)</th><th>سعر رهن التأمين</th><th>حذف</th></tr></thead>
                            <tbody id="mstCrateBody"><tr><td colspan="4" class="note">اضغط «تحديث من الكمبيوتر».</td></tr></tbody>
                        </table></div>
                    </div>
                </div>
            </div>
        </div>

        <!-- كشف الحساب = شاشة واحدة: الكشف الرسمي من الكمبيوتر أولاً (نفس أعمدة
             UnifiedStatementRow: التاريخ/المستند/البيان/مدين/دائن/الرصيد/الحالة)،
             ولو الكمبيوتر مش متصل بيتعرض كشف آخر مزامنة بنفس التقسيم. -->
        <div id="tab-statement" class="tab-content">
            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">📑 كشف حساب موحد (عميل/مورد)</h3>
                <div class="grid-2">
                    <div><label>النوع</label><select id="stType" onchange="fillStParties()"><option value="c">عميل</option><option value="s">مورد</option></select></div>
                    <div><label>الاسم</label><select id="stName" onchange="stmtReset()"></select></div>
                </div>
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px">
                    <span style="font-size:12px;font-weight:bold;color:#5A0817">الفترة:</span>
                    <button type="button" class="quick-btn" onclick="stPeriod(1)">اليوم</button>
                    <button type="button" class="quick-btn" onclick="stPeriod(2)">الشهر الحالي</button>
                    <button type="button" class="quick-btn" onclick="stPeriod(0)">كشف كامل</button>
                    <label>من <input type="date" id="stFrom" onchange="renderStatement()"></label>
                    <label>إلى <input type="date" id="stTo" onchange="renderStatement()"></label>
                </div>
                <div class="act-row">
                    <button type="button" class="submit-btn" onclick="loadStatement()">📡 كشف من الكمبيوتر (رسمي)</button>
                    <button type="button" class="submit-btn" style="background:#2A040B" onclick="printOut('stOut','كشف حساب')">🖨️ طباعة / PDF</button>
                    <button type="button" class="submit-btn" style="background:#0D7857" onclick="exportTableCsv('stTable','statement')">📊 تصدير Excel</button>
                </div>
                <div id="stmtState" style="margin-top:8px;font-size:13px;color:#666">الكشف الرسمي بيتحسب على الكمبيوتر بنفس شاشة البيانات الأساسية. لو الكمبيوتر مش متصل، الشاشة بتعرض كشف آخر مزامنة تحته.</div>
            </div>
            <div id="stmtBody"></div>
            <div id="stOut"></div>
        </div>

        <!-- قائمة التقارير = قسم «٤) التقارير» على الديسكتوب بنفس بنوده ووصف كل تقرير -->
        <div id="tab-reports" class="tab-content">
            <div class="pg-head"><h3>📊 التقارير</h3></div>
            <div class="home-grid">
                ${navModel.SECTIONS.find(x => x.id === 'reports').items.map(it => {
                    const locked = deniedPages.has(it.lic);
                    const allowed = !it.perm || sessPriv || sessPerms.includes(it.perm);
                    const desc = {
                        'tab-sales-reg': 'سجل كل فاتورة بسطورها وإجماليات الفترة والتحصيل.',
                        'tab-ledger': 'ميزان المراجعة ودفتر الأستاذ للفترة.',
                        'tab-ifrs': 'قائمة الدخل والمركز المالي بالمعايير المعتمدة.',
                        'tab-settlements': 'مقاصة الأطراف وأعمار المديونيات والتسويات.',
                        'tab-profit': 'تحليل الأرباح والنمو والإقفال الدوري.',
                        'tab-crate': 'حركة الصناديق والبرانيك والرهن.',
                    }[it.tab] || '';
                    const click = locked ? `licenceNotice('${it.label}')` : (allowed ? `switchTab('${it.tab}')` : `toast('ليس لديك صلاحية فتح هذه الشاشة','err')`);
                    return `<div class="big-card${locked ? ' nav-locked' : ''}" style="cursor:pointer" onclick="${click}">
                        <div class="bc-top"><span class="bc-ico">${it.icon}</span>${esc(it.label)}${locked ? ' 🔒' : ''}</div>
                        <div class="bc-sub" style="margin-top:6px">${esc(desc)}</div>
                        <div class="bc-go">فتح التقرير ↗</div>
                    </div>`;
                }).join('')}
            </div>
        </div>

        <!-- الأرصدة الافتتاحية: بند موجود في قائمة الديسكتوب؛ إدخالها على الويب لسه مش مبني -->
        <div id="tab-opening" class="tab-content">
            <div class="pg-head"><h3>🏦 الأرصدة الافتتاحية للعملاء والموردين</h3></div>
            <div class="card">
                <p class="note" style="margin:0 0 10px">إدخال الأرصدة الافتتاحية بيتم من شاشة الكمبيوتر «الأرصدة الافتتاحية». الشاشة دي على الويب لسه قيد الإنشاء — أي رصيد افتتاحي بيتسجل على الكمبيوتر بيظهر هنا فوراً في كشف حساب الطرف وفي أرصدة الشاشات.</p>
                <button type="button" class="submit-btn" style="width:auto" onclick="switchTab('tab-master')">👥 فتح البيانات الأساسية</button>
            </div>
        </div>

        <!-- الدفاتر والقوائم المخصصة (قسم Expander على الديسكتوب) -->
        <div id="tab-customscreens" class="tab-content">
            <div class="pg-head"><h3>📑 الدفاتر والقوائم المخصصة</h3></div>
            <div class="tbl-wrap">
                <table>
                    <thead><tr><th>اسم الشاشة</th><th>نوع المعادلة</th><th>تأثر الخزينة</th></tr></thead>
                    <tbody>
                        ${(Array.isArray(customScreens) ? customScreens : []).map(c => `<tr><td><b>${esc(c.ScreenName || c.screenName || '')}</b></td><td>${esc(c.FormulaType || c.formulaType || '')}</td><td>${(c.AffectCash === true || c.AffectCash === 1) ? '✔' : ''}</td></tr>`).join('') || '<tr><td colspan="3" class="empty-cell">مفيش دفاتر مخصصة مسجلة على الكمبيوتر.</td></tr>'}
                    </tbody>
                </table>
            </div>
            <p class="note">إنشاء دفتر مخصص وإدخال حركاته بيتم من شاشة الكمبيوتر (الإعدادات ← شاشات مخصصة). القايمة هنا بتتحدّث مع كل مزامنة.</p>
        </div>

        <!-- ملخص اليوم -->
        <div id="tab-day" class="tab-content">
            <div class="pg-head"><h3>📆 ملخص يوم ${esc(dayStr)}</h3></div>
        <h4 class="sec">ملخص اليومية (حساب الكمبيوتر الرسمي)</h4>
        <div class="card" id="dayPanel">
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                <button type="button" class="btn" onclick="loadDaySummary()">📋 ملخص اليومية</button>
                <span id="dayDate" style="font-size:13px;color:#666"></span>
            </div>
            <div id="dayState" style="margin-top:8px;font-size:13px;color:#666">الأرقام بتيجي من نفس زر «ملخص اليومية» على الكمبيوتر، ومفيش أي رقم بيتحسب في الويب.</div>
            <div id="dayBody" style="margin-top:8px"></div>
        </div>
            <div class="priv-only">
            ${syncLine}
            <div id="dayOut">
            <div class="tiles">
                <div class="tile">المبيعات<b>${fm(dSales)} ج</b></div>
                <div class="tile">عدد الفواتير<b>${dInv}</b></div>
                <div class="tile">مقبوض عند البيع<b>${fm(dPaid)} ج</b></div>
                <div class="tile red">آجل<b>${fm(dRem)} ج</b></div>
                <div class="tile">سندات التحصيل<b>${fm(dCol)} ج</b></div>
                <div class="tile red">المصروفات<b>${fm(dExp)} ج</b></div>
                <div class="tile">المشتريات<b>${fm(dPur)} ج</b></div>
                <div class="tile">نقدية الدرج<b>${fm(drawerCash)} ج</b></div>
            </div>
            </div>
            <div class="act-row">
                <button type="button" class="submit-btn" onclick="printOut('dayOut', 'ملخص اليوم')">🖨️ طباعة / PDF</button>
                <button type="button" class="submit-btn" style="background:#128C7E" data-text="${esc(dayText)}" onclick="shareWa(this.getAttribute('data-text'))">📲 مشاركة واتساب</button>
            </div>
            <p class="note">الأرقام من آخر مزامنة. إقفال اليومية نفسه يتم من برنامج الكمبيوتر.</p>
            </div>
        </div>

        <!-- التنبيهات -->
        <div id="tab-alerts" class="tab-content">
            <div class="pg-head"><h3>🔔 التنبيهات</h3></div>
            ${alertsHtml}
        </div>

        <!-- سجل النشاط -->
        <div id="tab-log" class="tab-content" data-priv="1">
            <div class="pg-head"><h3>🕘 سجل النشاط</h3><button type="button" class="back-btn" onclick="loadActivity()">🔄 تحديث</button></div>
            <div class="tbl-wrap"><table><thead><tr><th>الوقت</th><th>المستخدم</th><th>العملية</th></tr></thead><tbody id="logBody"><tr><td colspan="3" class="empty">افتح الشاشة لتحميل السجل.</td></tr></tbody></table></div>
            <p class="note">آخر 200 عملية تمت من هذه البوابة (إضافة، تعديل، حذف، تصفية).</p>
        </div>

        <!-- 15. إعدادات الطابعات والشبكة -->
        <div id="tab-printer" class="tab-content">
            <div class="pg-head"><h3>🖨️ الطباعة والتصدير</h3></div>

            <!-- مركز الطباعة والتصدير: نفس مستندات الكمبيوتر اللي ليها زر طباعة/تصدير،
                 بنفس الفترة، ومقاس الورق من إعدادات الطابعة تحت. الطباعة والتصدير قراءة،
                 فمربوطين بترخيص Print_Docs و Export_Excel مش ببوابة الكتابة. -->
            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">📄 المستند والفترة</h3>
                <div class="grid-2">
                    <div><label>المستند</label>
                        <select id="pdDoc" onchange="pdRender()">
                            <option value="sales">سجل المبيعات (اليومية المفصلة)</option>
                            <option value="collections">سندات ومقبوضات التحصيل</option>
                            <option value="expenses">المصروفات</option>
                            <option value="pending">الفواتير الآجلة والذمم</option>
                            <option value="stock">بضاعة الأرضية والسيارات المفتوحة</option>
                        </select>
                    </div>
                    <div><label>مقاس الورق</label>
                        <select id="pdSize">
                            <option value="A4">A4 ورقة كاملة</option>
                            <option value="A5">A5 نصف ورقة</option>
                            <option value="80mm">حراري 80mm</option>
                        </select>
                    </div>
                </div>
                <div class="grid-2">
                    <div><label>من تاريخ</label><input type="date" id="pdFrom" value="${esc(logicalDay)}" onchange="pdRender()" /></div>
                    <div><label>إلى تاريخ</label><input type="date" id="pdTo" value="${esc(logicalDay)}" onchange="pdRender()" /></div>
                </div>
                <div class="act-row">
                    <button type="button" class="btn" style="background:#5A0817" data-lic="Print_Docs" onclick="pdPrint()">🖨️ طباعة</button>
                    <button type="button" class="btn" style="background:#2A040B" data-lic="Print_Docs" onclick="pdPrint()">📄 طباعة / حفظ PDF</button>
                    <button type="button" class="btn" style="background:#0D7857" data-lic="Export_Excel" onclick="pdExport()">📊 تصدير Excel (CSV)</button>
                    <span class="note" id="pdCount" style="align-self:center"></span>
                </div>
                <p class="note" style="margin:8px 0 0">الطباعة من المتصفح (اختر الطابعة أو «حفظ كـ PDF»)، ومقاس الورق بيتطبّق على المستند. تصدير Excel بينزل CSV بيفتح في Excel بنفس الأعمدة.</p>
            </div>
            <div id="pdArea" style="margin:8px 0 14px"></div>

            <div class="form-card">
                <h3 style="margin-top:0;color:#5A0817;">🖨️ إعدادات الطابعات والشبكة (Mobile &amp; Thermal Printing)</h3>
                <label>مقاس الطباعة الافتراضي على الهاتف والمتصفح</label>
                <select id="webPrinterSize" onchange="savePrinterPrefs()">
                    <option value="80mm">حراري 80mm رول كاشير (بلوتوث / شبكة)</option>
                    <option value="58mm">حراري 58mm رول صغير</option>
                    <option value="A5">ورق عادي A5 (نصف ورقة)</option>
                    <option value="A4">ورق عادي A4 (ورقة كاملة)</option>
                </select>

                <label>عنوان IP طابعة الشبكة الحرارية (Network Thermal IP / اختياري)</label>
                <input type="text" id="netPrinterIp" placeholder="مثال: 192.168.1.200:9100" onchange="savePrinterPrefs()" />

                <div class="note" style="margin:12px 0 0;">الطباعة بقت يدوية بالكامل: مفيش أي طباعة تلقائية بعد حفظ أو تعديل أي فاتورة. الطباعة بتحصل لما تدوس زر الطباعة بنفسك.</div>

                <button type="button" class="submit-btn" style="background:#0D7857;" onclick="testWebPrint()">🖨️ تجربة طباعة إيصال اختباري الآن</button>
            </div>
        </div>
    </div>

    <!-- مساحة الطباعة المخفية -->
    <div id="printArea" style="display:none;"></div>

    <script>
    const AGENCY_KEY = "${esc(key)}";
    // السيرفر هو اللي يقول الصفحة دي اتبنت بجلسة ولا لأ: الجلسة في كوكي HttpOnly ما ينفعش تتقري من هنا.
    const HAS_SESSION = ${webSess ? 'true' : 'false'};
    const AGENCY_NAME = ${jsonS(String(data.agency_name || ''))};
    const TODAY_C = ${jsonS(todayC)};
    // أعلام بوابة الكتابة (lib/write-gate.js): كل زر كتابة بيقرأ علمه من هنا، والمقفول
    // بيفضل ظاهر باهت وعليه 🔒 ورسالة «هتبقى متاحة في التحديثات الجاية» — من غير إعادة بناء.
    const WRITE_FLAGS = ${jsonS(writeGate.flags())};
    const WRITE_LOCKED_MSG = ${jsonS(writeGate.LOCKED_MESSAGE)};

    function writeOpen(op) { return WRITE_FLAGS[String(op || '')] === true; }

    function applyWriteGate() {
        Array.prototype.forEach.call(document.querySelectorAll('[data-write]'), function (b) {
            var op = b.getAttribute('data-write');
            if (!op) return;
            if (writeOpen(op)) {
                if (b.getAttribute('data-write-locked') === '1') {
                    b.disabled = false;
                    b.classList.remove('write-locked');
                    b.style.opacity = '';
                    b.removeAttribute('data-write-locked');
                    b.title = '';
                }
                return;
            }
            if (b.getAttribute('data-write-locked') === '1') return;
            b.setAttribute('data-write-locked', '1');
            b.classList.add('write-locked');
            b.style.opacity = '.45';
            b.title = WRITE_LOCKED_MSG;
            b.addEventListener('click', function (ev) {
                ev.preventDefault();
                toast(WRITE_LOCKED_MSG, false);
            }, true);
        });
    }
    const SALES = ${jsonS(C_SALES)};
    const COLS = ${jsonS(C_COLS)};
    const EXPS = ${jsonS(C_EXP)};
    const PURS = ${jsonS(C_PUR)};
    const LOADS = ${jsonS(C_LOADS)};
    const CUSTS = ${jsonS(C_CUST)};
    const M_CUST = ${jsonS(M_CUST)};
    const M_SUPP = ${jsonS(M_SUPP)};
    const M_ITEMS = ${jsonS(M_ITEMS)};
    const PENDING = ${jsonS(PENDING_LIST)};
    // بضاعة الأرضية للعميل: «متاح: n» جنب الصنف زي شاشة الديسكتوب
    const STOCK = ${jsonS(floorStock.map(f => ({ item: f.Item || f.item || '', vehicle: f.Vehicle || f.vehicle || '', supplier: f.Supplier || f.supplier || '', qty: toN(f.QtyRemaining ?? f.qtyRemaining), weight: toN(f.WeightRemaining ?? f.weightRemaining) })))};
    const SUPPS = ${jsonS(C_SUPP)};
    let currentUser = JSON.parse(localStorage.getItem('mizan_staff_' + AGENCY_KEY) || 'null');
    let vehicleCargoItems = [];
    const esc = s => String(s == null ? '' : s).split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;').split('"').join('&quot;');

    function syncScreenState() {
        applyRole();
        // من غير جلسة على السيرفر الصفحة اتبنت فاضية: نعرض شاشة الدخول بدل تطبيق فاضي.
        if (HAS_SESSION && currentUser && currentUser.full_name && currentUser.token) {
            document.getElementById('loginScreen').style.display = 'none';
            document.getElementById('mainAppScreen').style.display = 'block';
            document.getElementById('activeUserLabel').innerHTML = '👤 الموظف: <b>' + currentUser.full_name + '</b> (' + (currentUser.job_title || currentUser.role) + ')';
            document.getElementById('drawerUser').innerHTML = document.getElementById('activeUserLabel').innerHTML;
        } else {
            document.getElementById('loginScreen').style.display = 'flex';
            document.getElementById('mainAppScreen').style.display = 'none';
        }
    }
    var LOCKED_ACTIONS = {
        'tab-dash': [['تجميد اليومية', 'Day_Freeze'], ['إلغاء تجميد يومية', 'Day_Reopen'], ['اعتماد أجهزة الموبايل', 'Devices_Approve'], ['تصدير Excel', 'Export_Excel']],
        'tab-pos': [['عمل مرتجع فاتورة', 'POS_ReturnInvoice'], ['الدخول بدون وردية', 'Enter_Without_Shift'], ['طباعة المستندات', 'Print_Docs']],
        'tab-sales-reg': [['تعديل فاتورة', 'Sales_EditInvoice'], ['حذف فاتورة', 'Sales_DeleteInvoice'], ['تصدير Excel', 'Export_Excel'], ['طباعة المستندات', 'Print_Docs']],
        'tab-pending': [['تعديل فاتورة آجلة', 'Sales_EditInvoice'], ['حذف فاتورة', 'Sales_DeleteInvoice']],
        'tab-col': [['سند تحصيل جديد', 'Collections_Add'], ['تعديل سند', 'Collections_Edit'], ['حذف سند', 'Collections_Delete'], ['طباعة المستندات', 'Print_Docs']],
        'tab-exp': [['مصروف جديد', 'Expenses_Add'], ['تعديل مصروف', 'Expenses_Edit'], ['حذف مصروف', 'Expenses_Delete'], ['حقن نقدية', 'Treasury_CashInjection'], ['صرف رواتب', 'Expenses_PaySalary'], ['سند صرف', 'Treasury_PaymentVoucher']],
        'tab-pur': [['فاتورة مشتريات جديدة', 'Purchases_Add'], ['حذف فاتورة مشتريات', 'Purchases_Delete']],
        'tab-load': [['سيارة جديدة', 'Vehicles_Add'], ['تعديل سيارة', 'Vehicles_Edit'], ['حذف سيارة', 'Vehicles_Delete'], ['تصفية السيارة', 'Vehicles_Settle'], ['سلفة على سيارة', 'Vehicles_Advance'], ['تحويل سيارة لعميل', 'Vehicles_Transfer'], ['أرشفة سيارة', 'Vehicles_Archive']],
        'tab-settle': [['تعديل سعر التصفية', 'Edit_Settlement_Price'], ['تسجيل هالك', 'Loads_AddWastage']],
        'tab-crate': [['تسليم صندوق', 'Crates_Add'], ['تعديل حركة', 'Crates_Edit'], ['حذف حركة', 'Crates_Delete']],
        'tab-bank': [['إدارة الحسابات', 'Banking_AccountsManage'], ['إدارة الشيكات', 'Checks_Manage']],
        // البيانات الأساسية بقت شاشة كاملة بأزرارها الحقيقية، وكل زر منها متقفّل بمفتاحه (data-lic).
        // اللي فاضل هنا هو اللي لسه مالوش تنفيذ على الويب.
        'tab-master': [['إدارة المستخدمين', 'Settings_Users']],
        'tab-statement': [['طباعة المستندات', 'Print_Docs'], ['تصدير Excel', 'Export_Excel']],
        'tab-overdue': [['تعديل سقف الائتمان', 'Overdue'], ['طباعة المستندات', 'Print_Docs']],
        'tab-shift': [['فتح وردية', 'Shift_OpenClose'], ['تقفيل وردية', 'Shift_OpenClose']],
        'tab-shifthist': [['إعادة فتح وردية مقفولة', 'Shift_Reopen']],
        'tab-settlements': [['تنفيذ تسوية أو مقاصة', 'Settlements_Execute'], ['إقفال السنة المالية', 'Fiscal_CloseYear']],
        'tab-archive': [['استرجاع من الأرشيف', 'Archive_Restore'], ['استرجاع قيد من الأرشيف', 'Archive_RestoreEntry'], ['ترحيل يدوي', 'Manual_Archive']],
        'tab-deleted': [['استرجاع سجل', 'DeletedRecords']],
        'tab-printer': [['تعديل إعدادات الطباعة', 'Settings_Printers'], ['طباعة المستندات', 'Print_Docs']],
        'tab-shop': [['تعديل الضريبة', 'Settings_Vat']],
        'tab-eta': [['إعدادات الهوية التجارية', 'Settings_Identity']],
        'tab-settings': [['إعدادات الهوية التجارية', 'Settings_Identity'], ['إضافة مستخدم', 'Users_Add'], ['تعديل مستخدم', 'Users_Update'], ['حذف مستخدم', 'Users_Delete'], ['إدارة المستخدمين والصلاحيات', 'Settings_Users'], ['إضافة موظف', 'Employees_Add'], ['تعديل موظف', 'Employees_Update'], ['حذف موظف', 'Employees_Delete'], ['اعتماد أجهزة الموبايل', 'Devices_Approve'], ['مصمم الفواتير والقوالب', 'Settings_InvoiceDesigner'], ['إعداد الموازين', 'Settings_Scales'], ['إنشاء نسخة احتياطية محلية', 'Backup_Create'], ['استرجاع نسخة احتياطية محلية', 'Backup_Restore'], ['إنشاء شاشة مخصصة', 'CustomScreens_Create'], ['إدخال بيانات شاشة مخصصة', 'CustomScreens_Data'], ['حذف شاشة مخصصة', 'CustomScreens_Delete']],
        'tab-ai': [['تدريب الذكاء الاصطناعي', 'AI_Train'], ['إصلاح قواعد الذكاء الاصطناعي', 'AI_FixRules'], ['تصفير الذكاء الاصطناعي', 'AI_Reset'], ['تنفيذ أوامر SQL', 'Run_SQL']],
        'tab-dashprofits': [['إقفال السنة المالية', 'Fiscal_CloseYear'], ['تصدير Excel', 'Export_Excel']],
        'tab-stock': [['تحويل مخزون', 'FloorStock']],
        'tab-wb': [['تذكرة بسكول', 'Treasury_WeighbridgeTicket']],
        'tab-log': [['تصدير Excel', 'Export_Excel']]
    };

    // مفاتيح الترخيص المقفولة للتاجر ده — نفس حساب السيرفر اللي بيرفض الأمر بعدين.
    var DENIED_KEYS = ${JSON.stringify(deniedActionKeys)};

    // أزرار الشاشات اللي ليها مفتاح ترخيص (data-lic): المقفول يفضل ظاهر باهت وعليه 🔒،
    // والضغط عليه بيقول رسالة الترقية بالحرف — نفس سلوك الكمبيوتر والموبايل.
    function applyLicenceToButtons() {
        Array.prototype.forEach.call(document.querySelectorAll('[data-lic]'), function (b) {
            var key = b.getAttribute('data-lic');
            if (!key) return;
            if (DENIED_KEYS.indexOf(key) === -1) {
                if (b.getAttribute('data-lic-on') === '1') {
                    b.classList.remove('lic-locked');
                    b.style.opacity = '';
                    b.removeAttribute('data-lic-on');
                }
                return;
            }
            if (b.getAttribute('data-lic-on') === '1') return;
            b.setAttribute('data-lic-on', '1');
            b.classList.add('lic-locked');
            b.style.opacity = '.45';
            b.title = '«' + b.textContent.replace('🔒', '').trim() + '» مش ضمن اتفاق الترخيص الحالي — يرجى التواصل مع المطور للترقية';
            var label = b.textContent.replace('🔒', '').trim();
            b.onclick = function (ev) { ev.preventDefault(); licenceNotice(label); };
        });
    }

    function renderLockedActions() {
        // بنود الترخيص المقفولة للتاجر ده — نفس حساب السيرفر اللي بيرفض الأمر بعدين.
        var deniedLicenceKeys = DENIED_KEYS;
        // نفس نص الرسالتين اللي تحت في الملف؛ هنا بنحتاجهم وقت بناء الأزرار (قبل تعريفهم).
        var upgradeMsg = 'يرجى التواصل مع المطور للترقية';
        var readOnlyMsg = 'هتبقى متاحة في التحديثات الجاية';
        Object.keys(LOCKED_ACTIONS).forEach(function (tabId) {
            var page = document.getElementById(tabId);
            if (!page) return;
            var head = page.querySelector('.pg-head');
            if (!head || head.querySelector('.locked-bar')) return;
            var bar = document.createElement('div');
            bar.className = 'locked-bar';
            bar.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin-top:8px';
            LOCKED_ACTIONS[tabId].forEach(function (pair) {
                var label = pair[0];
                var licenceKey = pair[1];
                var licenceLocked = deniedLicenceKeys.indexOf(licenceKey) !== -1;
                var b = document.createElement('button');
                b.setAttribute('data-licence-key', licenceKey);
                b.type = 'button';
                b.className = 'btn' + (licenceLocked ? ' lic-locked' : '');
                b.style.cssText = 'opacity:.45;font-size:12px;padding:7px 10px';
                b.textContent = '🔒 ' + label;
                b.title = licenceLocked
                    ? '«' + label + '» مش ضمن اتفاق الترخيص الحالي — ' + upgradeMsg
                    : '«' + label + '» مش متاحة على الويب دلوقتي — ' + readOnlyMsg;
                b.onclick = function () {
                    if (licenceLocked) {
                        // البند المقفول في الترخيص: نفس رسالة الكمبيوتر والموبايل بالحرف.
                        licenceNotice(label);
                        return;
                    }

                    alert('«' + label + '» مش متاحة على الويب دلوقتي — ' + readOnlyMsg);
                };
                bar.appendChild(b);
            });
            head.appendChild(bar);
        });
    }

    syncScreenState();
    renderLockedActions();
    applyLicenceToButtons();
    applyWriteGate();
    // سجل المبيعات بيتبني في المتصفح من صفوف المزامنة بنفس أعمدة الديسكتوب
    try { renderSalesRegister(); } catch (e) { /* الشاشة لسه مخفية */ }
    // ملاحظة الدخول للعرض فقط: الدخول بيعيد تحميل الصفحة، فالملاحظة بتتنقل عبر sessionStorage.
    (function () {
        const note = sessionStorage.getItem('mizan_login_note');
        if (note) { sessionStorage.removeItem('mizan_login_note'); setTimeout(function () { toast(note, false); }, 400); }
    })();

    function copyText(elemId) {
        const el = document.getElementById(elemId);
        if (!el) return;
        el.select();
        if (navigator.clipboard) {
            navigator.clipboard.writeText(el.value).then(() => alert('تم النسخ للحافظة بنجاح!'));
        }
    }

    function syncSelectedUserText() {
        const sel = document.getElementById('loginUserSelect');
        if (sel) {
            document.getElementById('loginUserInput').value = sel.value;
        }
    }

    async function handleUserLogin(e) {
        e.preventDefault();
        const msg = document.getElementById('loginErrorMsg');
        msg.textContent = 'جاري التحقق من الحساب...';
        try {
            const r = await fetch('/api/web/user-login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    agency_key: AGENCY_KEY,
                    username: document.getElementById('loginUserInput').value.trim(),
                    password: document.getElementById('loginPassInput').value
                })
            });
            const j = await r.json();
            if (!j.success) { msg.textContent = j.message || 'بيانات الدخول غير صحيحة'; return; }
            currentUser = j.user;
            currentUser.token = j.token;
            // توكن الأوامر: بيه بتتحفظ العمليات في نفس طابور الأوامر اللي الهاتف بيكتب فيه.
            currentUser.ops_token = j.ops_token || '';
            currentUser.ops_user_id = j.ops_user_id || 0;
            localStorage.setItem('mizan_staff_' + AGENCY_KEY, JSON.stringify(currentUser));
            document.getElementById('loginPassInput').value = '';
            // الجلسة بقت في كوكي HttpOnly والصفحة بتتبني على السيرفر حسب الصلاحية،
            // فإعادة التحميل هي اللي بتنزّل البيانات للمستخدم المصرح له. الملاحظة بتتنقل عبر sessionStorage.
            if (!j.ops_token) sessionStorage.setItem('mizan_login_note', 'تم الدخول للعرض فقط: الحساب ده مش مربوط بمستخدم مزامن من برنامج الكمبيوتر، فمش هينفع يسجّل عمليات. سجّل بحساب موظف من البرنامج.');
            location.reload();
        } catch {
            msg.textContent = 'تعذر الاتصال بالسيرفر.';
        }
    }

    async function handleLogout() {
        if (confirm('هل تريد بالتأكيد تسجيل الخروج وقفل الشاشة؟')) {
            currentUser = null;
            localStorage.removeItem('mizan_staff_' + AGENCY_KEY);
            // الكوكي HttpOnly: من غير مسحها من السيرفر الصفحة تتعاد بنفس الجلسة والبيانات تفضل محقونة.
            try { await fetch('/api/web/logout', { method: 'POST' }); } catch (e) {}
            location.reload();
        }
    }

    function openDrawer() {
        document.getElementById('drawer').classList.add('open');
        document.getElementById('drawerOverlay').classList.add('show');
        document.body.style.overflow = 'hidden';
    }
    function closeDrawer() {
        document.getElementById('drawer').classList.remove('open');
        document.getElementById('drawerOverlay').classList.remove('show');
        document.body.style.overflow = '';
    }
    function toggleGroup(btn) { btn.parentNode.classList.toggle('open'); }

    // تمريرة تنسيق واحدة لكل الشاشات: كل جدول جوه حاوية بسكرول أفقي، والجدول الفاضي بيقول «مفيش بيانات».
function polishScreen(root) {
    var scope = root || document;
    var tables = scope.querySelectorAll('table');
    for (var i = 0; i < tables.length; i++) {
        var t = tables[i];
        var p = t.parentElement;
        if (!p || !p.classList || !p.classList.contains('tbl-wrap')) {
            var w = document.createElement('div');
            w.className = 'tbl-wrap';
            if (t.parentNode) { t.parentNode.insertBefore(w, t); w.appendChild(t); }
        }
        var tb = t.querySelector('tbody');
        if (tb && !tb.children.length) {
            var tr = document.createElement('tr');
            var td = document.createElement('td');
            var cols = t.querySelectorAll('thead th').length || 1;
            td.colSpan = cols;
            td.className = 'empty-cell';
            td.textContent = 'مفيش بيانات هنا لسه — غيّر الفترة أو أضف الحركة من شاشتها.';
            tr.appendChild(td); tb.appendChild(tr);
        }
    }
}

function switchTab(tabId) {
        if (LIC_LOCKED_TABS[tabId]) { licenceNotice(LIC_LOCKED_TABS[tabId] === 'tab-day' ? 'ملخص اليوم' : (LIC_LOCKED_LABELS[tabId] || 'الشاشة دي')); closeDrawer(); return; }
        const target = document.getElementById(tabId);
        if (target && target.getAttribute('data-priv') === '1' && !isPriv()) { toast('هذه الشاشة متاحة للمدير فقط', false); closeDrawer(); return; }
        document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
        if (target) target.classList.add('active');
        document.querySelectorAll('.nav-item').forEach(el => el.classList.toggle('active', el.getAttribute('data-tab') === tabId));
        const it = document.querySelector('.nav-item[data-tab="' + tabId + '"]');
        if (it) {
            const g = it.parentNode.parentNode;
            if (g) g.classList.add('open');
            document.getElementById('topTitle').textContent = it.getAttribute('data-title');
        }
        closeDrawer();
        updateDateBar(tabId);
        window.scrollTo(0, 0);
        try { history.replaceState(null, '', '#' + tabId); } catch (e) {}
        // ملخص اليومية: بيتقرا من الكمبيوتر أول ما الشاشة تتفتح (مرة واحدة)
        if (tabId === 'tab-day' && typeof loadDaySummary === 'function' && !window.__dayLoaded) {
            window.__dayLoaded = true;
            loadDaySummary();
        }
        if (tabId === 'tab-loadprofit' && typeof loadLoadProfit === 'function' && !window.__lpLoaded) {
            window.__lpLoaded = true;
            loadLoadProfit();
        }
        if (tabId === 'tab-log') loadActivity();
        if (tabId === 'tab-sales-reg') renderSalesRegister();
        if (tabId === 'tab-pos') { try { posCustomerChanged(); posItemChanged(); posCartRender(); } catch (e) {} }
        if (tabId === 'tab-customscreens') loadCustomScreens();
        // تمريرة التنسيق على الشاشة اللي اتفتحت: جداول بسكرول، وحالات فاضية واضحة.
        try { polishScreen(target || document); } catch (e) { /* التنسيق مايوقفش الشاشة */ }
    }

    // ===== الشريط العلوي =====
    function goHome() {
        document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
        var home = document.getElementById('tab-dash');
        if (home) home.classList.add('active');
        document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active'));
        document.getElementById('topTitle').textContent = '🏠 الرئيسية';
        closeDrawer();
        window.scrollTo(0, 0);
        try { history.replaceState(null, '', '#tab-dash'); } catch (e) {}
    }

    // أزرار الشريط العلوي (فاتورة/تغذية/إشعارات/واتساب): نفس بوابة القائمة — الترخيص أولاً.
    function topAction(tabId, licenceKey, label) {
        if (licenceKey && LICENCE_DENIED.indexOf(licenceKey) >= 0) { licenceNotice(label); return; }
        switchTab(tabId);
    }

    function toggleShiftMenu(ev) {
        if (ev) ev.stopPropagation();
        var m = document.getElementById('shiftMenu');
        if (m) m.classList.toggle('open');
    }

    // تجميد اليومية وترحيلها: بينفذهم الكمبيوتر (نفس أوامر شاشة عمليات الوردية).
    function shiftAction(action, licenceKey, label) {
        var m = document.getElementById('shiftMenu');
        if (m) m.classList.remove('open');
        if (licenceKey && LICENCE_DENIED.indexOf(licenceKey) >= 0) { licenceNotice(label); return; }
        if (action === 'logout') { handleLogout(); return; }
        toast('«' + label + '» بتتنفذ من برنامج الكمبيوتر — نفس الشاشة هناك', false);
    }

    document.addEventListener('click', function (e) {
        var m = document.getElementById('shiftMenu');
        if (m && m.classList.contains('open') && !e.target.closest('.tb-menu-wrap')) m.classList.remove('open');
    });

    // فتح الشاشة من الرابط (#tab-...): نفس بوابة الصلاحية والترخيص، فشاشة مقفولة
    // ما تتفتحش من لينك مباشر ولا من عنوان الصفحة.
    function openFromHash() {
        var h = String(location.hash || '').replace(/^#/, '');
        if (!h || h === 'tab-dash') return;
        if (!document.getElementById(h)) return;
        if (LIC_LOCKED_TABS[h]) { licenceNotice(LIC_LOCKED_LABELS[h] || 'الشاشة دي'); goHome(); return; }
        var target = document.getElementById(h);
        if (target && target.getAttribute('data-priv') === '1' && !isPriv()) { toast('هذه الشاشة متاحة للمدير فقط', false); goHome(); return; }
        switchTab(h);
    }
    window.addEventListener('hashchange', openFromHash);
    window.addEventListener('load', openFromHash);

    // ===== سجل المبيعات (SalesRegisterWindow على الديسكتوب) =====
    // الفلترة والجمع في المتصفح على نفس صفوف المزامنة: نفس أعمدة الشاشة وأرقامها.
    var SR_LIMIT = 800;
    function renderSalesRegister() {
        var body = document.getElementById('salesTableBody');
        if (!body) return;
        var from = (document.getElementById('srFrom') || {}).value || '';
        var to = (document.getElementById('srTo') || {}).value || '';
        var item = (document.getElementById('srItem') || {}).value || '';
        var sup = (document.getElementById('srSupplier') || {}).value || '';
        var cust = (document.getElementById('srCustomer') || {}).value || '';
        var pay = (document.getElementById('srPay') || {}).value || '';
        var q = String((document.getElementById('srSearch') || {}).value || '').trim().toLowerCase();

        var rows = SALES.filter(function (s) {
            if (from && s.d < from) return false;
            if (to && s.d > to) return false;
            if (item && s.i !== item) return false;
            if (sup && s.su !== sup) return false;
            if (cust && s.c !== cust) return false;
            if (pay && s.pm !== pay) return false;
            if (q) {
                var hay = (s.n + ' ' + s.c + ' ' + s.i + ' ' + s.su + ' ' + s.ve).toLowerCase();
                if (hay.indexOf(q) < 0) return false;
            }
            return true;
        });

        var tQty = 0, tW = 0, tV = 0, tP = 0, tR = 0;
        var shown = rows.slice(0, SR_LIMIT);
        body.innerHTML = shown.length ? shown.map(function (s) {
            tQty += s.q; tW += s.w; tV += s.v; tP += s.p; tR += s.r;
            var no = esc(s.n).replace(/'/g, '');
            return '<tr data-date="' + s.d + '">' +
                '<td><b' + (s.rt ? ' style="color:#B91C1C"' : '') + '>' + esc(s.n) + '</b>' + (s.rt ? ' <span class="bdg red">مرتجع</span>' : '') + '</td>' +
                '<td>' + esc(s.d) + '</td>' +
                '<td>' + esc(s.c) + '</td>' +
                '<td>' + esc(s.i) + '</td>' +
                '<td>' + esc(s.su) + '</td>' +
                '<td>' + esc(s.gr) + '</td>' +
                '<td>' + fmt0(s.q) + ' ق</td>' +
                '<td>' + (Number(s.w) || 0).toFixed(1) + ' ك</td>' +
                '<td>' + fmt(s.pr) + ' ج</td>' +
                '<td>' + fmt(s.v) + ' ج</td>' +
                '<td>' + fmt(s.p) + ' ج</td>' +
                '<td style="color:#B91C1C">' + fmt(s.r) + ' ج</td>' +
                '<td>' + esc(s.pm) + '</td>' +
                '<td>' + esc(s.by) + '</td>' +
                '<td><button type="button" class="mini-btn priv-only" onclick="editInvoice(\\'' + no + '\\')">✏️ تعديل</button> ' +
                '<button type="button" class="mini-btn red priv-only" onclick="deleteInvoiceAction(\\'' + no + '\\')">🗑️ حذف</button></td>' +
                '</tr>';
        }).join('') : '<tr><td colspan="15" class="empty-cell">مفيش فواتير في الفترة دي.</td></tr>';

        // الإجماليات على كل الصفوف المفلترة مش المعروضة بس
        rows.forEach(function (s) { if (shown.indexOf(s) >= 0) return; tQty += s.q; tW += s.w; tV += s.v; tP += s.p; tR += s.r; });
        var set = function (id, v) { var el = document.getElementById(id); if (el) el.textContent = v; };
        set('srCount', fmt0(rows.length));
        set('srQty', fmt0(tQty));
        set('srWeight', (tW || 0).toFixed(1));
        set('srValue', fmt(tV) + ' ج');
        set('srPaid', fmt(tP) + ' ج');
        set('srRemain', fmt(tR) + ' ج');
        set('salesSummaryBadge', fmt0(rows.length) + ' عملية • ' + fmt(tV) + ' ج');
        var note = document.getElementById('srNote');
        if (note) note.textContent = rows.length > shown.length
            ? ('بيظهر أول ' + SR_LIMIT + ' صف من ' + fmt0(rows.length) + ' — ضيّق الفترة أو اختار صنف/عميل عشان تشوف الباقي.')
            : ('الإجماليات محسوبة على ' + fmt0(rows.length) + ' عملية في الفترة المختارة.');
        if (typeof updateSummaries === 'function') { try { updateSummaries(); } catch (e) {} }
    }

    // تصدير الجدول المعروض كـ CSV يفتح في Excel (بنفس أعمدة الشاشة)
    function exportTableCsv(tableId, name) {
        var t = document.getElementById(tableId);
        if (!t) return;
        var lines = [];
        t.querySelectorAll('tr').forEach(function (tr) {
            var cells = [];
            tr.querySelectorAll('th,td').forEach(function (c) {
                if (c.querySelector('button')) return;
                cells.push('"' + String(c.textContent || '').replace(/"/g, '""').trim() + '"');
            });
            if (cells.length) lines.push(cells.join(','));
        });
        var blob = new Blob(['\\ufeff' + lines.join('\\r\\n')], { type: 'text/csv;charset=utf-8' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = (name || 'export') + '-' + TODAY_C + '.csv';
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
    }

    function updateSummaries() {
        const sums = {};
        document.querySelectorAll('tr[data-k]').forEach(tr => {
            if (tr.getAttribute('data-dh') === '1') return;
            const k = tr.getAttribute('data-k');
            sums[k] = (sums[k] || 0) + (Number(tr.getAttribute('data-amt')) || 0);
            sums[k + '#n'] = (sums[k + '#n'] || 0) + 1;
        });
        document.querySelectorAll('[data-sum]').forEach(el => {
            let v = 0;
            el.getAttribute('data-sum').split('+').forEach(k => { v += sums[k] || 0; });
            el.textContent = v.toLocaleString() + (el.getAttribute('data-unit') || '');
        });
        document.querySelectorAll('[data-cnt]').forEach(el => { el.textContent = String(sums[el.getAttribute('data-cnt') + '#n'] || 0); });
    }

    function filterDebts() {
        const q = document.getElementById('debtSearch').value.trim().toLowerCase();
        document.querySelectorAll('#debtBody tr, #creditBody tr').forEach(tr => {
            tr.style.display = (tr.getAttribute('data-name') || '').toLowerCase().indexOf(q) > -1 ? '' : 'none';
        });
    }

    function setDateRange(type) {
        const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
        const fromInput = document.getElementById('filterFromDate');
        const toInput = document.getElementById('filterToDate');

        if (type === 'today') {
            fromInput.value = today;
            toInput.value = today;
        } else if (type === 'month') {
            fromInput.value = today.slice(0, 7) + '-01';
            toInput.value = today;
        } else if (type === 'all') {
            fromInput.value = '';
            toInput.value = '';
        }
        applyGlobalDateFilter();
    }

    // شريط الفترة بيظهر على شاشة واحدة بس: شاشة التقارير/الأرباح اللي فيها «تقرير الفترة» و«كشف الحساب».
    // أي شاشة تانية (بيع، تحصيل، مصروفات، عملاء، إعدادات، طابعات، أصناف، اقتران...) الشريط مخفي منها.
    const DATE_BAR_TABS = ['tab-profit'];

    function tabUsesDates(tabId) {
        return DATE_BAR_TABS.indexOf(tabId) > -1;
    }

    function updateDateBar(tabId) {
        const bar = document.getElementById('dateBar');
        if (!bar) return;
        const uses = tabUsesDates(tabId);
        bar.style.display = uses ? '' : 'none';
        // لو الشريط مخفي وفيه فترة متحددة، نرجّع «عرض الكل» عشان ما يفضلش في فلتر مستخبي
        // بيقص بيانات شاشة تانية من غير ما المستخدم يشوفه.
        if (!uses) {
            const from = document.getElementById('filterFromDate');
            const to = document.getElementById('filterToDate');
            if ((from && from.value) || (to && to.value)) setDateRange('all');
        }
    }

    function applyGlobalDateFilter() {
        const from = document.getElementById('filterFromDate').value;
        const to = document.getElementById('filterToDate').value;
        const rl = document.getElementById('rangeLabel');
        if (rl) rl.textContent = (from || to) ? ('الفترة: ' + (from || 'البداية') + ' ← ' + (to || 'اليوم')) : 'الفترة: عرض الكل';

        ['salesTableBody', 'colTableBody', 'expTableBody', 'profSalesBody', 'profExpBody', 'profColBody', 'payInBody', 'salePaidBody', 'payOutBody'].forEach(bodyId => {
            const tbody = document.getElementById(bodyId);
            if (!tbody) return;
            const rows = tbody.querySelectorAll('tr');
            rows.forEach(tr => {
                const rowDate = tr.getAttribute('data-date');
                if (!rowDate) { tr.style.display = ''; tr.setAttribute('data-dh', '0'); return; }
                let show = true;
                if (from && rowDate < from) show = false;
                if (to && rowDate > to) show = false;
                tr.setAttribute('data-dh', show ? '0' : '1');
                tr.style.display = (show && tr.getAttribute('data-sh') !== '1') ? '' : 'none';
            });
        });
        updateSummaries();
    }

    // إعداد الضريبة المحفوظ على الكمبيوتر (بيوصل مع بيانات المزامنة)
    const SHOP_VAT = { active: ${VAT_ACTIVE ? 'true' : 'false'}, rate: ${VAT_RATE} };
    const vatOn = v => (SHOP_VAT.active ? Math.round(Math.abs(v) * SHOP_VAT.rate) / 100 : 0);

    async function saveShopVat() {
        const enabled = !!document.getElementById('vatEnabled').checked;
        const rate = parseFloat(document.getElementById('vatRate').value) || 0;
        if (rate < 0 || rate > 100) { toast('نسبة الضريبة يجب أن تكون بين 0 و 100', false); return; }
        if (enabled && rate <= 0) { toast('تفعيل الضريبة يحتاج نسبة أكبر من صفر', false); return; }
        const ok = await sendAction('SHOP_VAT', { enabled: enabled, rate: rate });
        if (ok) {
            const el = document.getElementById('vatState');
            if (el) {
                el.textContent = enabled ? ('مفعّلة الآن بنسبة ' + rate + '% (تُطبق مع أول مزامنة)') : 'مقفولة الآن: لا ضريبة على أي فاتورة';
                el.style.color = enabled ? '#15803D' : '#B45309';
            }
            toast('تم إرسال إعداد الضريبة للكمبيوتر. هيظهر هنا بعد المزامنة.');
        }
    }

    function calcPosTotal() {
        const w = parseFloat((document.getElementById('posWeight') || {}).value) || 0;
        const q = parseFloat((document.getElementById('posQty') || {}).value) || 0;
        const p = parseFloat((document.getElementById('posPrice') || {}).value) || 0;
        const d = parseFloat((document.getElementById('posDisc') || {}).value) || 0;
        const base = w > 0 ? w : q;
        const line = Math.max(0, (base * p) - d);
        const lt = document.getElementById('posLineTotal');
        if (lt) lt.textContent = fmt(line) + ' ج';
        const nh = document.getElementById('posNetHint');
        if (nh) nh.textContent = 'الصافي: ' + (Number(w) || 0).toFixed(1) + ' ك';
        // إجمالي الفاتورة = إجمالي السلة + ضريبة المحل (لو مفعّلة)
        const cartTotal = posCart.reduce(function (a, l) { return a + (Number(l.Value) || 0); }, 0);
        const vat = vatOn(cartTotal);
        const gross = cartTotal + vat;
        const tt = document.getElementById('posTotalTxt');
        if (tt) tt.textContent = fmt(gross) + ' ج';
        const vt = document.getElementById('posVatTxt');
        if (vt) {
            vt.style.display = vat > 0 ? 'block' : 'none';
            vt.textContent = vat > 0 ? ('منها ضريبة قيمة مضافة ' + SHOP_VAT.rate + '% = ' + fmt(vat) + ' ج (الصافي ' + fmt(cartTotal) + ' ج)') : '';
        }
        posPaidChanged();
    }

    // المستلم كاش / الفكة / المتبقي آجل — نفس بلوك الدفع على الديسكتوب
    function posPayMethodChanged() {
        var pm = (document.getElementById('posPayMethod') || {}).value || '';
        var paid = document.getElementById('posPaid');
        if (!paid) return;
        var gross = posCartGross();
        if (pm.indexOf('نقدي') === 0) paid.value = Number(gross).toFixed(2);
        else if (pm.indexOf('آجل') === 0) paid.value = '0';
        posPaidChanged();
    }

    function posCartGross() {
        var cartTotal = posCart.reduce(function (a, l) { return a + (Number(l.Value) || 0); }, 0);
        return cartTotal + vatOn(cartTotal);
    }

    function posPaidChanged() {
        var gross = posCartGross();
        var paid = parseFloat((document.getElementById('posPaid') || {}).value) || 0;
        var rem = document.getElementById('posRemain');
        var ch = document.getElementById('posChange');
        var remaining = Math.max(0, gross - paid);
        if (rem) rem.value = fmt(remaining) + ' ج';
        if (ch) ch.textContent = 'الفكة: ' + fmt(Math.max(0, paid - gross)) + ' ج';
    }

    // تغيير العميل: بيحدّث كارت المديونية (نفس كارت العميل على الديسكتوب)
    function posCustomerChanged() {
        var sel = document.getElementById('posCustSelect');
        var box = document.getElementById('posCustDebt');
        if (!sel || !box) return;
        var opt = sel.options[sel.selectedIndex];
        var debt = opt ? Number(opt.getAttribute('data-debt')) || 0 : 0;
        box.textContent = fmt(debt) + ' ج';
        box.style.color = debt > 0 ? '#DC2626' : '#15803D';
    }

    // تغيير الصنف: بيوري المتاح من نفس الصنف على الحمولة المختارة
    function posItemChanged() {
        var sel = document.getElementById('posItemSelect');
        var loadSel = document.getElementById('posLoadSelect');
        var out = document.getElementById('posAvailable');
        if (!sel || !out) return;
        var item = sel.value;
        var loadKey = loadSel ? loadSel.value : '';
        var veh = loadKey.split(' | ')[1] || '';
        var avail = 0;
        try {
            (STOCK || []).forEach(function (f) {
                if (String(f.item) !== String(item)) return;
                if (veh && String(f.vehicle) !== String(veh)) return;
                avail += Number(f.qty || 0);
            });
        } catch (e) { avail = 0; }
        out.textContent = 'متاح: ' + fmt0(avail);
    }

    // ===== اقتراح السعر: نفس قواعد الكمبيوتر (آخر سعر بيع للعميل > مستوى سعره > سعر الصنف) =====
    let posPriceSuggested = '';
    function setPosPriceSuggestion(sug) {
        const box = document.getElementById('posPrice');
        const note = document.getElementById('posPriceSource');
        if (!box) return;
        if (note) {
            let label = '';
            if (sug && sug.price > 0) {
                if (sug.source === 'last_sale') label = 'آخر سعر بيع للعميل' + (sug.last_date ? ' (' + String(sug.last_date).slice(0, 10) + ')' : '');
                else if (sug.source === 'customer_level') label = 'سعر مستوى [' + (sug.level || '') + ']';
                else if (sug.source === 'item_default') label = 'سعر الصنف الافتراضي';
            }
            note.textContent = label;
            note.style.color = '#15803D';
        }
        if (!sug || !(sug.price > 0)) return;
        const txt = String(Math.round(sug.price * 100) / 100);
        const cur = String(box.value || '').trim();
        if (cur === '' || cur === '0' || cur === posPriceSuggested) {
            box.value = txt;
            posPriceSuggested = txt;
            calcPosTotal();
        }
    }
    async function suggestPosPrice() {
        const itemEl = document.getElementById('posItemSelect');
        if (!itemEl) return;
        const custEl = document.getElementById('posCustSelect');
        const customer = custEl ? custEl.value : '';
        try {
            const r = await fetch('/api/prices/suggest?key=' + encodeURIComponent(AGENCY_KEY) + '&customer=' + encodeURIComponent(customer) + '&item=' + encodeURIComponent(itemEl.value));
            const j = await r.json();
            setPosPriceSuggestion(j);
        } catch (e) {
            // الشبكة مش متاحة: نسيب السعر اللي المستخدم شايفه زي ما هو
        }
    }
    function wirePosPriceSuggestion() {
        const itemEl = document.getElementById('posItemSelect');
        const custEl = document.getElementById('posCustSelect');
        if (itemEl && !itemEl.dataset.priceWired) {
            itemEl.dataset.priceWired = '1';
            itemEl.addEventListener('change', suggestPosPrice);
            if (custEl) custEl.addEventListener('change', suggestPosPrice);
            suggestPosPrice();
        }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wirePosPriceSuggestion);
    else wirePosPriceSuggestion();

    function addItemToLoadCart() {
        const item = document.getElementById('loadItemSelect').value;
        const q = parseFloat(document.getElementById('loadItemQty').value) || 0;
        const w = parseFloat(document.getElementById('loadItemWt').value) || 0;
        if (q <= 0 && w <= 0) { alert('أدخل كمية أو وزن صحيح'); return; }
        
        vehicleCargoItems.push({ Item: item, QtyIn: q, WeightIn: w });
        renderVehicleCargoTable();
    }

    function removeLoadItem(idx) {
        vehicleCargoItems.splice(idx, 1);
        renderVehicleCargoTable();
    }

    function renderVehicleCargoTable() {
        const tbody = document.getElementById('loadItemsTbody');
        if (vehicleCargoItems.length === 0) {
            tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:#666;">لم يتم إضافة أصناف للسيارة بعد</td></tr>';
            return;
        }
        tbody.innerHTML = vehicleCargoItems.map((it, idx) => \`
            <tr>
                <td><b>\${esc(it.Item)}</b></td>
                <td>\${it.QtyIn} ق</td>
                <td>\${it.WeightIn} ك</td>
                <td><button type="button" style="background:#DC2626;color:white;border:none;border-radius:4px;padding:2px 8px;cursor:pointer;" onclick="removeLoadItem(\${idx})">✕</button></td>
            </tr>
        \`).join('');
    }

    async function submitFullVehicleLoad() {
        const supp = document.getElementById('loadSuppSelect').value;
        const veh = document.getElementById('loadVehInput').value.trim();
        const fr = parseFloat(document.getElementById('loadFreightInput').value) || 0;
        const comm = parseFloat(document.getElementById('loadCommInput').value) || 5;

        if (!veh) { alert('يرجى إدخال رقم أو بيان السيارة'); return; }
        if (vehicleCargoItems.length === 0) { alert('يرجى إضافة صنف واحد على الأقل للسيارة'); return; }

        const data = {
            Supplier: supp,
            Vehicle: veh,
            Freight: fr,
            Commission: comm,
            FreightType: 'fixed',
            Items: vehicleCargoItems
        };

        const ok = await sendAction('LOAD_SUPPLY', data);
        if (ok) {
            vehicleCargoItems = [];
            document.getElementById('loadVehInput').value = '';
            document.getElementById('loadFreightInput').value = '0';
            renderVehicleCargoTable();
        }
    }

    function savePrinterPrefs() {
        const pSize = document.getElementById('webPrinterSize').value;
        const pIp = document.getElementById('netPrinterIp').value;
        localStorage.setItem('mizan_print_size', pSize);
        localStorage.setItem('mizan_print_ip', pIp);
        // الطباعة التلقائية اتشالت من الويب نهائيًا، والقيمة بتتثبت على 0 عشان أي نسخة قديمة ما تطبعش.
        localStorage.setItem('mizan_print_auto', '0');
    }

    function loadPrinterPrefs() {
        const pSize = localStorage.getItem('mizan_print_size') || '80mm';
        const pIp = localStorage.getItem('mizan_print_ip') || '';
        if (document.getElementById('webPrinterSize')) document.getElementById('webPrinterSize').value = pSize;
        if (document.getElementById('netPrinterIp')) document.getElementById('netPrinterIp').value = pIp;
    }
    setTimeout(loadPrinterPrefs, 100);

    function testWebPrint() {
        printInvoiceReceipt({
            agencyName: "${esc(data.agency_name)}",
            invoiceNo: "SRV-TEST-001",
            customer: "عميل تجريبي",
            item: "طماطم فاخرة",
            qty: 50,
            weight: 125.0,
            price: 15.0,
            total: 1875.0,
            paid: 1875.0,
            remaining: 0
        });
    }

    function printInvoiceReceipt(inv) {
        const area = document.getElementById('printArea');
        area.style.display = 'block';
        area.innerHTML = \`
            <div style="font-family:Tahoma,sans-serif;width:280px;margin:auto;text-align:right;font-size:12px;padding:10px;">
                <h3 style="text-align:center;margin:0 0 5px 0;">\${esc(inv.agencyName)}</h3>
                <div style="text-align:center;font-size:11px;border-bottom:1px dashed #000;padding-bottom:5px;">فاتورة مبيعات #\${esc(inv.invoiceNo)}</div>
                <div style="margin:6px 0;">العميل: \${esc(inv.customer)}</div>
                <div style="margin:6px 0;">الصنف: \${esc(inv.item)} (\${inv.qty}ق / \${inv.weight}ك @ \${inv.price}ج)</div>
                <div style="font-weight:bold;font-size:14px;border-top:1px dashed #000;border-bottom:1px dashed #000;padding:5px 0;">الإجمالي: \${inv.total.toLocaleString()} جنيه</div>
                <div style="text-align:center;margin-top:10px;font-size:10px;">منظومة ميزان السحابية</div>
            </div>
        \`;
        window.print();
        setTimeout(() => { area.style.display = 'none'; }, 1000);
    }

    // ===== أدوات عامة =====
    function isPriv() { return !!(currentUser && currentUser.privileged); }
    function applyRole() { document.body.classList.toggle('nonpriv', !isPriv()); }
    var toastTimer = null;
    // البند المقفول في الترخيص: بيظهر باهت وعليه 🔒، والضغط عليه بيقول رسالة الترقية (مش بيختفي).
    var LICENCE_UPGRADE_MSG = 'يرجى التواصل مع المطور للترقية';
    // البند اللي موجود على الكمبيوتر ولسه مش متاح للكتابة هنا — رسالة مختلفة عن رسالة الترخيص.
    var READ_ONLY_MSG = 'هتبقى متاحة في التحديثات الجاية';
    var LIC_LOCKED_TABS = ${JSON.stringify(lockedTabsJs)};
    // بنود الترخيص المقفولة للوكالة دي (نفس اللي السيرفر بيرفضها في الأوامر) — بيستخدمها شريط الأدوات.
    var LICENCE_DENIED = ${JSON.stringify(deniedActionKeys)};
    var LIC_LOCKED_LABELS = ${JSON.stringify(Object.fromEntries(NAV.flatMap(g => g.items).filter(it => it.locked).map(it => [it.tab, it.label]).concat([['tab-day', 'ملخص اليوم']])))};
    function licenceNotice(name) {
        toast('«' + name + '» مش ضمن اتفاق الترخيص الحالي. ' + LICENCE_UPGRADE_MSG, false);
    }
    function toast(msg, ok) {
        var t = document.getElementById('toastBox');
        if (!t) { t = document.createElement('div'); t.id = 'toastBox'; document.body.appendChild(t); }
        t.className = 'toast' + (ok === false ? ' err' : '');
        t.textContent = msg; t.style.display = 'block';
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { t.style.display = 'none'; }, 4500);
    }
    function uid() { return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10); }
    // المبالغ بخانتين عشريتين زي N2 على الديسكتوب (كانت بتتقرب لعدد صحيح فالأرقام تختلف عن الكمبيوتر).
    function fmt(n) { var v = Number(n) || 0; return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
    function fmt0(n) { return (Number(n) || 0).toLocaleString('en-US'); }
    function forceLogout() { currentUser = null; localStorage.removeItem('mizan_staff_' + AGENCY_KEY); syncScreenState(); }

    // ===== الإرسال: حماية من الضغط المزدوج + طابور عدم الاتصال =====
    var QK = 'mizan_offq_' + AGENCY_KEY;
    var sending = false, flushing = false;
    function getQ() { try { return JSON.parse(localStorage.getItem(QK) || '[]'); } catch (e) { return []; } }
    function setQ(q) { try { localStorage.setItem(QK, JSON.stringify(q)); } catch (e) {} updateOfflineBadge(); }
    function updateOfflineBadge() {
        var b = document.getElementById('offlineBadge'); if (!b) return;
        var n = getQ().length;
        b.style.display = n ? 'inline-block' : 'none';
        b.textContent = '⏳ ' + n + ' عملية بانتظار الإرسال (اضغط للمحاولة)';
    }
    // ===== الإرسال عبر قناة الأوامر =====
    // نفس مسار الهاتف بالحرف: توكن أوامر (x-ops-token) + جلسة، والأمر بيتحفظ في نفس الطابور
    // والكمبيوتر هو اللي بينفّذه. السيرفر ما بيحسبش مبلغ وما بيقولش «تم» قبل التنفيذ.
    async function postAction(item) {
        if (!currentUser || !currentUser.ops_token) {
            return { status: 401, json: { success: false, code: 'ops_token_required', message: 'الحساب ده مش مربوط بمستخدم على الكمبيوتر. سجّل بحساب موظف من البرنامج.' } };
        }
        try {
            var r = await fetch('/api/web/ops', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-ops-token': currentUser.ops_token },
                body: JSON.stringify(item)
            });
            var j = null; try { j = await r.json(); } catch (e) {}
            return { status: r.status, json: j };
        } catch (e) { return { netErr: true }; }
    }

    // ===== تقرير الفترة: قراءة عند الطلب من الكمبيوتر =====
    // الأرقام دي حساب الكمبيوتر الرسمي (reports.periodComparison.get). لو الكمبيوتر ما ردّش
    // بنمسح أي رقم قديم ونقول إن التقرير مش متاح — ما نعرضش قيم فترة تانية على إنها الفترة المطلوبة.
    var rptSeq = 0;
    function rptReset() {
        rptSeq++;
        var b = document.getElementById('rptBody'); if (b) b.innerHTML = '';
        var s = document.getElementById('rptState');
        if (s) { s.style.color = '#666'; s.textContent = 'الفترة اتغيرت. اضغط «تقرير الفترة» لعرض أرقام الفترة الجديدة.'; }
    }
    function rptSay(msg, color) {
        var b = document.getElementById('rptBody'); if (b) b.innerHTML = '';
        var s = document.getElementById('rptState');
        if (s) { s.style.color = color || '#666'; s.textContent = msg || ''; }
    }
    // ===== ربح السيارات: نفس أمر الكمبيوتر (vehicle.loadProfit.list) ونفس بوابة VehicleSupply =====
    var lpSeq = 0;
    function lpReset() {
        lpSeq++;
        var b = document.getElementById('lpBody'); if (b) b.innerHTML = '';
        var s = document.getElementById('lpState');
        if (s) { s.style.color = '#666'; s.textContent = 'اتغيّر الطلب. اضغط «عرض أرباح السيارات» تاني.'; }
    }
    function lpNum(v) {
        var n = Number(v);
        return '<span dir="ltr" style="white-space:nowrap">' + (isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : esc(String(v))) + '</span>';
    }
    // طباعة تقرير أرباح السيارات — نفس زر الكمبيوتر "🖨️ طباعة التقرير"، وبنفس مقاسه A4 أفقي
    function lpPrint() {
        var b = document.getElementById('lpBody');
        if (!b || !b.querySelector('table')) { toast('مفيش أرقام معروضة للطباعة', false); return; }
        openPrint('ربح السيارات — تقرير الحمولات', b.innerHTML, 'A4L');
    }
    // ===== شاشات للعرض فقط: دفتر الأستاذ، IFRS، سجل المحذوفات (الأرقام من الكمبيوتر) =====
    function webToday() { var d = new Date(); return d.toISOString().slice(0, 10); }
    function webMonthStart() { var d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1).toISOString().slice(0, 10); }

    async function readFromDesktop(actionType, data, clientPrefix) {
        if (!currentUser || !currentUser.ops_token || !currentUser.token) return { error: 'الحساب ده مش مربوط بمستخدم على الكمبيوتر.' };
        var resp = await postAction({
            agency_key: AGENCY_KEY, action_type: actionType, user_name: currentUser.full_name,
            data: data, client_id: clientPrefix + '-' + Date.now(), token: currentUser.token
        });
        var j = resp && resp.json;
        if (!resp || resp.netErr) return { error: 'تعذّر الوصول للسيرفر. مفيش أرقام معروضة.' };
        if (!j || j.success !== true) return { error: (j && j.message) || 'الشاشة مش متاحة دلوقتي. مفيش أرقام معروضة.' };
        return { data: j.data || {} };
    }

    function simpleTable(cols, rows) {
        var html = '<div class="tbl-wrap"><table style="min-width:640px"><thead><tr>' + cols.map(function (c) { return '<th>' + esc(c) + '</th>'; }).join('') + '</tr></thead><tbody>';
        rows.forEach(function (r) {
            html += '<tr>' + r.map(function (v) { return '<td>' + v + '</td>'; }).join('') + '</tr>';
        });
        return html + '</tbody></table></div>';
    }

    async function loadZeroPrice() {
        var from = (document.getElementById('zpFrom') || {}).value || webMonthStart();
        var to = (document.getElementById('zpTo') || {}).value || webToday();
        var st = document.getElementById('zpState'), body = document.getElementById('zpBody');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة الفواتير الصفرية من الكمبيوتر…'; }
        var out = await readFromDesktop('ZERO_PRICE', { from: from, to: to }, 'WEB-ZP');
        if (out.error) { if (st) { st.style.color = '#b00'; st.textContent = out.error; } return; }
        var rows = Array.isArray(out.data.rows) ? out.data.rows : [];
        if (!rows.length) { if (body) body.innerHTML = ''; if (st) { st.style.color = '#080'; st.textContent = 'مفيش فواتير صفرية في الفترة دي.'; } return; }
        if (body) body.innerHTML = simpleTable(['رقم الفاتورة', 'التاريخ', 'العميل', 'الصنف', 'الكمية', 'القيمة', 'السعر', 'تعديل'], rows.map(function (r) {
            return [esc(r.invoiceNo || ''), esc(String(r.date || '').slice(0, 10)), esc(r.customer || ''), esc(r.item || ''), lpNum(r.qty), lpNum(r.value), lpNum(r.price),
                '<button type="button" class="btn" onclick="editZeroPrice(' + Number(r.id || 0) + ',' + Number(r.qty || 0) + ',' + Number(r.weight || 0) + ')">تعديل السعر</button>'];
        }));
        if (st) { st.style.color = '#080'; st.textContent = rows.length + ' فاتورة — أرقام الكمبيوتر.'; }
    }

    // تعديل سعر فاتورة صفرية من الويب — مسموح بقرار صاحب العمل، وبيمر من نفس بوابة الكتابة.
    async function editZeroPrice(id, qty, weight) {
        if (!id) { alert('الفاتورة مش محددة.'); return; }
        var v = prompt('السعر الجديد للوحدة:', '');
        if (v === null) return;
        var price = Number(String(v).replace(/,/g, '.'));
        if (!(price > 0)) { alert('اكتب سعر أكبر من صفر.'); return; }
        var resp = await postAction({
            agency_key: AGENCY_KEY, action_type: 'ZERO_PRICE_EDIT', user_name: currentUser.full_name,
            data: { id: id, newPrice: price, newQty: qty, newWeight: weight },
            client_id: 'WEB-ZPE-' + Date.now(), token: currentUser.token
        });
        var j = resp && resp.json;
        if (!resp || resp.netErr) { alert('تعذّر الوصول للسيرفر. مفيش تعديل اتسجل.'); return; }
        if (!j || j.success !== true) { alert((j && j.message) || 'التعديل مرفوض.'); return; }
        alert(j.message || 'الأمر اتسجل، والكمبيوتر هينفّذه.');
        loadZeroPrice();
    }

    async function loadSettlements() {
        var st = document.getElementById('stState'), body = document.getElementById('stBody');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة أعمار الديون من الكمبيوتر…'; }
        var out = await readFromDesktop('SETTLEMENTS', {}, 'WEB-ST');
        if (out.error) { if (st) { st.style.color = '#b00'; st.textContent = out.error; } return; }
        var d = out.data || {};
        var rec = Array.isArray(d.receivables) ? d.receivables : [];
        var pay = Array.isArray(d.payables) ? d.payables : [];
        function rows(list) { return list.map(function (r) { return [esc(r.partyName || ''), lpNum(r.totalBalance), lpNum(r.current0To30), lpNum(r.past31To60), lpNum(r.past61To90)]; }); }
        var html = '<h4 style="margin:10px 0 4px">مديونية العملاء</h4>' + (rec.length ? simpleTable(['الطرف', 'الرصيد', '0-30', '31-60', '61-90'], rows(rec)) : '<div style="font-size:13px;color:#666">مفيش مديونية.</div>');
        html += '<h4 style="margin:14px 0 4px">مستحقات الموردين</h4>' + (pay.length ? simpleTable(['الطرف', 'الرصيد', '0-30', '31-60', '61-90'], rows(pay)) : '<div style="font-size:13px;color:#666">مفيش مستحقات.</div>');
        if (body) body.innerHTML = html;
        if (st) { st.style.color = '#080'; st.textContent = 'أرقام الكمبيوتر: ' + rec.length + ' عميل، ' + pay.length + ' مورد.'; }
    }

    async function loadSettingsSummary() {
        var st = document.getElementById('setState'), body = document.getElementById('setBody');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة الإعدادات من الكمبيوتر…'; }
        var out = await readFromDesktop('SETTINGS_SUMMARY', {}, 'WEB-SET');
        if (out.error) { if (st) { st.style.color = '#b00'; st.textContent = out.error; } return; }
        var d = out.data || {};
        if (body) body.innerHTML = simpleTable(['البند', 'القيمة'], [
            ['اسم الوكالة', esc(d.agencyName || '—')],
            ['ضريبة القيمة المضافة', d.vatEnabled ? '✅ مفعّلة' : '⛔ مقفولة'],
            ['نسبة الضريبة', lpNum(d.vatRate) + '%'],
            ['الفاتورة الإلكترونية', d.etaRegistered ? '✅ مسجّلة' : '⛔ مش مسجّلة'],
            ['مستخدمون نشطون', esc(String(d.usersCount == null ? 0 : d.usersCount))]
        ]);
        if (st) { st.style.color = '#080'; st.textContent = 'قراءة من الكمبيوتر — '+READ_ONLY_MSG+'.'; }
    }

    async function loadAiStatus() {
        var st = document.getElementById('aiState'), body = document.getElementById('aiBody');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة حالة الذكاء الاصطناعي من الكمبيوتر…'; }
        var out = await readFromDesktop('AI_STATUS', {}, 'WEB-AI');
        if (out.error) { if (st) { st.style.color = '#b00'; st.textContent = out.error; } return; }
        var d = out.data || {};
        if (body) body.innerHTML = simpleTable(['البند', 'القيمة'], [
            ['عينات التدريب', esc(String(d.totalTrainedSamples == null ? 0 : d.totalTrainedSamples))],
            ['حجم المفردات', esc(String(d.vocabularyCount == null ? 0 : d.vocabularyCount))],
            ['آخر تدريب', esc(d.lastTrainedAt || '—')],
            ['الدقة المقيسة', d.accuracyRate == null ? '—' : (lpNum(d.accuracyRate * 100) + '%')],
            ['عينة القياس', esc(String(d.accuracySamples == null ? 0 : d.accuracySamples))]
        ]);
        if (st) { st.style.color = '#080'; st.textContent = 'قراءة من الكمبيوتر — '+READ_ONLY_MSG+'.'; }
    }

    async function loadDashboardProfits() {
        var st = document.getElementById('dpState'), body = document.getElementById('dpBody');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة أرقام اليوم من الكمبيوتر…'; }
        var out = await readFromDesktop('DASHBOARD_PROFITS', {}, 'WEB-DP');
        if (out.error) { if (st) { st.style.color = '#b00'; st.textContent = out.error; } return; }
        var d = out.data || {};
        if (body) body.innerHTML = simpleTable(['البند', 'القيمة'], [
            ['اليوم المحاسبي', esc(d.logicalDate || '—')],
            ['مبيعات اليوم', lpNum(d.sales)],
            ['نقدية الدرج', lpNum(d.drawerCash)],
            ['ورديات مفتوحة', esc(String(d.openShifts == null ? 0 : d.openShifts))],
            ['سيارات مفتوحة', esc(String(d.openCars == null ? 0 : d.openCars))],
            ['صناديق السوق', esc(String(d.marketCrates == null ? 0 : d.marketCrates))]
        ]);
        if (st) { st.style.color = '#080'; st.textContent = 'أرقام الكمبيوتر الرسمية.'; }
    }

    async function loadPostingRules() {
        var st = document.getElementById('prState'), body = document.getElementById('prBody');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة قواعد الترحيل من الكمبيوتر…'; }
        var out = await readFromDesktop('POSTING_RULES', {}, 'WEB-PR');
        if (out.error) { if (st) { st.style.color = '#b00'; st.textContent = out.error; } return; }
        var rows = Array.isArray(out.data && out.data.rows) ? out.data.rows : [];
        if (!rows.length) { if (body) body.innerHTML = ''; if (st) { st.style.color = '#080'; st.textContent = 'مفيش قواعد مسجّلة.'; } return; }
        if (body) body.innerHTML = simpleTable(['النوع', 'الإصدار', 'مفعّلة', 'الوصف', 'أنشأها'], rows.map(function (r) {
            return [esc(r.eventType || ''), esc(String(r.version == null ? '' : r.version)), r.isActive ? '✅' : '⛔', esc(r.description || ''), esc(r.createdBy || '')];
        }));
        if (st) { st.style.color = '#080'; st.textContent = rows.length + ' مجموعة قواعد من الكمبيوتر.'; }
    }

    async function loadShiftHistory() {
        var from = (document.getElementById('shFrom') || {}).value || webMonthStart();
        var to = (document.getElementById('shTo') || {}).value || webToday();
        var st = document.getElementById('shState'), body = document.getElementById('shBody');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة أرشيف الورديات من الكمبيوتر…'; }
        var out = await readFromDesktop('SHIFT_HISTORY', { from: from, to: to }, 'WEB-SH');
        if (out.error) { if (st) { st.style.color = '#b00'; st.textContent = out.error; } return; }
        var rows = Array.isArray(out.data.rows) ? out.data.rows : [];
        if (!rows.length) { if (body) body.innerHTML = ''; if (st) { st.style.color = '#080'; st.textContent = 'مفيش ورديات في الفترة دي.'; } return; }
        if (body) body.innerHTML = simpleTable(['التاريخ', 'المستخدم', 'فتح', 'تقفيل', 'الحالة', 'رصيد الفتح', 'المتوقع', 'الفعلي', 'الفرق'], rows.map(function (r) {
            return [esc(String(r.date || '').slice(0, 10)), esc(r.user || ''), esc(String(r.openedAt || '').slice(11, 19)), esc(String(r.closedAt || '').slice(11, 19)), esc(r.status || ''), lpNum(r.openingBalance), lpNum(r.expectedCash), lpNum(r.actualCash), lpNum(r.variance)];
        }));
        if (st) { st.style.color = '#080'; st.textContent = rows.length + ' وردية — أرقام الكمبيوتر.'; }
    }

    async function loadVariances() {
        var st = document.getElementById('vrState'), body = document.getElementById('vrBody');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة الفروق من الكمبيوتر…'; }
        var out = await readFromDesktop('SHIFT_VARIANCES', {}, 'WEB-VR');
        if (out.error) { if (st) { st.style.color = '#b00'; st.textContent = out.error; } return; }
        var rows = Array.isArray(out.data.rows) ? out.data.rows : (Array.isArray(out.data.varianceRows) ? out.data.varianceRows : []);
        if (!rows.length) { if (body) body.innerHTML = ''; if (st) { st.style.color = '#080'; st.textContent = 'مفيش فروق معلّقة.'; } return; }
        if (body) body.innerHTML = simpleTable(['الوردية', 'المستخدم', 'الفرق', 'الحالة'], rows.map(function (r) {
            return [esc(String(r.shiftId || r.id || '')), esc(r.userName || r.user || ''), lpNum(r.variance), esc(r.decision || r.status || '')];
        }));
        if (st) { st.style.color = '#080'; st.textContent = rows.length + ' فرق معلّق.'; }
    }

    async function loadArchive() {
        var sel = document.getElementById('arKind');
        var kind = sel ? sel.value : 'invoices';
        var st = document.getElementById('arState'), body = document.getElementById('arBody');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة الأرشيف من الكمبيوتر…'; }
        var out = await readFromDesktop('ARCHIVE', { kind: kind }, 'WEB-AR');
        if (out.error) { if (st) { st.style.color = '#b00'; st.textContent = out.error; } return; }
        // أمر الأرشيف بيرجّع مصفوفة صفوف مباشرة (مش {rows}) — بنقبل الشكلين.
        var rows = Array.isArray(out.data) ? out.data : (out.data && Array.isArray(out.data.rows) ? out.data.rows : []);
        if (!rows.length) { if (body) body.innerHTML = ''; if (st) { st.style.color = '#080'; st.textContent = 'مفيش صفوف في النوع ده.'; } return; }
        var cols, cells;
        if (kind === 'loads') { cols = ['التاريخ', 'السيارة', 'المورد', 'الصنف', 'الكمية', 'الوزن']; cells = function (r) { return [esc(String(r.date || '').slice(0, 10)), esc(r.vehicle || ''), esc(r.supplier || ''), esc(r.item || ''), lpNum(r.qtyIn), lpNum(r.weightIn)]; }; }
        else if (kind === 'collections') { cols = ['رقم السند', 'التاريخ', 'العميل', 'المبلغ']; cells = function (r) { return [esc(r.receiptNo || ''), esc(String(r.date || '').slice(0, 10)), esc(r.customer || ''), lpNum(r.amount)]; }; }
        else if (kind === 'expenses') { cols = ['التاريخ', 'البند', 'البيان', 'المبلغ']; cells = function (r) { return [esc(String(r.date || '').slice(0, 10)), esc(r.category || ''), esc(r.description || ''), lpNum(r.amount)]; }; }
        else { cols = ['رقم الفاتورة', 'التاريخ', 'العميل', 'الصنف', 'الكمية', 'القيمة']; cells = function (r) { return [esc(r.invoiceNo || ''), esc(String(r.date || '').slice(0, 10)), esc(r.customer || ''), esc(r.item || ''), lpNum(r.qty), lpNum(r.value)]; }; }
        // كل صف بياخد زر استرجاع مربوط بأمره (archive.restoreInvoice / restoreLoad / restoreCollection / restoreExpense)
        var restoreCol = cols.concat(['استرجاع']);
        var restoreCells = rows.map(function (r, i) {
            var base = cells(r);
            var arg = kind === 'invoices' ? ("'" + String(r.invoiceNo || '').replace(/'/g, '') + "'") : (Number(r.id || r.Id || 0));
            var btn = '<button type="button" class="mini-btn" data-write="archive.restore" onclick="arRestore(\\'' + kind + '\\',' + arg + ')">↩️ استرجاع</button>';
            return base.concat([btn]);
        });
        if (body) body.innerHTML = simpleTable(restoreCol, restoreCells);
        applyWriteGate();
        if (st) { st.style.color = '#080'; st.textContent = rows.length + ' صف من أرشيف الكمبيوتر — الاسترجاع بيتنفّذ على الكمبيوتر.'; }
    }

    // ===== كشف رواتب الموظفين (employee.list) =====
    async function loadPayroll() {
        var st = document.getElementById('payState'), body = document.getElementById('payBody');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة الرواتب من الكمبيوتر…'; }
        var d = await mstQuery('PAYROLL_LIST', {});
        if (!Array.isArray(d)) { if (st) { st.style.color = '#b00'; st.textContent = 'الرواتب محتاجة اتصال بالكمبيوتر.'; } if (body) body.innerHTML = ''; return; }
        if (!d.length) { if (st) { st.style.color = '#666'; st.textContent = 'مفيش موظفين نشطين.'; } if (body) body.innerHTML = ''; return; }
        if (body) body.innerHTML = simpleTable(['اسم الموظف', 'الوظيفة', 'الراتب الشهري', 'البدلات', 'الخصم', 'المدفوع هذا الشهر', 'المتبقي', 'الحالة'],
            d.map(function (e) {
                return [esc(e.name || e.Name || ''), esc(e.jobTitle || e.JobTitle || ''), fmt(e.salary) + ' ج', fmt(e.allowance) + ' ج', fmt(e.deduction) + ' ج',
                    fmt(e.paidThisMonth) + ' ج', fmt(e.remaining) + ' ج', (e.isPaidBefore ? '✅ مصروف' : '⏳ مستحق')];
            }));
        if (st) { st.style.color = '#080'; st.textContent = d.length + ' موظف — الشهر ' + esc(String((d[0] || {}).month || '')) + '.'; }
    }

    // ===== البنوك والشيكات ومراكز التكلفة =====
    function switchBankTab(pane) {
        ['checks', 'accounts', 'centers'].forEach(function (k) {
            var el = document.getElementById('bnk-' + k);
            if (el) el.style.display = k === pane ? 'block' : 'none';
        });
        Array.prototype.forEach.call(document.querySelectorAll('.bnk-btn'), function (b) {
            var on = b.getAttribute('data-bnk') === pane;
            b.classList.toggle('active', on);
            b.style.background = on ? '#5A0817' : '';
        });
    }

    function bnkSay(msg, ok) {
        var el = document.getElementById('bnkState');
        if (!el) return;
        el.style.color = ok === false ? '#B91C1C' : '#666';
        el.textContent = msg;
    }

    function bnkNotOnWeb(label) {
        toast('«' + label + '» بتتعمل من شاشة الكمبيوتر «البنوك والشيكات» — الويب بيعرض البيانات ويضيف حساب/مركز تكلفة بس.', false);
    }

    async function loadBankAll() {
        bnkSay('بيتم القراءة من الكمبيوتر…');
        var checks = await mstQuery('CHECK_LIST', {});
        var checksBody = document.getElementById('bnkChecksBody');
        if (Array.isArray(checks) && checks.length && checksBody) {
            // نفس أعمدة الكمبيوتر الثمانية: رقم الشيك / البنك المسحوب عليه / العميل الساحب / المورد في حال التظهير / تاريخ الاستحقاق / المبلغ / الحالة / الملاحظات
            checksBody.innerHTML = simpleTable(['رقم الشيك', 'البنك المسحوب عليه', 'العميل / الساحب', 'المورد (في حال التظهير)', 'تاريخ الاستحقاق', 'المبلغ', 'الحالة الحالية', 'الملاحظات'],
                checks.map(function (k) {
                    return [esc(k.checkNumber || k.CheckNumber || ''), esc(k.bankName || k.BankName || ''), esc(k.customerName || k.CustomerName || ''),
                        esc(k.supplierName || k.SupplierName || ''), '<span dir="ltr">' + esc(String(k.dueDate || k.DueDate || '').slice(0, 10)) + '</span>',
                        fmt(k.amount !== undefined ? k.amount : k.Amount) + ' ج', esc(k.statusArabic || k.StatusArabic || k.status || ''), esc(k.notes || k.Notes || '')];
                }));
        } else if (checksBody) {
            checksBody.innerHTML = '<div class="empty">الكمبيوتر مش متاح — مفيش شيكات معروضة. (الشيكات اللي تحت التحصيل بس هي اللي بتوصل في لقطة السحابة.)</div>';
        }

        var accounts = await mstQuery('BANK_LIST', {});
        var accBody = document.getElementById('bnkAccountsBody');
        if (Array.isArray(accounts) && accounts.length && accBody) {
            accBody.innerHTML = simpleTable(['اسم الحساب', 'البنك / الجهة', 'رقم الحساب', 'IBAN', 'الرصيد الحالي'],
                accounts.map(function (b) {
                    return [esc(b.accountName || b.AccountName || ''), esc(b.bankName || b.BankName || ''), '<span dir="ltr">' + esc(b.accountNumber || b.AccountNumber || '') + '</span>',
                        '<span dir="ltr">' + esc(b.iban || b.IBAN || '') + '</span>', fmt(b.balance !== undefined ? b.balance : b.Balance) + ' ج'];
                }));
        } else if (accBody) {
            // بديل اللقطة: نفس الحسابات اللي الكمبيوتر رفعها (ممكن تكون أرصدتها مصفّرة لغير المصرح له).
            accBody.innerHTML = bankAccounts.length
                ? simpleTable(['اسم الحساب', 'البنك / الجهة', 'رقم الحساب', 'IBAN', 'الرصيد الحالي'],
                    bankAccounts.map(function (b) {
                        return [esc(b.AccountName || b.accountName || ''), esc(b.BankName || b.bankName || ''), esc(b.AccountNumber || b.accountNumber || ''),
                            esc(b.IBAN || b.iban || ''), fmt(b.Balance !== undefined ? b.Balance : b.balance) + ' ج'];
                    }))
                : '<div class="empty">لا توجد حسابات بنكية مسجلة.</div>';
        }

        var centers = await mstQuery('COSTCENTER_LIST', {});
        var cBody = document.getElementById('bnkCentersBody');
        if (Array.isArray(centers) && centers.length && cBody) {
            cBody.innerHTML = simpleTable(['كود المركز', 'اسم مركز التكلفة', 'الوصف والبيان', 'الحالة'],
                centers.map(function (c) {
                    return [esc(c.code || c.Code || ''), '<b>' + esc(c.name || c.Name || '') + '</b>', esc(c.description || c.Description || ''),
                        (c.isActive === false || c.IsActive === false) ? '⚪ موقوف' : '🟢 نشط'];
                }));
        } else if (cBody) {
            cBody.innerHTML = '<div class="empty">مراكز التكلفة بتتقرأ من الكمبيوتر — مفيش قراءة دلوقتي.</div>';
        }

        applyWriteGate();
        bnkSay('القراءة من الكمبيوتر — الشيكات والحسابات ومراكز التكلفة.', true);
    }

    async function bnkAddAccount(e) {
        e.preventDefault();
        if (!writeOpen('bank.add')) { toast(WRITE_LOCKED_MSG, false); return; }
        var f = e.target;
        var ok = await sendAction('BANK_ADD', { accountName: f.accountName.value.trim(), bankName: f.bankName.value.trim(), accountNumber: f.accountNumber.value.trim(), iban: f.iban.value.trim() });
        if (ok) { f.reset(); loadBankAll(); }
    }

    async function bnkAddCenter(e) {
        e.preventDefault();
        if (!writeOpen('costCenter.add')) { toast(WRITE_LOCKED_MSG, false); return; }
        var f = e.target;
        var ok = await sendAction('COSTCENTER_ADD', { code: f.code.value.trim(), name: f.name.value.trim(), description: f.description.value.trim() });
        if (ok) { f.reset(); loadBankAll(); }
    }

    // استرجاع صف من الأرشيف: أمر الكمبيوتر حسب النوع، والرسالة بتتعرض زي ما هي.
    async function arRestore(kind, arg) {
        if (!confirm('استرجاع الصف المحدد من الأرشيف؟ الاسترجاع بيتنفّذ على الكمبيوتر.')) return;
        var data = { kind: kind };
        if (kind === 'invoices') data.invoiceNo = String(arg); else data.id = Number(arg) || 0;
        var ok = await sendAction('ARCHIVE_RESTORE', data);
        if (ok) loadArchive();
    }

    async function arRunArchive() {
        if (!writeOpen('backup.runArchive')) { toast(WRITE_LOCKED_MSG, false); return; }
        var days = Number((document.getElementById('arDays') || {}).value) || 0;
        if (!confirm('ترحيل كل ما هو أقدم من ' + days + ' يوم إلى الأرشيف؟')) return;
        var ok = await sendAction('ARCHIVE_RUN', { days: days });
        if (ok) loadArchive();
    }

    async function loadEta() {
        var st = document.getElementById('etaState'), body = document.getElementById('etaBody');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة الإعدادات من الكمبيوتر…'; }
        var out = await readFromDesktop('ETA_SETTINGS', {}, 'WEB-ETA');
        if (out.error) { if (st) { st.style.color = '#b00'; st.textContent = out.error; } return; }
        var d = out.data || {};
        if (body) body.innerHTML = simpleTable(['البند', 'الحالة'], [
            ['مسجّل في منظومة الفاتورة الإلكترونية', d.etaRegistered ? '✅ نعم' : '⛔ لا'],
            ['ضريبة القيمة المضافة', d.vatEnabled ? '✅ مفعّلة' : '⛔ مقفولة'],
            ['نسبة الضريبة', lpNum(d.vatRate) + '%'],
            ['الرقم الضريبي مسجَّل', d.taxNumberSet ? '✅ نعم' : '⛔ لا']
        ]);
        if (st) { st.style.color = '#080'; st.textContent = 'قراءة من الكمبيوتر — '+READ_ONLY_MSG+'.'; }
    }

    async function loadLedger() {
        var from = (document.getElementById('glFrom') || {}).value || webMonthStart();
        var to = (document.getElementById('glTo') || {}).value || webToday();
        var st = document.getElementById('glState'), body = document.getElementById('glBody');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة ميزان المراجعة من الكمبيوتر…'; }
        if (body) body.innerHTML = '';
        var out = await readFromDesktop('LEDGER', { from: from, to: to }, 'WEB-GL');
        if (out.error) { if (st) { st.style.color = '#b00'; st.textContent = out.error; } return; }
        var d = out.data, rows = Array.isArray(d.rows) ? d.rows : [];
        if (!rows.length) { if (st) { st.style.color = '#b00'; st.textContent = 'مفيش حركة في الفترة دي. مفيش أرقام معروضة.'; } return; }
        var html = '<div class="tbl-wrap"><table style="min-width:760px"><thead><tr><th>الكود</th><th>الحساب</th><th>مدين الفترة</th><th>دائن الفترة</th><th>رصيد مدين</th><th>رصيد دائن</th></tr></thead><tbody>';
        rows.slice(0, 300).forEach(function (r) {
            html += '<tr><td>' + esc(r.code || '') + '</td><td>' + esc(r.account || '') + '</td><td>' + lpNum(r.periodDebit) + '</td><td>' + lpNum(r.periodCredit) + '</td><td>' + lpNum(r.endingDebit) + '</td><td>' + lpNum(r.endingCredit) + '</td></tr>';
        });
        html += '</tbody></table></div>';
        html += '<div style="margin-top:8px;font-size:13px">إجمالي مدين الفترة: ' + lpNum(d.totalDebit) + ' — إجمالي دائن الفترة: ' + lpNum(d.totalCredit) + '</div>';
        if (body) body.innerHTML = html;
        if (st) { st.style.color = '#080'; st.textContent = 'أرقام الكمبيوتر الرسمية: ' + rows.length + ' حساب.'; }
    }

    function ifrsTable(title, rows) {
        var html = '<h4 style="margin:12px 0 6px">' + esc(title) + '</h4><div class="tbl-wrap"><table style="min-width:520px"><thead><tr><th>البند</th><th>المبلغ</th></tr></thead><tbody>';
        (rows || []).forEach(function (r) {
            var strong = r.isTotal ? ' style="font-weight:800"' : (r.isHeader ? ' style="font-weight:700;background:#f7f4ec"' : '');
            html += '<tr' + strong + '><td>' + esc(r.item || '') + '</td><td>' + (r.isHeader ? '' : lpNum(r.amount)) + '</td></tr>';
        });
        return html + '</tbody></table></div>';
    }

    async function loadIfrs() {
        var from = (document.getElementById('ifFrom') || {}).value || webMonthStart();
        var to = (document.getElementById('ifTo') || {}).value || webToday();
        var st = document.getElementById('ifState'), body = document.getElementById('ifBody');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة القوايم من الكمبيوتر…'; }
        if (body) body.innerHTML = '';
        var out = await readFromDesktop('IFRS', { from: from, to: to, asOf: to }, 'WEB-IF');
        if (out.error) { if (st) { st.style.color = '#b00'; st.textContent = out.error; } return; }
        var d = out.data;
        if (body) body.innerHTML = ifrsTable('قائمة الدخل', d.incomeStatement) + ifrsTable('الميزانية العمومية', d.balanceSheet) + ifrsTable('التدفقات النقدية', d.cashFlow);
        if (st) { st.style.color = '#080'; st.textContent = 'القوايم من حساب الكمبيوتر الرسمي للفترة ' + from + ' إلى ' + to + '.'; }
    }

    // استرجاع صف محذوف: أمر deleted.restore بالمعرّف بس، ورسالة الكمبيوتر بتتعرض زي ما هي.
    async function dlRestore(id) {
        if (!id) { toast('الصف مش محدد', false); return; }
        if (!confirm('استرجاع الصف المحذوف رقم ' + id + '؟ الاسترجاع بيتنفّذ على الكمبيوتر.')) return;
        var resp = await postAction({ agency_key: AGENCY_KEY, action_type: 'DELETED_RESTORE', user_name: (currentUser || {}).full_name || '', data: { id: id }, client_id: 'WEB-DLR-' + id + '-' + uid(), token: (currentUser || {}).token || '' });
        var j = resp && resp.json;
        if (!resp || resp.netErr) { toast('تعذّر الوصول للسيرفر', false); return; }
        if (!j || j.success !== true) { toast((j && j.message) || 'الاسترجاع لم يُنفَّذ', false); return; }
        var done = j.results && j.results.length ? j.results[0] : null;
        if (!done && j.op_id && typeof waitForResult === 'function') done = await waitForResult(j.op_id);
        var payload = null;
        try { payload = done && done.data ? (typeof done.data === 'string' ? JSON.parse(done.data) : done.data) : null; } catch (e) { payload = null; }
        var ok = payload && payload.ok === true;
        var msg = (payload && payload.message) || (done && done.message) || 'تم إرسال أمر الاسترجاع للكمبيوتر.';
        toast(msg, ok || (done && done.status === 'done'));
        if (ok) loadDeleted();
    }

    async function loadDeleted() {
        var sel = document.getElementById('dlTable');
        var table = sel ? sel.value : '';
        var st = document.getElementById('dlState'), body = document.getElementById('dlBody');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة سجل المحذوفات من الكمبيوتر…'; }
        if (body) body.innerHTML = '';
        var out = await readFromDesktop('DELETED_RECORDS', { table: table }, 'WEB-DL');
        if (out.error) { if (st) { st.style.color = '#b00'; st.textContent = out.error; } return; }
        var d = out.data, rows = Array.isArray(d.rows) ? d.rows : [];
        if (sel && sel.options.length <= 1 && Array.isArray(d.tables)) {
            d.tables.forEach(function (t) { var o = document.createElement('option'); o.value = t; o.textContent = t; sel.appendChild(o); });
        }
        if (!rows.length) { if (st) { st.style.color = '#666'; st.textContent = 'مفيش صفوف محذوفة في السجل.'; } return; }
        // نفس عمود الاسترجاع على الكمبيوتر: الصفوف اللي مش بيانات أساسية (canRestore = false)
        // بتفضل ظاهرة بزرار مقفول ومعاها سبب الكمبيوتر، والاسترجاع نفسه أمر deleted.restore.
        var html = '<div class="tbl-wrap"><table style="min-width:860px"><thead><tr><th>الجدول</th><th>رقم الصف</th><th>حذفه</th><th>الوقت</th><th>السبب</th><th>معاينة</th><th>استرجاع</th></tr></thead><tbody>';
        rows.forEach(function (r) {
            var can = r.canRestore === true;
            var btn = can
                ? '<button type="button" class="mini-btn" data-write="deleted.restore" onclick="dlRestore(' + Number(r.id || 0) + ')">↩️ استرجاع</button>'
                : '<button type="button" class="mini-btn" disabled title="الاسترجاع متاح للبيانات الأساسية فقط (عملاء، موردين، أصناف، موظفين، بنوك، موازين) — الجدول ده محتاج قرار صاحب المحل من الكمبيوتر" style="opacity:.45">🔒 استرجاع</button>';
            html += '<tr><td>' + esc(r.table || '') + '</td><td>' + esc(String(r.recordId || '')) + '</td><td>' + esc(r.deletedBy || '') + '</td><td><span dir="ltr">' + esc(String(r.deletedAt || '').slice(0, 19).replace('T', ' ')) + '</span></td><td>' + esc(r.reason || '') + '</td><td style="font-size:12px;color:#555">' + esc(String(r.preview || '').slice(0, 120)) + '</td><td style="white-space:nowrap">' + btn + '</td></tr>';
        });
        html += '</tbody></table></div>';
        if (body) body.innerHTML = html;
        applyWriteGate();
        if (st) { st.style.color = '#080'; st.textContent = rows.length + ' صف محذوف — الاسترجاع متاح للبيانات الأساسية بس (بيتنفّذ على الكمبيوتر).'; }
    }

    async function loadLoadProfit() {
        var seq = ++lpSeq;
        if (!currentUser || !currentUser.ops_token || !currentUser.token) { return; }
        var from = (document.getElementById('lpFrom') || {}).value || '';
        var to = (document.getElementById('lpTo') || {}).value || '';
        var inc = !!(document.getElementById('lpSettled') || {}).checked;
        var st = document.getElementById('lpState');
        if (st) { st.style.color = '#666'; st.textContent = 'بيتم قراءة أرباح السيارات من الكمبيوتر…'; }
        var resp = await postAction({
            agency_key: AGENCY_KEY, action_type: 'LOAD_PROFIT', user_name: currentUser.full_name,
            data: { from: from, to: to, includeSettled: inc }, client_id: 'WEB-LP-' + from + '-' + to + '-' + (inc ? 1 : 0), token: currentUser.token
        });
        if (seq !== lpSeq) return;
        var j = resp && resp.json;
        var body = document.getElementById('lpBody');
        if (!resp || resp.netErr || !j || j.success !== true) {
            if (body) body.innerHTML = '';
            if (st) { st.style.color = '#b00'; st.textContent = (j && j.message) || 'أرباح السيارات مش متاحة دلوقتي. مفيش أرقام معروضة.'; }
            return;
        }
        var d = j.data || {}, rows = Array.isArray(d.rows) ? d.rows : [];
        if (!rows.length) { if (body) body.innerHTML = ''; if (st) { st.style.color = '#b00'; st.textContent = 'مفيش حمولات في الفترة دي. مفيش أرقام معروضة.'; } return; }
        var html = '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px">' +
            [['مبيعات الحمولات', lpNum((d.totals || {}).grossSales) + ' ج'], ['ربح الوكالة', lpNum((d.totals || {}).agencyProfit) + ' ج'], ['مستحق الموردين', lpNum((d.totals || {}).supplierDue) + ' ج']]
                .map(function (t) { return '<div style="flex:1 1 160px;background:#f7f4ec;border:1px solid #e3dcc8;border-radius:10px;padding:10px"><div style="font-size:12px;color:#666">' + esc(t[0]) + '</div><div style="font-size:15px;font-weight:700">' + t[1] + '</div></div>'; }).join('') + '</div>';
        html += '<div style="margin:0 0 8px"><button type="button" class="mini-btn" onclick="lpPrint()">🖨️ طباعة التقرير</button></div>';
        html += '<div class="tbl-wrap"><table style="min-width:680px"><thead><tr><th style="white-space:nowrap">التاريخ</th><th>السيارة</th><th>المورد</th><th>مبيعات</th><th>عمولة</th><th>تالف الوكالة</th><th>ربح الوكالة</th><th>مستحق المورد</th></tr></thead><tbody>';
        rows.slice(0, 300).forEach(function (r) {
            html += '<tr><td style="white-space:nowrap"><span dir="ltr" style="display:inline-block;white-space:nowrap">' + esc(String(r.date || '').slice(0, 10)) + '</span></td><td>' + esc(r.vehicle || '') + '</td><td>' + esc(r.supplier || '') + '</td><td>' + lpNum(r.grossSales) + '</td><td>' + lpNum(r.commission) + '</td><td>' + lpNum(r.wastageAgency) + '</td><td>' + lpNum(r.agencyProfit) + '</td><td>' + lpNum(r.supplierDue) + '</td></tr>';
        });
        html += '</tbody></table></div>';
        if (body) body.innerHTML = html;
        if (st) { st.style.color = '#080'; st.textContent = 'أرقام الكمبيوتر الرسمية: ' + rows.length + ' حمولة.'; }
    }

    // ===== ملخص اليومية: نفس أمر الكمبيوتر (reports.daySummary.get) ونفس صلاحية Reports_DaySummary =====
    var daySeq = 0;
    function daySay(msg, color) {
        var b = document.getElementById('dayBody'); if (b) b.innerHTML = '';
        var d = document.getElementById('dayDate'); if (d) d.textContent = '';
        var s = document.getElementById('dayState');
        if (s) { s.style.color = color || '#666'; s.textContent = msg || ''; }
    }
    function dayNum(v) {
        var n = Number(v);
        return '<span dir="ltr" style="white-space:nowrap">' + (isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : esc(String(v))) + '</span>';
    }
    async function loadDaySummary() {
        var seq = ++daySeq;
        if (!currentUser || !currentUser.ops_token || !currentUser.token) { daySay('الحساب ده مش مربوط بمستخدم على الكمبيوتر، فمفيش ملخص.', '#b00'); return; }
        daySay('بيتم قراءة ملخص اليومية من الكمبيوتر…');
        var resp = await postAction({
            agency_key: AGENCY_KEY, action_type: 'DAY_SUMMARY', user_name: currentUser.full_name,
            data: {}, client_id: 'WEB-DAY-' + Date.now(), token: currentUser.token
        });
        if (seq !== daySeq) return;
        var j = resp && resp.json;
        if (!resp || resp.netErr) { daySay('تعذّر الوصول للسيرفر. الملخص مش متاح دلوقتي، ومفيش أرقام معروضة.', '#b00'); return; }
        if (!j || j.success !== true) { daySay((j && j.message) || 'الملخص مش متاح دلوقتي. مفيش أرقام معروضة.', '#b00'); return; }
        var d = j.data || {};
        var tiles = [
            ['مبيعات اليوم', dayNum(d.sales) + ' ج'],
            ['نقدية الدرج', dayNum(d.drawerCash) + ' ج'],
            ['سيارات مفتوحة', '<span dir="ltr">' + esc(String(d.openCars)) + '</span>'],
            ['برانيك السوق', '<span dir="ltr">' + esc(String(d.marketCrates)) + '</span>'],
            ['ورديات مفتوحة', '<span dir="ltr">' + esc(String(d.openShifts)) + '</span>']
        ];
        var body = document.getElementById('dayBody');
        if (body) body.innerHTML = '<div style="display:flex;gap:8px;flex-wrap:wrap">' + tiles.map(function (t) {
            return '<div style="flex:1 1 150px;background:#f7f4ec;border:1px solid #e3dcc8;border-radius:10px;padding:10px"><div style="font-size:12px;color:#666">' + esc(t[0]) + '</div><div style="font-size:16px;font-weight:700">' + t[1] + '</div></div>';
        }).join('') + '</div>';
        var dd = document.getElementById('dayDate');
        if (dd) dd.textContent = 'يومية ' + (d.logicalDate || '');
        var st = document.getElementById('dayState');
        if (st) { st.style.color = '#080'; st.textContent = 'أرقام الكمبيوتر الرسمية، مش مجموع صفوف مزامنة.'; }
    }

    // ===== كشف الحساب: نفس أمر الكمبيوتر (master.statement.*) بنفس بوابة MasterData =====
    // الاسم بيتطابق مع طرف واحد بالظبط من قايمة العملاء/الموردين اللي على الكمبيوتر؛ لو مش مطابق
    // مبنعرضش أي نتيجة (ما نجيبش كشف حد تاني بالغلط). والصفوف بتتمسح أول أي تغيير في الاسم/النوع/الفترة.
    var stmtSeq = 0;
    var stmtParties = null;                 // { customer:Set, supplier:Set }
    var STMT_LABELS = {
        Date: 'التاريخ', DocNo: 'رقم المستند', Description: 'البيان', Role: 'النوع',
        Debit: 'مدين', Credit: 'دائن', RunningBalance: 'الرصيد', BalanceStatus: 'الحالة',
        InvoiceNo: 'الفاتورة', Customer: 'العميل', Supplier: 'المورد', Item: 'الصنف', LoadKey: 'السيارة',
        Qty: 'الكمية', Weight: 'الوزن', Price: 'السعر', Discount: 'الخصم', Value: 'القيمة',
        PaidAmount: 'المدفوع', RemainingAmount: 'المتبقي', ReceiptNo: 'السند', Amount: 'المبلغ',
        PaymentMethod: 'طريقة الدفع', Notes: 'ملاحظات', Name: 'الاسم', Phone: 'الهاتف'
    };
    function stmtSay(msg, color) {
        var b = document.getElementById('stmtBody'); if (b) b.innerHTML = '';
        var s = document.getElementById('stmtState');
        if (s) { s.style.color = color || '#666'; s.textContent = msg || ''; }
    }
    function stmtReset() {
        stmtSeq++;
        stmtSay('اتغيّر الطلب. اضغط «عرض الكشف» لعرض الكشف الجديد.');
    }
    function stmtRangeChanged() {
        var per = document.getElementById('stmtRangePeriod');
        var on = !!(per && per.checked);
        var f = document.getElementById('stmtFrom'), t = document.getElementById('stmtTo');
        if (f) f.disabled = !on;
        if (t) t.disabled = !on;
        stmtReset();
    }
    function stmtFmt(v) {
        var n = Number(v);
        if (!isFinite(n)) return String(v);
        return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    function stmtNum(v) {
        var n = Number(v);
        if (!isFinite(n)) return esc(v === null || v === undefined ? '' : String(v));
        return '<span dir="ltr" style="white-space:nowrap">' + stmtFmt(n) + '</span>';
    }
    async function stmtLoadParties() {
        if (stmtParties) return stmtParties;
        // القايمة بتبدأ من لقطة السحابة: العملاء والموردين اللي الكمبيوتر رفعهم فعلاً.
        // قبل كده كانت بتستنى الكمبيوتر يرد، فلو كان مقفول (أو الأمر واقف في الطابور) القايمة
        // تفضل فاضية والاسم الصحيح يترفض كإنه «مش مسجّل». اللقطة بتكفي للعرض والتحقق.
        var snapNames = function (arr) {
            var out = [];
            (arr || []).forEach(function (x) { var n = String((x && (x.n || x.name || x.Name)) || '').trim(); if (n && out.indexOf(n) < 0) out.push(n); });
            return out;
        };
        var snapDupes = function (arr) {
            var seen = {}, d = {};
            (arr || []).forEach(function (x) { var n = String((x && (x.n || x.name || x.Name)) || '').trim(); if (!n) return; seen[n] = (seen[n] || 0) + 1; if (seen[n] > 1) d[n] = seen[n]; });
            return d;
        };
        var paint = function (cSet, sSet) {
            var dl = document.getElementById('stmtParties');
            if (!dl) return;
            var all = Array.from(cSet).concat(Array.from(sSet));
            all = all.filter(function (v, i) { return all.indexOf(v) === i; });
            dl.innerHTML = all.slice(0, 800).map(function (n) { return '<option value="' + esc(n) + '"></option>'; }).join('');
        };
        var custSet = new Set(snapNames(CUSTS));
        var suppSet = new Set(snapNames(SUPPS));
        paint(custSet, suppSet);
        stmtParties = { customer: custSet, supplier: suppSet, dupes: Object.assign(snapDupes(CUSTS), snapDupes(SUPPS)) };
        // بعدين قايمة الكمبيوتر الحيّة: بتضيف اللي اتعمل بعد آخر مزامنة، ومش بتمسح حاجة من اللقطة.
        try {
            var get = async function (action) {
                var r = await postAction({ agency_key: AGENCY_KEY, action_type: action, user_name: currentUser.full_name, data: {}, client_id: 'WEB-PARTY-' + action, token: currentUser.token });
                var d = r && r.json && r.json.success === true ? (r.json.data || []) : [];
                if (!Array.isArray(d)) d = d.rows || d.items || [];
                return d;
            };
            var cust = await get('MASTER_PARTY_LIST_CUSTOMER');
            var supp = await get('MASTER_PARTY_LIST_SUPPLIER');
            var addTo = function (set, arr, dupes) {
                (arr || []).forEach(function (x) {
                    var n = String((x && (x.name || x.Name)) || '').trim();
                    if (!n) return;
                    set.add(n);
                    if (dupes) dupes[n] = (dupes[n] || 0) + 1;
                });
            };
            addTo(stmtParties.customer, cust, stmtParties.dupes);
            addTo(stmtParties.supplier, supp, stmtParties.dupes);
            paint(stmtParties.customer, stmtParties.supplier);
        } catch (e) { /* الكمبيوتر مقفول: اللقطة كفاية */ }
        return stmtParties;
    }
    async function loadStatement() {
        // شاشة الكشف واحدة: النوع والاسم من نفس كنترولات الشاشة (عميل/مورد + الاسم + الفترة).
        var nameEl = document.getElementById('stName') || document.getElementById('stmtName');
        var name = nameEl ? String(nameEl.value || '').trim() : '';
        var seq = ++stmtSeq;
        if (!name) { stmtSay('اختار اسم العميل أو المورد الأول.', '#b00'); return; }
        if (!currentUser || !currentUser.ops_token || !currentUser.token) { stmtSay('الحساب ده مش مربوط بمستخدم على الكمبيوتر، فمفيش كشف رسمي. الكشف تحت من آخر مزامنة.', '#b00'); return; }
        var isCustomer = String((document.getElementById('stType') || {}).value || 'c') === 'c';
        var from = (document.getElementById('stFrom') || {}).value || '';
        var to = (document.getElementById('stTo') || {}).value || '';
        var per = !!(from && to);
        if (per && from > to) { stmtSay('بداية الفترة بعد نهايتها.', '#b00'); return; }
        stmtSay('بيتم قراءة الكشف من الكمبيوتر…');
        var parties = await stmtLoadParties();
        if (seq !== stmtSeq) return;
        var dup = (parties.dupes && parties.dupes[name]) || 0;
        if (dup > 1) {
            stmtSay('الاسم «' + name + '» متكرر ' + dup + ' مرات في بيانات الكمبيوتر. الكشف ما بيتعرضش لحد ما يتحدد الطرف الصح، عشان ما نعرضش دفتر حد تاني.', '#b00');
            return;
        }
        var known = isCustomer ? parties.customer : new Set(Array.from(parties.customer).concat(Array.from(parties.supplier)));
        if (!known.has(name)) {
            stmtSay(isCustomer ? 'الاسم ده مش عميل مسجّل على الكمبيوتر. راجع الاسم أو اختار من القايمة.' : 'الاسم ده مش عميل ولا مورد مسجّل على الكمبيوتر. راجع الاسم أو اختار من القايمة.', '#b00');
            return;
        }
        var action = isCustomer ? 'REPORT_STATEMENT_CUSTOMER' : 'REPORT_STATEMENT_UNIFIED';
        var payload = isCustomer ? { name: name } : { name: name, from: from, to: to };
        var resp = await postAction({
            agency_key: AGENCY_KEY, action_type: action, user_name: currentUser.full_name,
            data: payload, client_id: 'WEB-STMT-' + action + '-' + name + '-' + from + '-' + to, token: currentUser.token
        });
        if (seq !== stmtSeq) return;
        var j = resp && resp.json;
        if (!resp || resp.netErr) { stmtSay('تعذّر الوصول للسيرفر. الكشف مش متاح دلوقتي، ومفيش أرقام معروضة.', '#b00'); return; }
        if (!j || j.success !== true) { stmtSay((j && j.message) || 'الكشف مش متاح دلوقتي. مفيش أرقام معروضة.', '#b00'); return; }
        var d = j.data || {};
        var sections = [];
        if (isCustomer) {
            if (Array.isArray(d.sales)) sections.push({ title: 'المبيعات', rows: d.sales });
            if (Array.isArray(d.collections)) sections.push({ title: 'التحصيلات', rows: d.collections });
        } else {
            sections.push({ title: '', rows: Array.isArray(d.rows) ? d.rows : (Array.isArray(d) ? d : []) });
        }
        var total = sections.reduce(function (n, x) { return n + (x.rows ? x.rows.length : 0); }, 0);
        if (!total) { stmtSay('الكمبيوتر رجّع كشف فاضي للاسم ده. مفيش حركات معروضة.', '#b00'); return; }
        var html = '';
        sections.forEach(function (sec) {
            if (!sec.rows || !sec.rows.length) return;
            if (sec.title) html += '<h4 class="sec" style="margin:10px 0 4px">' + esc(sec.title) + '</h4>';
            var allCols = Object.keys(sec.rows[0] || {});
            // ترتيب الأعمدة زي الديسكتوب: التاريخ / المستند / البيان / مدين / دائن / الرصيد / الحالة
            var ORDER = ['Date', 'DocNo', 'Description', 'Debit', 'Credit', 'RunningBalance', 'BalanceStatus', 'Role'];
            var cols = ORDER.filter(function (c) { return allCols.indexOf(c) >= 0; })
                .concat(allCols.filter(function (c) { return ORDER.indexOf(c) < 0; }));
            // عرض أدنى للجدول + تمرير أفقي: الأعمدة ما تتكبسش على الموبايل فالتاريخ يتقطع
            html += '<div class="tbl-wrap"><table style="min-width:640px"><thead><tr>' + cols.map(function (c) { return '<th style="white-space:nowrap">' + esc(STMT_LABELS[c] || c) + '</th>'; }).join('') + '</tr></thead><tbody>';
            sec.rows.slice(0, 300).forEach(function (r) {
                html += '<tr>' + cols.map(function (c) {
                    var v = r[c];
                    if (v === null || v === undefined || v === '') return '<td></td>';
                    if (/Date|date/.test(c) && /^\d{4}-\d{2}-\d{2}/.test(String(v))) return '<td style="white-space:nowrap"><span dir="ltr" style="display:inline-block;white-space:nowrap">' + esc(String(v).slice(0, 10)) + '</span></td>';
                    if (typeof v === 'number') return '<td style="white-space:nowrap">' + stmtNum(v) + '</td>';
                    return '<td>' + esc(String(v)) + '</td>';
                }).join('') + '</tr>';
            });
            html += '</tbody></table></div>';
        });
        var b2 = document.getElementById('stmtBody'); if (b2) b2.innerHTML = html;
        // ملاحظة: stmtSay بيفضّي الجدول، فبنكتب حالة النجاح مباشرة بعد الرسم
        var stOk = document.getElementById('stmtState');
        if (stOk) { stOk.style.color = '#080'; stOk.textContent = 'كشف من حساب الكمبيوتر الرسمي: ' + total + ' حركة' + (per ? ' في الفترة المحددة' : ' (كشف كامل)') + '.'; }
    }

    async function loadPeriodReport() {
        var fromEl = document.getElementById('rptFrom'), toEl = document.getElementById('rptTo');
        var from = fromEl ? fromEl.value : '', to = toEl ? toEl.value : '';
        var seq = ++rptSeq;
        rptSay('بيتم قراءة التقرير من الكمبيوتر…');
        if (!from || !to) { rptSay('حدد بداية الفترة ونهايتها.', '#b00'); return; }
        if (!currentUser || !currentUser.ops_token || !currentUser.token) { rptSay('الحساب ده مش مربوط بمستخدم على الكمبيوتر، فمفيش تقرير.', '#b00'); return; }
        var resp = await postAction({
            agency_key: AGENCY_KEY, action_type: 'REPORT_PERIOD', user_name: currentUser.full_name,
            data: { from: from, to: to }, client_id: 'WEB-RPT-' + from + '-' + to, token: currentUser.token
        });
        if (seq !== rptSeq) return;                       // الفترة اتبدلت — الرد ده بقى قديم
        var j = resp && resp.json;
        if (!resp || resp.netErr) { rptSay('تعذّر الوصول للسيرفر. التقرير مش متاح دلوقتي، ومفيش أرقام معروضة.', '#b00'); return; }
        if (!j || j.success !== true) {
            rptSay((j && j.message) || 'التقرير مش متاح دلوقتي. مفيش أرقام معروضة.', '#b00');
            return;
        }
        var rows = (j.data && j.data.rows) || [];
        if (!rows.length) { rptSay('الكمبيوتر رجّع تقرير فاضي للفترة دي. مفيش أرقام معروضة.', '#b00'); return; }
        // الأرقام في span معزول اتجاهياً: في صفحة RTL الإشارة السالبة كانت تطلع بعد الرقم (-500 -> 500-)
        var num = function (v, bold) {
            var s = '<span dir="ltr" style="direction:ltr;unicode-bidi:isolate;display:inline-block">' + esc(fm(v)) + '</span>';
            return bold ? '<b>' + s + '</b>' : s;
        };
        var html = '<div style="margin-top:8px;font-size:13px;color:#5A0817"><b>فترة <span dir="ltr" style="unicode-bidi:isolate;display:inline-block">' + esc(from) + '</span> إلى <span dir="ltr" style="unicode-bidi:isolate;display:inline-block">' + esc(to) + '</span></b> — حساب الكمبيوتر الرسمي</div>';
        html += '<div class="tbl-wrap"><table><thead><tr><th>المؤشر</th><th>الفترة</th><th>السابق</th><th>الفرق</th><th>النمو %</th></tr></thead><tbody>';
        for (var i = 0; i < rows.length; i++) {
            var r = rows[i] || {};
            html += '<tr><td>' + esc(r.metricName) + '</td><td>' + num(r.current, true) + '</td><td>' + num(r.previous) + '</td><td>' + num(r.variance) + '</td><td>' + num(r.growthRate) + '</td></tr>';
        }
        html += '</tbody></table></div>';
        var b2 = document.getElementById('rptBody');
        if (b2) b2.innerHTML = html;
        var s2 = document.getElementById('rptState');
        if (s2) { s2.style.color = '#0a7a33'; s2.textContent = 'الأرقام دي من حساب الكمبيوتر الرسمي للفترة المختارة.'; }
    }

    // قراءة نتيجة الأمر: done / rejected / pending. الشاشة بتستنى التنفيذ شوية وبعدين
    // بتقول الحقيقة (مستني الكمبيوتر) بدل ما توهم المستخدم إن العملية تمت.
    async function waitForResult(opId) {
        for (var i = 0; i < 8; i++) {
            try {
                var r = await fetch('/api/web/ops/results?key=' + encodeURIComponent(AGENCY_KEY) + '&ids=' + encodeURIComponent(opId), { headers: { 'x-ops-token': currentUser.ops_token } });
                var j = await r.json();
                if (j && j.success && j.results && j.results.length) {
                    var res = j.results[0];
                    if (res.status === 'done' || res.status === 'rejected') return res;
                }
            } catch (e) { }
            await new Promise(function (ok) { setTimeout(ok, 1000); });
        }
        return null;
    }
    async function flushOffline() {
        if (flushing) return;
        var q = getQ(); if (!q.length) return;
        flushing = true; var rest = [], sent = 0;
        for (var i = 0; i < q.length; i++) {
            var res = await postAction(q[i]);
            if (res.netErr || res.status >= 500) { rest = q.slice(i); break; }
            if (res.json && res.json.success) sent++;
            else toast('تعذر إرسال عملية محفوظة: ' + ((res.json && res.json.message) || res.status), false);
        }
        setQ(rest); flushing = false;
        if (sent) toast('تم إرسال ' + sent + ' عملية كانت معلّقة ✅');
    }
    // نفس sendAction لكن بترجّع نتيجة الكمبيوتر كاملة (بما فيها data)، لأن شاشة الوردية محتاجة أرقامه.
    async function sendActionEx(action_type, data) {
        if (!currentUser || !currentUser.full_name || !currentUser.token) { toast('انتهت الجلسة، سجّل الدخول من جديد', false); forceLogout(); return { ok: false }; }
        if (sending) { toast('جاري إرسال عملية أخرى، انتظر لحظة...', false); return { ok: false }; }
        sending = true; document.body.classList.add('busy');
        try {
            var item = { agency_key: AGENCY_KEY, action_type: action_type, user_name: currentUser.full_name, source: 'server', data: data, client_id: uid(), token: currentUser.token };
            var res = await postAction(item);
            if (res.netErr) {
                var q = getQ(); q.push(item); setQ(q);
                toast('لا يوجد اتصال: تم حفظ العملية على جهازك وستُرسل تلقائياً عند عودة الإنترنت');
                return { ok: true, result: null };
            }
            if (res.status === 402) { location.href = '/pay?key=' + encodeURIComponent(AGENCY_KEY); return { ok: false }; }
            if (res.status === 401 && res.json && res.json.code === 'ops_token_required') {
                toast(res.json.message || 'جلسة الأوامر منتهية، سجّل الدخول من جديد', false);
                forceLogout();
                return { ok: false };
            }
            // رسالة رفض الأمر للعرض: رمز [HAS_RETURNS] بيتبعت للهاتف ومعه JSON لتفاصيل المرتجعات،
            // فالويب لازم يشوف جملة مفهومة بدل الرمز الخام.
            function opRejectText(msg) {
                var m = String(msg || '');
                if (m.indexOf('[HAS_RETURNS]') === 0) {
                    return 'الفاتورة عليها مرتجع مرتبط، فما اتحذفش حاجة. اختار (حذف الفاتورة مع المرتجع) أو (حذف الفاتورة فقط) أو (إصدار مرتجع كامل بدل الحذف).';
                }
                return m || 'العملية لم تُنفَّذ';
            }
            if (res.json && res.json.success) {
                var opId = res.json.op_id;
                // نتيجة جاهزة (أمر مكرر اتنفّذ قبل كده): نعرضها زي ما هي.
                var done = res.json.results && res.json.results.length ? res.json.results[0] : null;
                if (!done && opId) done = await waitForResult(opId);
                if (done && done.status === 'rejected') { toast('رفض الكمبيوتر: ' + opRejectText(done.message), false); return { ok: false, result: done }; }
                if (done && done.status === 'done') { toast(done.message || 'تم التنفيذ على الكمبيوتر ✅'); return { ok: true, result: done }; }
                if (done && done.status === 'pending') { toast('الأمر بيتنفّذ على الكمبيوتر دلوقتي...'); return { ok: true, result: done }; }
                toast('الأمر اتسجّل ومستني برنامج الكمبيوتر ينفّذه. لو البرنامج مقفول، افتحه وهيتم تلقائياً.');
                return { ok: true, result: null };
            }
            toast('خطأ: ' + ((res.json && res.json.message) || 'فشلت العملية'), false);
            return { ok: false };
        } finally { sending = false; document.body.classList.remove('busy'); }
    }
    async function sendAction(action_type, data) {
        var r = await sendActionEx(action_type, data);
        return r.ok;
    }

    // ===== الوردية: فتح وتقفيل — كلها أوامر على الكمبيوتر (shift.open / shift.summary / shift.close) =====
    // مفيش وردية بتتفتح ولا بتتقفل على السيرفر، ومفيش مبلغ ولا فرق بيتحسب هنا.
    function shiftDrawer() {
        var el = document.getElementById('shiftDrawerName');
        return ((el && el.value) || '').trim() || 'الدرج الرئيسي';
    }
    function r2(x) { return Math.round((Number(x) || 0) * 100) / 100; }

    async function handleShiftOpen(e) {
        e.preventDefault();
        const f = e.target;
        const cash = parseFloat(f.OpeningCash.value) || 0;
        const drawer = shiftDrawer();
        if (!confirm('فتح وردية برصيد افتتاح ' + fmt(cash) + ' ج في ' + drawer + '؟')) return;
        const r = await sendActionEx('SHIFT_OPEN', { OpeningCash: cash, DrawerName: drawer });
        if (r.ok && r.result && r.result.status === 'done') f.reset();
    }

    // ملخص الوردية: أرقام الكمبيوتر (عهدة افتتاحية، داخل، خارج، المتوقع). مفيش تقدير من عندنا.
    async function loadShiftSummary() {
        const box = document.getElementById('shiftSummaryBox');
        const r = await sendActionEx('SHIFT_SUMMARY', { DrawerName: shiftDrawer() });
        if (!r.ok || !r.result || r.result.status !== 'done') {
            if (box) box.style.display = 'none';
            return;
        }
        const d = r.result.data || {};
        document.getElementById('shiftOpening').textContent = fmt(d.opening) + ' ج';
        document.getElementById('shiftCashIn').textContent = fmt(d.cashIn) + ' ج';
        document.getElementById('shiftCashOut').textContent = fmt(d.cashOut) + ' ج';
        document.getElementById('shiftExpected').textContent = fmt(d.expectedCash) + ' ج';
        document.getElementById('shiftWho').textContent = 'الوردية #' + (d.shiftId || '') + ' — ' + (d.userName || '') + (d.date ? ' — ' + d.date : '');
        window.__shiftExpected = Number(d.expectedCash) || 0;
        if (box) box.style.display = 'block';
        calcShiftVariance();
    }

    function calcShiftVariance() {
        const exp = Number(window.__shiftExpected) || 0;
        const el = document.getElementById('shiftActualCash');
        const act = el ? (parseFloat(el.value) || 0) : 0;
        const v = r2(act - exp);
        const t = document.getElementById('shiftVarianceTxt');
        if (t) {
            t.textContent = (Math.abs(v) < 0.01 ? 'متزن' : (v > 0 ? 'زيادة ' : 'عجز ') + fmt(Math.abs(v)) + ' ج');
            t.style.color = v < -0.01 ? '#B00020' : (v > 0.01 ? '#1B7F3B' : '#5A0817');
        }
        const db = document.getElementById('shiftDeficitBox');
        if (db) db.style.display = v < -0.01 ? 'block' : 'none';
        return v;
    }

    async function handleShiftClose(e) {
        e.preventDefault();
        const f = e.target;
        const exp = Number(window.__shiftExpected) || 0;
        const act = parseFloat(f.ActualCash.value) || 0;
        const v = r2(act - exp);
        const opt = f.DeficitOption ? f.DeficitOption.value : 'expense';
        let msg = 'تقفيل وردية (' + shiftDrawer() + ') بنقدية فعلية ' + fmt(act) + ' ج والمتوقع ' + fmt(exp) + ' ج؟';
        if (v < -0.01) msg += '\\n\\nعجز ' + fmt(Math.abs(v)) + ' ج — ' + (opt === 'employee' ? 'هيتحمّل على الكاشير كسلفة' : 'هيتعتمد كمصروف على الشركة') + '.';
        else if (v > 0.01) msg += '\\n\\nزيادة ' + fmt(v) + ' ج — الكمبيوتر هيرسل إشعار للإدارة.';
        if (!confirm(msg)) return;
        const r = await sendActionEx('SHIFT_CLOSE', { DrawerName: shiftDrawer(), ActualCash: act, Notes: f.Notes.value || '', DeficitOption: opt });
        if (r.ok) {
            const box = document.getElementById('shiftSummaryBox');
            if (box) box.style.display = 'none';
            f.reset();
        }
    }

    // سلة الفاتورة: السطر بيتضاف للسلة، والحفظ بيبعت الفاتورة كلها مرة واحدة (webops sale.add بياخد Items متعددة).
var posCart = [];
function posCartRender() {
    var body = document.getElementById('posCartBody');
    if (!body) return;
    if (!posCart.length) {
        body.innerHTML = '<tr><td colspan="10" class="empty-cell">السلة فاضية — املأ الصنف والكمية واضغط «إضافة صنف للفاتورة الحالية».</td></tr>';
    } else {
        body.innerHTML = posCart.map(function (l, i) {
            return '<tr>' +
                '<td style="text-align:center">' + (i + 1) + '</td>' +
                '<td><b>' + esc(l.Item) + '</b>' + (l.Grade ? '<div style="font-size:11px;color:#5A3A40">' + esc(l.Grade) + '</div>' : '') + '</td>' +
                '<td style="text-align:center">' + (l.AgencyGoods ? '✔' : '') + '</td>' +
                '<td>' + esc(l.Supplier || 'عام') + '</td>' +
                '<td style="text-align:center">' + fmt0(l.Qty) + ' ق</td>' +
                '<td style="text-align:center">' + (Number(l.Weight) || 0).toFixed(1) + ' ك</td>' +
                '<td style="text-align:center">' + fmt(l.Price) + '</td>' +
                '<td style="text-align:center">' + fmt(l.Discount) + '</td>' +
                '<td style="text-align:center;font-weight:bold">' + fmt(l.Value) + '</td>' +
                '<td style="text-align:center"><button type="button" class="mini-btn red" onclick="posCartRemove(' + i + ')">🗑️</button></td>' +
                '</tr>';
        }).join('');
    }
    var total = posCart.reduce(function (a, l) { return a + (l.Value || 0); }, 0);
    var t = document.getElementById('posCartTotal'); if (t) t.textContent = fmt(total) + ' ج';
    var c = document.getElementById('posCartCount'); if (c) c.textContent = fmt0(posCart.length) + ' صنف';
    calcPosTotal();
}
function posCartRemove(i) { posCart.splice(i, 1); posCartRender(); }

function handlePosSubmit(e) {
        // الإضافة للسلة (مش إرسال): الفاتورة كلها بتتبعت مرة واحدة من posSaveCart.
        e.preventDefault();
        const f = e.target;
        const w = parseFloat(f.Weight.value) || 0;
        const q = parseFloat(f.Qty.value) || 0;
        const p = parseFloat(f.Price.value) || 0;
        const d = parseFloat(f.Discount.value) || 0;
        const base = w > 0 ? w : q;
        const val = Math.max(0, (base * p) - d);
        if (!f.Item.value) { alert('اختر الصنف أولاً.'); return; }
        if (q <= 0 && w <= 0) { alert('اكتب العدد أو الوزن قبل الإضافة.'); return; }

        const itemSelect = document.getElementById('posItemSelect');
        const selectedItemOpt = itemSelect.options[itemSelect.selectedIndex];
        const supplierName = selectedItemOpt.getAttribute('data-supplier') || 'عام';

        const gradeEl = document.getElementById('posGrade');
        const crateEl = document.getElementById('posCrateType');
        posCart.push({
            Item: f.Item.value,
            Grade: gradeEl ? gradeEl.value : '',
            CrateType: crateEl ? crateEl.value : '',
            // بضاعة الوكالة = الصنف اللي على حمولة الوكالة نفسها (اختيار سيارة يعني بضاعة أمانة)
            AgencyGoods: !!(f.LoadKey.value && String(f.LoadKey.value).trim()),
            Supplier: supplierName,
            LoadKey: f.LoadKey.value,
            Qty: q,
            Weight: w,
            Price: p,
            Discount: d,
            Value: val
        });
        posCartRender();
        f.Qty.value = 0; f.Weight.value = 0; f.Discount.value = 0;
        calcPosTotal();
        const first = document.getElementById('posItemSelect'); if (first) first.focus();
    }

    // حفظ الفاتورة كلها: نداء واحد فيه كل السطور، ورد واحد.
    async function posSaveCart() {
        if (!posCart.length) { alert('السلة فاضية.'); return; }
        const f = document.getElementById('f-pos');
        if (!f) return;
        const total = posCart.reduce(function (a, l) { return a + (l.Value || 0); }, 0);
        const isCash = f.PaymentMethod.value.includes('نقدي') || f.Customer.value === 'عميل نقدي';
        const posVat = vatOn(total);
        const gross = total + posVat;
        // المستلم كاش: اللي المستخدم كتبه في خانة «المستلم كاش» (زي الديسكتوب)، والافتراضي إجمالي الفاتورة
        const paidEl = document.getElementById('posPaid');
        const typed = paidEl ? (parseFloat(paidEl.value) || 0) : 0;
        const paid = isCash ? (typed > 0 ? Math.min(typed, gross) : gross) : 0;
        const salesmanEl = document.getElementById('posSalesman');
        const data = {
            Customer: f.Customer.value,
            LoadKey: f.LoadKey.value,
            PaymentMethod: f.PaymentMethod.value,
            Salesman: salesmanEl && salesmanEl.value ? salesmanEl.value : 'عام',
            PaidAmount: paid,
            RemainingAmount: Math.max(0, gross - paid),
            Items: posCart
        };
        const ok = await sendAction('SALE_INVOICE', data);
        if (ok) {
            // مفيش أي طباعة تلقائية بعد الحفظ: لا نافذة طباعة ولا PDF ولا معاينة. الطباعة قرار المستخدم
            // من زر الطباعة بنفسه (قرار صاحب العمل، طلب 179974702).
            posCart = [];
            posCartRender();
            calcPosTotal();
        }
    }

    // معاينة السند قبل الحفظ: المبلغ، المديونية قبل وبعد، وتنبيه لو المبلغ أكبر من المستحق.
function colPreview() {
    var sel = document.getElementById('colCust');
    var box = document.getElementById('colPreview');
    var amtEl = document.getElementById('colAmount');
    var debtEl = document.getElementById('colCurrentDebt');
    if (!sel || !box) return;
    var name = sel.value, amount = parseFloat(amtEl && amtEl.value) || 0;
    var debt = 0;
    try { (CUSTS || []).forEach(function (c) { if (c.n === name) debt = Number(c.b) || 0; }); } catch (e) { debt = 0; }
    // المديونية الحالية: نفس رقم كارت العميل على الديسكتوب (من معادلة العرض، مش عمود مخزّن)
    if (debtEl) debtEl.textContent = fmt(debt) + ' ج';
    var after = debt - amount;
    var txt = 'هيتحصل ' + fmt(amount) + ' ج من ' + name + '<br>المديونية قبل السند: ' + fmt(debt) + ' ج — بعد السند: ' + fmt(after) + ' ج';
    if (amount > 0 && amount > debt + 0.005) {
        txt += '<div style="margin-top:6px;background:#FDECEC;border:1px solid #DC2626;color:#B91C1C;border-radius:8px;padding:8px 10px;font-size:12.5px;">المبلغ أكبر من المستحق عليه بـ ' + fmt(amount - debt) + ' ج. الزيادة هتتحول رصيدا دائنا للعميل — راجع المبلغ قبل الحفظ.</div>';
    }
    box.innerHTML = txt;
}

// «سداد لفاتورة آجلة محددة»: بيفتح قايمة الفواتير الآجلة ويحط متبقي الفاتورة في المبلغ (زي الديسكتوب).
function toggleColSettle() {
    var on = document.getElementById('colSettleInv').checked;
    var sel = document.getElementById('colInvSelect');
    if (sel) sel.style.display = on ? '' : 'none';
    if (on) colSettleChanged();
}

function colSettleChanged() {
    var sel = document.getElementById('colInvSelect');
    var amt = document.getElementById('colAmount');
    if (!sel || !amt || !sel.value) return;
    var hit = null;
    try { (PENDING || []).forEach(function (p) { if (p.invoiceNo === sel.value) hit = p; }); } catch (e) { hit = null; }
    if (hit) { amt.value = Number(hit.remaining).toFixed(2); colPreview(); }
}

// فلترة دفتر السندات بالتاريخ (زي أزرار «فلترة» على الديسكتوب)
function filterCollectionRows() {
    var from = (document.getElementById('colFrom') || {}).value || '';
    var to = (document.getElementById('colTo') || {}).value || '';
    var body = document.getElementById('colTableBody');
    if (!body) return;
    var shown = 0;
    body.querySelectorAll('tr').forEach(function (tr) {
        if (tr.id === 'colEmptyRow') return;
        var d = tr.getAttribute('data-date') || '';
        var vis = (!from || d >= from) && (!to || d <= to);
        tr.style.display = vis ? '' : 'none';
        if (vis) shown++;
    });
    var e = document.getElementById('colEmptyRow');
    if (!shown && !e) {
        var tr = document.createElement('tr');
        tr.id = 'colEmptyRow';
        tr.innerHTML = '<td colspan="8" class="empty-cell">مفيش سندات في الفترة دي.</td>';
        body.appendChild(tr);
    } else if (shown && e) { e.remove(); }
}

async function handleColSubmit(e) {
        e.preventDefault();
        const f = e.target;
        const settle = document.getElementById('colSettleInv');
        const invSel = document.getElementById('colInvSelect');
        const data = {
            Customer: f.Customer.value,
            Amount: parseFloat(f.Amount.value) || 0,
            PaymentMethod: f.PaymentMethod.value,
            Notes: f.Notes.value
        };
        // نفس حقول الديسكتوب: تاريخ السند، وربط السند بفاتورة آجلة محددة لو المربع متعَلّم.
        if (f.Date && f.Date.value) data.Date = f.Date.value;
        if (settle && settle.checked && invSel && invSel.value) data.InvoiceNo = invSel.value;
        if (!(data.Amount > 0)) { toast('اكتب مبلغ التحصيل', false); return; }
        const ok = await sendAction('COLLECTION', data);
        if (ok) { f.reset(); if (settle) { settle.checked = false; toggleColSettle(); } }
    }

    async function handleExpSubmit(e) {
        e.preventDefault();
        const f = e.target;
        const data = {
            Category: f.Category.value,
            Description: f.Description.value,
            Amount: parseFloat(f.Amount.value) || 0,
            PaymentMethod: 'نقدي (كاش)'
        };
        const ok = await sendAction('EXPENSE', data);
        if (ok) f.reset();
    }

    // فاتورة الشراء: الكمبيوتر بيحسب الإجمالي من سعر الوحدة × (الوزن أو العدد) − الخصم،
    // فنفس المعادلة بنعرضها هنا للمستخدم قبل الحفظ، والرقم النهائي هو رقم الكمبيوتر.
    function calcPurTotal(f) {
        var q = parseFloat(f.Qty.value) || 0, w = parseFloat(f.Weight.value) || 0, p = parseFloat(f.Price.value) || 0;
        f.Value.value = Math.round(Math.max(0, (w > 0 ? w : q) * p));
    }

    async function handlePurSubmit(e) {
        e.preventDefault();
        const f = e.target;
        calcPurTotal(f);
        const price = parseFloat(f.Price.value) || 0;
        if (price <= 0) { toast('أدخل سعر الوحدة للفاتورة', false); return; }
        const val = parseFloat(f.Value.value) || 0;
        const paid = parseFloat(f.PaidAmount.value) || 0;
        const data = {
            Category: f.Category.value,
            Supplier: f.Supplier.value,
            Item: f.Item.value,
            Qty: parseFloat(f.Qty.value) || 1,
            Weight: parseFloat(f.Weight.value) || 0,
            Price: price,
            Value: val,
            PaidAmount: paid,
            RemainingAmount: Math.max(0, val - paid),
            PaymentMethod: 'نقدي (كاش)'
        };
        const ok = await sendAction('PURCHASE', data);
        if (ok) f.reset();
    }

    async function handleCrateSubmit(e) {
        e.preventDefault();
        const f = e.target;
        const data = {
            Customer: f.Customer.value,
            Qty: parseFloat(f.Qty.value) || 0,
            Price: parseFloat(f.Price.value) || 70,
            IsCashCollected: !!f.IsCashCollected?.checked
        };
        const ok = await sendAction(f.Kind.value === 'استرجاع' ? 'CRATE_RETURN' : 'CRATE_DELIVERY', data);
        if (ok) f.reset();
    }

    async function handleWbSubmit(e) {
        e.preventDefault();
        const f = e.target;
        const data = {
            Vehicle: f.Vehicle.value,
            DriverName: f.DriverName.value,
            Supplier: f.Supplier.value,
            Item: f.Item.value,
            GrossWeight: parseFloat(f.GrossWeight.value) || 0,
            TareWeight: parseFloat(f.TareWeight.value) || 0
        };
        const ok = await sendAction('WEIGHBRIDGE_TICKET', data);
        if (ok) f.reset();
    }

    // الحذف على الكمبيوتر بيطلب كلمة سر الحذف (نفس شرط شاشة الحذف هناك)، فبنسألها هنا
    // وبنبعتها مع الأمر؛ الكمبيوتر هو اللي يتحقق منها. السيرفر ما بيخزنهاش.
    // نافذة خيارات المرتجع: نفس InvoiceHasReturnDialog على الكمبيوتر (RTL، نفس النصوص، نفس تعطيل «حذف الاثنين»).
    // بترجّع: 'full' | 'both' | 'only' | null (إلغاء أو Escape أو ضغط برّه النافذة = null).
    function mizanReturnChoiceDialog(info) {
        return new Promise(function (resolve) {
            var done = false;
            function close(v) {
                if (done) return;
                done = true;
                document.removeEventListener('keydown', onKey);
                if (ov && ov.parentNode) ov.parentNode.removeChild(ov);
                resolve(v);
            }
            function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); close(null); } }

            var canBoth = info.canDeleteTogether !== false;
            var ov = document.createElement('div');
            ov.setAttribute('data-testid', 'return-choice-overlay');
            ov.style.cssText = 'position:fixed;inset:0;background:rgba(26,2,6,.55);display:flex;align-items:center;justify-content:center;z-index:99999;padding:16px;';

            var card = document.createElement('div');
            card.setAttribute('dir', 'rtl');
            card.setAttribute('data-testid', 'return-choice-card');
            card.style.cssText = 'background:#FFF9F6;border:2px solid #5A0817;border-radius:14px;max-width:560px;width:100%;box-shadow:0 18px 48px rgba(0,0,0,.35);font-family:"Segoe UI",Tahoma,Arial,sans-serif;color:#1E1E1E;overflow:hidden;';

            var head = document.createElement('div');
            head.style.cssText = 'background:#5A0817;color:#fff;padding:12px 16px;font-weight:700;font-size:15px;';
            head.textContent = (info.isPurchase ? 'فاتورة الشراء #' : 'فاتورة المبيعات #') + (info.invoiceNo || '') + ' عليها مرتجع';
            card.appendChild(head);

            var body = document.createElement('div');
            body.style.cssText = 'padding:14px 16px;font-size:13.5px;line-height:1.7;max-height:52vh;overflow:auto;';

            var intro = document.createElement('div');
            intro.style.cssText = 'font-weight:700;margin-bottom:8px;';
            intro.textContent = (info.isPurchase ? 'فاتورة الشراء #' : 'فاتورة المبيعات #') + (info.invoiceNo || '') + ' مرتبطة بالمرتجعات التالية:';
            body.appendChild(intro);

            (info.returns || []).forEach(function (x) {
                var row = document.createElement('div');
                row.style.cssText = 'margin:0 0 8px;padding:8px 10px;background:#FDF2F2;border:1px solid #E5C9C9;border-radius:8px;';
                row.textContent = '↩️ مرتجع #' + x.invoiceNo + ' — بقيمة ' + Number(x.totalAbs || 0).toFixed(2) + ' ج — بتاريخ ' + (x.date || '');
                if (x.hasDownstreamPayments) {
                    var d = document.createElement('div');
                    d.style.cssText = 'color:#B91C1C;font-weight:700;margin-top:4px;';
                    d.textContent = '⛔ ' + (x.downstreamDescription || 'عليه مستندات لاحقة') + ' — لا يمكن حذفه مع الفاتورة.';
                    row.appendChild(d);
                }
                if (x.dateLocked) {
                    var l = document.createElement('div');
                    l.style.cssText = 'color:#B45309;margin-top:4px;';
                    l.textContent = '⚠️ مسجل في يومية مجمدة ومغلقة محاسبياً.';
                    row.appendChild(l);
                }
                if (x.alsoOffsetsOtherInvoices) {
                    var o = document.createElement('div');
                    o.style.cssText = 'color:#0284C7;margin-top:4px;';
                    o.textContent = 'ℹ️ هذا المرتجع خصم أيضاً من فواتير أخرى غير هذه الفاتورة.';
                    row.appendChild(o);
                }
                body.appendChild(row);
            });

            var ask = document.createElement('div');
            ask.style.cssText = 'font-weight:700;margin:12px 0 6px;';
            ask.textContent = 'اختر ما تريد:';
            body.appendChild(ask);

            var opts = [
                ['full', '١) مرتجع كامل: يُلغى الحذف تماماً ولا يتغيّر شيء، وتُرجَّع الفاتورة كلها بمستند مرتجع جديد تصدره بنفسك — ما رُجّع فعلاً لا يُحسب مرتين.'],
                ['both', '٢) حذف الاثنين معاً: تختفي الفاتورة والمرتجع معاً، ويعود كل ما كتباه (القيود، الصناديق، الخزينة، الكميات) إلى ما كان.'],
                ['only', '٣) حذف الفاتورة فقط: تختفي الفاتورة ويبقى مستند المرتجع قائماً كما هو، وما رُجّع فعلاً يبقى محسوباً مرة واحدة لا مرتين.']
            ];
            opts.forEach(function (o) {
                var btn = document.createElement('button');
                btn.type = 'button';
                btn.setAttribute('data-choice', o[0]);
                btn.textContent = o[1];
                var disabled = o[0] === 'both' && !canBoth;
                btn.disabled = disabled;
                btn.style.cssText = 'display:block;width:100%;text-align:right;margin:0 0 8px;padding:10px 12px;border-radius:9px;font-size:13px;font-weight:600;cursor:' + (disabled ? 'not-allowed' : 'pointer') + ';'
                    + (disabled ? 'background:#EFE7E4;color:#8A7B78;border:1px solid #D9CFCB;' : 'background:#fff;color:#1E1E1E;border:1.5px solid #5A0817;');
                if (disabled) btn.title = 'لا يمكن حذف المرتجع مع الفاتورة لوجود مستندات لاحقة عليه (انظر الرسالة أعلاه).';
                if (!disabled) btn.onclick = function () { close(o[0]); };
                body.appendChild(btn);
            });
            card.appendChild(body);

            var foot = document.createElement('div');
            foot.style.cssText = 'padding:10px 16px 14px;text-align:left;border-top:1px solid #EAD9D4;';
            var cancel = document.createElement('button');
            cancel.type = 'button';
            cancel.setAttribute('data-choice', 'cancel');
            cancel.textContent = 'إلغاء';
            cancel.style.cssText = 'padding:9px 22px;border-radius:9px;border:1.5px solid #5A0817;background:#fff;color:#5A0817;font-weight:700;cursor:pointer;';
            cancel.onclick = function () { close(null); };
            foot.appendChild(cancel);
            card.appendChild(foot);

            ov.appendChild(card);
            ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(null); });
            document.addEventListener('keydown', onKey);
            document.body.appendChild(ov);
        });
    }

    async function deleteInvoiceAction(invNo) {
        var pwd = prompt('كلمة سر الحذف (نفس كلمة سر الحذف على الكمبيوتر):');
        if (pwd === null) return;
        if (!confirm('هل تريد حذف الفاتورة #' + invNo + '؟')) return;

        var r = await sendActionEx('DELETE_INVOICE', { InvoiceNo: invNo, deletePassword: pwd });
        var msg = (r && r.result && r.result.message) ? String(r.result.message) : '';
        if (!(msg.indexOf('[HAS_RETURNS]') === 0)) return;

        var info = null;
        try { info = JSON.parse(msg.substring('[HAS_RETURNS]'.length)); } catch (e) { return; }
        var choice = await mizanReturnChoiceDialog(info);
        if (!choice || choice === 'full') {
            if (choice === 'full') alert('تمام، مفيش حذف. لإرجاع الفاتورة بالكامل: سجّل مرتجعاً بنفس العميل والصنف والقيمة المتبقية — ما رُجّع فعلاً لا يُحسب مرتين.');
            return;
        }
        var returnChoice = choice === 'both' ? 'DeleteBoth' : 'DeleteInvoiceOnly';
        if (returnChoice === 'DeleteBoth' && info.canDeleteTogether === false) {
            toast('لا يمكن حذف المرتجع مع الفاتورة لوجود مستندات لاحقة عليه.', false);
            return;
        }
        await sendAction('DELETE_INVOICE', { InvoiceNo: invNo, deletePassword: pwd, returnChoice: returnChoice });
    }

    async function deleteColAction(colId, recNo) {
        if (!colId) { toast('السند ده مش موجود في بيانات الكمبيوتر المزامنة. اعمل مزامنة وحاول تاني.', false); return; }
        var pwd = prompt('كلمة سر الحذف لسند التحصيل #' + recNo + ':');
        if (pwd === null) return;
        if (confirm('هل تريد حذف سند التحصيل #' + recNo + '؟')) {
            await sendAction('DELETE_COLLECTION', { Id: colId, deletePassword: pwd });
        }
    }

    async function deleteExpAction(expId) {
        if (!expId) { toast('المصروف ده مش موجود في بيانات الكمبيوتر المزامنة. اعمل مزامنة وحاول تاني.', false); return; }
        var pwd = prompt('كلمة سر الحذف للمصروف:');
        if (pwd === null) return;
        if (confirm('هل تريد حذف هذا المصروف؟')) {
            await sendAction('DELETE_EXPENSE', { Id: expId, deletePassword: pwd });
        }
    }

    // ===== جداول: بحث + تصدير Excel + طباعة =====
    function bodyRows(t) { return Array.prototype.filter.call(t.querySelectorAll('tr'), function (tr) { return !tr.querySelector('th'); }); }
    function actionCols(t) {
        var idx = {};
        t.querySelectorAll('tr').forEach(function (tr) {
            Array.prototype.forEach.call(tr.children, function (c, i) {
                if (c.querySelector('button') || (c.tagName === 'TH' && c.textContent.trim() === 'إجراء')) idx[i] = 1;
            });
        });
        return idx;
    }
    function tableRowsText(t) {
        var idx = actionCols(t), out = [];
        t.querySelectorAll('tr').forEach(function (tr) {
            if (tr.style.display === 'none') return;
            var cells = [];
            Array.prototype.forEach.call(tr.children, function (c, i) {
                if (!idx[i]) cells.push(c.textContent.split(String.fromCharCode(10)).join(' ').trim());
            });
            if (cells.length) out.push(cells);
        });
        return out;
    }
    function csvCell(v) { return '"' + String(v).split('"').join('""') + '"'; }
    function exportCsv(tbls, name) {
        var NL = String.fromCharCode(10), lines = [];
        tbls.forEach(function (t, i) {
            if (i) lines.push('');
            tableRowsText(t).forEach(function (r) { lines.push(r.map(csvCell).join(',')); });
        });
        var blob = new Blob([String.fromCharCode(65279) + lines.join(NL)], { type: 'text/csv;charset=utf-8' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = name + '-' + TODAY_C + '.csv';
        document.body.appendChild(a); a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
    }
    function tableHtml(t) {
        var c = t.cloneNode(true), idx = actionCols(c);
        c.querySelectorAll('tr').forEach(function (tr) {
            if (tr.style.display === 'none') { tr.parentNode.removeChild(tr); return; }
            var cells = Array.prototype.slice.call(tr.children);
            for (var i = cells.length - 1; i >= 0; i--) { if (idx[i]) tr.removeChild(cells[i]); }
        });
        return '<table>' + c.innerHTML + '</table>';
    }
    // مقاس الورق: كل مستند بيطبع بمقاسه. الكمبيوتر بيحدد A4 أفقي لتقرير ربح الحمولات فقط
    // (LoadProfitWindow: Papers="A4L")، وباقي المستندات A5/A4 بالطول. فالأساسي هنا A4 بالطول.
    function openPrint(title, html, paper) {
        var pageSize = paper === 'A4L' ? 'A4 landscape' : (paper === 'A5' ? 'A5 portrait' : 'A4 portrait');
        var w = window.open('', '_blank');
        if (!w) { toast('اسمح بالنوافذ المنبثقة لإتمام الطباعة', false); return; }
        w.document.write('<!DOCTYPE html><html dir="rtl" lang="ar"><head><meta charset="UTF-8"><title>' + esc(title) + '</title><style>@page{size:' + pageSize + ';margin:10mm}body{font-family:Tahoma,Arial,sans-serif;padding:8px;color:#000}table{width:100%;border-collapse:collapse;margin:8px 0;table-layout:auto;font-size:10px}th,td{border:1px solid #444;padding:3px 5px;font-size:10px;text-align:right;vertical-align:top;word-break:normal;overflow-wrap:break-word}th{background:#eee}[dir="ltr"]{white-space:nowrap}.tile{display:inline-block;border:1px solid #444;padding:6px 10px;margin:3px;font-size:12px}.tile b{display:block;font-size:15px}button,.tb-tools,.act-row{display:none}</style></head><body><h2>' + esc(AGENCY_NAME) + '</h2><h3>' + esc(title) + '</h3><div style="font-size:11px;color:#555">التاريخ: <span dir="ltr">' + TODAY_C + '</span></div>' + html + '<p style="font-size:11px;color:#555;margin-top:20px">تم الإنشاء بواسطة منظومة ميزان</p></body></html>');
        w.document.close(); w.focus();
        // الأرقام والتواريخ في ورقة الطباعة: في RTL السالب كان يطلع بعد الرقم (-500 -> 500-)،
        // والتاريخ/الكود كان بيتقسم على سطرين (2026-12- / 11). الخلية اللي مافيهاش مسافة وجواها رقم
        // بتاخد اتجاه لاتيني ومنع تقطيع، فالرقم يطلع كامل بإشارته في سطر واحد.
        try {
            var cells = w.document.querySelectorAll('td,th,.tile b');
            for (var i = 0; i < cells.length; i++) {
                var t = (cells[i].textContent || '').trim();
                if (!t) continue;
                if (/^-?[0-9٠-٩][0-9٠-٩,.\s]*$/.test(t) || (!/\s/.test(t) && /[0-9٠-٩]/.test(t) && t.length <= 24)) {
                    cells[i].setAttribute('dir', 'ltr');
                    cells[i].style.whiteSpace = 'nowrap';
                }
            }
        } catch (e) { }
        setTimeout(function () { w.print(); }, 300);
    }
    function printOut(id, title) { openPrint(title, document.getElementById(id).innerHTML); }
    function shareWa(text) { window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank'); }
    function exportOut(id, name) { var ts = document.getElementById(id).querySelectorAll('table'); if (!ts.length) { toast('لا توجد جداول للتصدير', false); return; } exportCsv(Array.prototype.slice.call(ts), name); }

    function initTableTools() {
        document.querySelectorAll('.tab-content table').forEach(function (t) {
            if (t.closest('#tab-key') || t.closest('#tab-printer') || t.closest('#tab-day') || t.closest('#stOut') || t.querySelector('#debtBody') || t.querySelector('#creditBody') || t.querySelector('#logBody')) return;
            if (bodyRows(t).length < 6) return;
            var host = t.parentNode.classList.contains('tbl-wrap') ? t.parentNode : t;
            var bar = document.createElement('div'); bar.className = 'tb-tools';
            var inp = document.createElement('input'); inp.type = 'text'; inp.placeholder = '🔎 بحث في الجدول...';
            var bx = document.createElement('button'); bx.type = 'button'; bx.className = 'mini-btn'; bx.textContent = '⬇ Excel';
            var bp = document.createElement('button'); bp.type = 'button'; bp.className = 'mini-btn'; bp.textContent = '🖨️ PDF / طباعة';
            bar.appendChild(inp); bar.appendChild(bx); bar.appendChild(bp);
            host.parentNode.insertBefore(bar, host);
            inp.addEventListener('input', function () {
                var q = inp.value.trim().toLowerCase();
                bodyRows(t).forEach(function (tr) {
                    var ok = !q || tr.textContent.toLowerCase().indexOf(q) > -1;
                    tr.setAttribute('data-sh', ok ? '0' : '1');
                    tr.style.display = (!ok || tr.getAttribute('data-dh') === '1') ? 'none' : '';
                });
            });
            bx.addEventListener('click', function () { exportCsv([t], 'mizan'); });
            bp.addEventListener('click', function () { openPrint(document.getElementById('topTitle').textContent, tableHtml(t), t.getAttribute('data-paper')); });
        });
    }

    // ===== تحصيل سريع =====
    function quickCollect(btn) {
        switchTab('tab-col');
        var sel = document.getElementById('colCust'), amt = document.getElementById('colAmount'), c = btn.getAttribute('data-cust');
        if (sel) { for (var i = 0; i < sel.options.length; i++) { if (sel.options[i].value === c) { sel.selectedIndex = i; break; } } }
        if (amt) { amt.value = btn.getAttribute('data-amt'); amt.focus(); }
    }

    // ===== نافذة + تعديل فاتورة =====
    var editState = null;
    function openModal(html) {
        closeModal();
        var bg = document.createElement('div'); bg.className = 'modal-bg'; bg.id = 'modalBg';
        bg.innerHTML = '<div class="modal">' + html + '</div>';
        document.body.appendChild(bg); document.body.style.overflow = 'hidden';
    }
    function closeModal() { var bg = document.getElementById('modalBg'); if (bg) bg.remove(); document.body.style.overflow = ''; }
    function editInvoice(no) {
        if (!isPriv()) { toast('التعديل للمدير فقط', false); return; }
        // قاعدة صاحب العمل: التعديل من الويب للفواتير اللي فيها صنف مش متسعّر بس.
        // الحارس الحقيقي في السيرفر؛ ده نفس الحكم في الواجهة عشان الزرار ما يضلّلش.
        var _rows0 = SALES.filter(function (x) { return x.n === no; });
        var _anyUnpriced = _rows0.some(function (x) { return x.u === 1; });
        if (_rows0.length && !_anyUnpriced) { toast('الفاتورة كل أصنافها متسعّرة، تتعدل من الكمبيوتر بس.', false); return; }
        var rows = SALES.filter(function (x) { return x.n === no; });
        if (!rows.length) { toast('الفاتورة غير موجودة في البيانات المزامنة', false); return; }
        var paid = 0, rem = 0;
        rows.forEach(function (r) { paid += r.p; rem += r.r; });
        editState = { no: no, date: rows[0].d, auto: rem <= 0, rows: rows, total: 0 };
        var h = '<h3 style="margin-top:0;color:#5A0817">✏️ تعديل الفاتورة #' + esc(no) + '</h3>';

        // تاريخ الفاتورة كان بيتاخد من البيانات المزامنة بصمت ومش ظاهر للمستخدم، والتعديل بيعيد ترحيل
        // الفاتورة بنفس التاريخ. لو التاريخ ده يوم مقفول، الكمبيوتر بيرفض إعادة الترحيل بعد ما يكون
        // مسح الفاتورة القديمة. بقى التاريخ حقل ظاهر والمستخدم مسؤول عنه.
        // تعديل الفاتورة بيحفظ على تاريخها الأصلي وورديتها الأصلية على الكمبيوتر (نفس شاشة التعديل هناك)،
        // فالتاريخ معروض للعلم ومش قابل للتغيير هنا بدل ما المستخدم يفتكره بيتحفظ.
        h += '<label>تاريخ الفاتورة (الأصلي — التعديل بيحفظ عليه)</label><input type="date" id="edDate" value="' + esc(String(rows[0].d || TODAY_C).slice(0, 10)) + '" disabled>';
        h += '<label>العميل</label><select id="edCust">';
        var names = ['عميل نقدي'];
        CUSTS.forEach(function (c) { if (names.indexOf(c.n) < 0) names.push(c.n); });
        if (names.indexOf(rows[0].c) < 0) names.push(rows[0].c);
        names.forEach(function (n) { h += '<option value="' + esc(n) + '"' + (n === rows[0].c ? ' selected' : '') + '>' + esc(n) + '</option>'; });
        h += '</select>';
        rows.forEach(function (r, i) {
            h += '<div class="line-box"><b>' + esc(r.i) + '</b><div class="grid-2"><div><label>العدد</label><input type="number" id="edQ' + i + '" value="' + r.q + '" oninput="calcEdit()"></div><div><label>الوزن</label><input type="number" id="edW' + i + '" value="' + r.w + '" step="0.1" oninput="calcEdit()"></div></div><div class="grid-2"><div><label>السعر</label><input type="number" id="edP' + i + '" value="' + r.pr + '" step="0.5" oninput="calcEdit()"></div><div><label>الخصم</label><input type="number" id="edD' + i + '" value="' + r.ds + '" oninput="calcEdit()"></div></div><div>قيمة البند: <b id="edV' + i + '"></b></div></div>';
        });
        var pays = ['نقدي (كاش)', 'آجل على الحساب', 'إنستاباي (InstaPay)', 'فودافون كاش / محفظة'];
        if (rows[0].pm && pays.indexOf(rows[0].pm) < 0) pays.push(rows[0].pm);
        h += '<label>طريقة السداد</label><select id="edPay">';
        pays.forEach(function (m) { h += '<option value="' + esc(m) + '"' + (m === rows[0].pm ? ' selected' : '') + '>' + esc(m) + '</option>'; });
        h += '</select><label>المدفوع (جنيه)</label><input type="number" id="edPaid" value="' + paid + '" oninput="editState.auto=false;calcEdit()">';
        h += '<div class="card" style="margin-top:10px">الإجمالي: <b id="edTotal"></b> — المتبقي: <b id="edRem"></b></div>';
        h += '<div class="act-row"><button type="button" class="submit-btn" onclick="saveEdit()">💾 حفظ التعديل</button><button type="button" class="submit-btn" style="background:#666" onclick="closeModal()">إلغاء</button></div>';
        h += '<p class="note">التعديل يستبدل الفاتورة القديمة بنفس رقمها ولا يضيف فاتورة جديدة.</p>';
        openModal(h); calcEdit();
    }
    function edNum(id) { return parseFloat(document.getElementById(id).value) || 0; }
    function calcEdit() {
        var total = 0;
        editState.rows.forEach(function (r, i) {
            var q = edNum('edQ' + i), w = edNum('edW' + i), p = edNum('edP' + i), d = edNum('edD' + i);
            var v = Math.max(0, (w > 0 ? w : q) * p - d);
            r._v = v; total += v;
            document.getElementById('edV' + i).textContent = fmt(Math.round(v)) + ' ج';
        });
        var pe = document.getElementById('edPaid');
        if (editState.auto) pe.value = Math.round(total);
        var paid = parseFloat(pe.value) || 0;
        editState.total = total;
        document.getElementById('edTotal').textContent = fmt(Math.round(total)) + ' ج';
        document.getElementById('edRem').textContent = fmt(Math.round(Math.max(0, total - paid))) + ' ج';
    }
    async function saveEdit() {
        calcEdit();
        var paid = edNum('edPaid'), total = editState.total;
        if (paid > total + 0.001) { toast('المدفوع أكبر من إجمالي الفاتورة', false); return; }
        var items = editState.rows.map(function (r, i) {
            return { Item: r.i, Supplier: r.su || 'عام', LoadKey: r.lk || '', Qty: edNum('edQ' + i), Weight: edNum('edW' + i), Price: edNum('edP' + i), Discount: edNum('edD' + i), Value: r._v };
        });
        var editDate = (document.getElementById('edDate') || {}).value || editState.date || TODAY_C;
        editDate = String(editDate).trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(editDate)) { toast('تاريخ الفاتورة غير صالح', false); return; }
        var data = { InvoiceNo: editState.no, Date: editDate, Customer: document.getElementById('edCust').value, PaymentMethod: document.getElementById('edPay').value, PaidAmount: paid, RemainingAmount: Math.max(0, total - paid), Items: items };
        if (!confirm('تأكيد تعديل الفاتورة #' + editState.no + '؟')) return;
        var ok = await sendAction('EDIT_INVOICE', data);
        if (ok) closeModal();
    }

    // ===== تصفية سيارات الأمانة =====
    function loadSales(l) {
        var t = 0, seen = {}, cnt = 0;
        SALES.forEach(function (s) {
            var m = s.lk ? s.lk === l.k : (s.su === l.s && s.ve === l.ve);
            if (m) { t += s.v; if (!seen[s.n]) { seen[s.n] = 1; cnt++; } }
        });
        return { total: t, count: cnt };
    }
    function loadFigures(l, damage) {
        var ls = loadSales(l);
        var comm = l.ct === 'percent' ? ls.total * l.cm / 100 : l.cm;
        var fr = l.ft === 'percent' ? ls.total * l.f / 100 : l.f;
        return { total: ls.total, count: ls.count, comm: comm, freight: fr, damage: damage || 0, net: ls.total - comm - fr - (damage || 0) };
    }
    function currentLoad() {
        var sel = document.getElementById('settleLoadSelect');
        if (!sel || sel.selectedIndex < 1) return null;
        return LOADS[sel.selectedIndex - 1] || null;
    }
    function settleHtml(l, f) {
        var rate = l.ct === 'percent' ? (l.cm + '%') : 'مبلغ ثابت';
        return '<div>المورد: <b>' + esc(l.s) + '</b> — السيارة: <b>' + esc(l.ve) + '</b> — ' + esc(l.i) + '</div>' +
            '<div>عدد الفواتير: <b>' + f.count + '</b></div>' +
            '<div>إجمالي المبيعات: <b>' + fmt(Math.round(f.total)) + ' ج</b></div>' +
            '<div>العمولة (' + rate + '): <b>' + fmt(Math.round(f.comm)) + ' ج</b></div>' +
            '<div>النولون: <b>' + fmt(Math.round(f.freight)) + ' ج</b></div>' +
            '<div>الهالك / التالف: <b>' + fmt(Math.round(f.damage)) + ' ج</b></div>' +
            '<div style="margin-top:6px;font-size:16px">صافي المورد: <b style="color:' + (f.net < 0 ? '#DC2626' : '#0D7857') + '">' + fmt(Math.round(f.net)) + ' ج</b></div>' +
            (f.total <= 0 ? '<div style="color:#B45309;margin-top:6px">⚠️ لا توجد مبيعات مسجلة لهذه السيارة في البيانات المزامنة.</div>' : '') +
            '<div style="color:#B45309;margin-top:8px;font-size:13px">الأرقام دي <b>تقديرية</b> من بيانات السيرفر. الرقم النهائي بيتحسب على الكمبيوتر وقت الترحيل من مبيعاته وتوالفه وسلفه، وممكن يختلف لو فيه حركة اتسجلت بعد آخر مزامنة. الفرق بيتسجل في سجل التدقيق على الكمبيوتر.</div>';
    }
    function updateSettlePreview() {
        var box = document.getElementById('settlePreviewBox'), l = currentLoad();
        if (!l) { box.style.display = 'none'; return; }
        box.style.display = 'block';
        box.innerHTML = settleHtml(l, loadFigures(l, edNumSafe('settleDamage')));
    }
    function edNumSafe(id) { var e = document.getElementById(id); return e ? (parseFloat(e.value) || 0) : 0; }
    async function submitSettle() {
        var l = currentLoad();
        if (!l) { toast('اختر السيارة أولاً', false); return; }
        var dmg = edNumSafe('settleDamage'), f = loadFigures(l, dmg);
        if (f.total <= 0 && !confirm('لا توجد مبيعات لهذه السيارة. هل تريد المتابعة؟')) return;
        if (f.net < 0 && !confirm('صافي المورد بالسالب (المورد مدين للوكالة). هل تريد المتابعة؟')) return;
        if (!confirm('تأكيد تصفية سيارة ' + l.ve + ' للمورد ' + l.s + ' بصافي تقديري ' + fmt(Math.round(f.net)) + ' ج؟\\n\\nالرقم النهائي بيتحسب على الكمبيوتر وقت الترحيل، وصافي المستحق بيتصرف من الخزينة وتتأرشف السيارة.')) return;
        await sendAction('SETTLE_VEHICLE', { LoadKey: l.k, Supplier: l.s, Vehicle: l.ve, TotalSales: f.total, CommissionRate: l.cm, CommissionType: l.ct, CommissionAmount: f.comm, Freight: f.freight, Damage: dmg, NetDue: f.net, confirmDeficit: f.net <= 0, Notes: document.getElementById('settleNotes').value });
    }
    function printSettle() {
        var l = currentLoad();
        if (!l) { toast('اختر السيارة أولاً', false); return; }
        openPrint('كشف تصفية سيارة أمانة', '<div style="line-height:2">' + settleHtml(l, loadFigures(l, edNumSafe('settleDamage'))) + '</div>');
    }

    // ===== كشوف الحساب =====
    var stText = '';
    function htmlTable(headers, rows) {
        var h = '<div class="tbl-wrap"><table><thead><tr>' + headers.map(function (x) { return '<th>' + x + '</th>'; }).join('') + '</tr></thead><tbody>';
        rows.forEach(function (r) { h += '<tr>' + r.map(function (c) { return '<td>' + c + '</td>'; }).join('') + '</tr>'; });
        return h + '</tbody></table></div>';
    }
    // ===== القوايم المنسدلة للأطراف: لقطة السحابة أولاً، والكمبيوتر بديل لما اللقطة تبقى فاضية =====
    function refreshPartySelects() {
        var add = function (sel, list, withBalance) {
            if (!sel) return 0;
            var have = {};
            Array.prototype.forEach.call(sel.options, function (o) { have[o.value] = 1; });
            var added = 0;
            (list || []).forEach(function (x) {
                var n = String((x && (x.n || x.name || x.Name)) || '').trim();
                if (!n || have[n]) return;
                have[n] = 1;
                var o = document.createElement('option');
                o.value = n;
                o.textContent = withBalance ? (n + ' (مديونية: ' + Number((x && (x.b || x.balance)) || 0).toLocaleString() + ' ج)') : n;
                sel.appendChild(o);
                added++;
            });
            return added;
        };
        var a = add(document.getElementById('posCustSelect'), CUSTS, true);
        var b = add(document.getElementById('colCust'), CUSTS, true);
        if (typeof fillStParties === 'function') { try { fillStParties(); } catch (e) {} }
        return a + b;
    }
    // اللقطة فاضية (رفع ناقص من الكمبيوتر): بنجيب الأطراف من الكمبيوتر نفسه لو متصل، عشان الشاشة تفضل شغالة.
    async function fillPartiesFromDesktop() {
        if (!HAS_SESSION || !currentUser || !currentUser.token) return 0;
        if (CUSTS.length || SUPPS.length) return 0;
        var get = async function (action) {
            var r = await postAction({ agency_key: AGENCY_KEY, action_type: action, user_name: currentUser.full_name, data: {}, client_id: 'WEB-PARTYFILL-' + action, token: currentUser.token });
            var d = r && r.json && r.json.success === true ? (r.json.data || []) : [];
            if (!Array.isArray(d)) d = d.rows || d.items || [];
            return d;
        };
        var cust = [], supp = [];
        try { cust = await get('MASTER_PARTY_LIST_CUSTOMER'); } catch (e) { cust = []; }
        try { supp = await get('MASTER_PARTY_LIST_SUPPLIER'); } catch (e) { supp = []; }
        var push = function (target, arr) {
            (arr || []).forEach(function (x) { var n = String((x && (x.name || x.Name)) || '').trim(); if (n && !target.some(function (y) { return y.n === n; })) target.push({ n: n, b: 0, cm: 5 }); });
        };
        push(CUSTS, cust); push(SUPPS, supp);
        var added = refreshPartySelects();
        var note = document.getElementById('partiesNote');
        if (note && (cust.length || supp.length)) {
            note.className = 'note';
            note.style.display = 'block';
            note.textContent = 'القوايم اتجابت من الكمبيوتر دلوقتي (' + cust.length + ' عميل / ' + supp.length + ' مورد). اللقطة السحابية نفسها لسه فاضية — اعمل «مزامنة فورية» من الكمبيوتر عشان تثبت.';
        }
        return added;
    }
    function fillStParties() {
        var sel = document.getElementById('stName'), t = document.getElementById('stType');
        if (!sel || !t) return;
        var arr = t.value === 'c' ? CUSTS : SUPPS;
        sel.innerHTML = arr.map(function (x) { return '<option value="' + esc(x.n) + '">' + esc(x.n) + '</option>'; }).join('');
    }
    function openStatement(type, name) {
        switchTab('tab-statement');
        document.getElementById('stType').value = type; fillStParties();
        document.getElementById('stName').value = name;
        // الرسمي أولاً (لو الكمبيوتر متصل)، وكشف آخر مزامنة تحته دايماً.
        try { renderStatement(); } catch (e) {}
        if (currentUser && currentUser.ops_token) { try { loadStatement(); } catch (e) {} }
    }
    function tile(label, val, red) { return '<div class="tile' + (red ? ' red' : '') + '"><span>' + label + '</span><b>' + val + '</b></div>'; }
    function stPeriod(kind) {
    var from = document.getElementById('stFrom'), to = document.getElementById('stTo');
    if (!from || !to) return;
    var d = new Date();
    var iso = function (x) { return x.toISOString().slice(0, 10); };
    if (kind === 1) { from.value = iso(d); to.value = iso(d); }
    else if (kind === 2) { from.value = iso(new Date(d.getFullYear(), d.getMonth(), 1)); to.value = iso(d); }
    else { from.value = ''; to.value = ''; }
    renderStatement();
}

function stInRange(day) {
    var f = document.getElementById('stFrom'), t = document.getElementById('stTo');
    var from = (f && f.value) || '', to = (t && t.value) || '';
    var d = String(day || '').slice(0, 10);
    if (!d) return true;
    if (from && d < from) return false;
    if (to && d > to) return false;
    return true;
}

function renderStatement() {
        var type = document.getElementById('stType').value, name = document.getElementById('stName').value, out = document.getElementById('stOut');
        if (!name) { out.innerHTML = '<div class="empty">اختر الاسم أولاً.</div>'; return; }
        var html = '', NL = String.fromCharCode(10);
        if (type === 'c') {
            var inv = {}, order = [];
            SALES.forEach(function (s) {
                if (s.c !== name) return;
                if (!inv[s.n]) { inv[s.n] = { n: s.n, d: s.d, v: 0, p: 0, r: 0 }; order.push(s.n); }
                inv[s.n].v += s.v; inv[s.n].p += s.p; inv[s.n].r += s.r;
            });
            var list = order.map(function (k) { return inv[k]; }).sort(function (a, b) { return a.d < b.d ? 1 : -1; }).filter(function (x) { return stInRange(x.d); });
            var cols = COLS.filter(function (c) { return c.c === name; }).sort(function (a, b) { return a.d < b.d ? 1 : -1; }).filter(function (c) { return stInRange(c.d); });
            var tv = 0, tp = 0, tr = 0, tc = 0, bal = 0;
            list.forEach(function (x) { tv += x.v; tp += x.p; tr += x.r; });
            cols.forEach(function (c) { tc += c.a; });
            CUSTS.forEach(function (c) { if (c.n === name) bal = c.b; });
            html = '<div class="form-card" id="stCard"><h3 style="margin-top:0;color:#5A0817">كشف حساب العميل: ' + esc(name) + '</h3><div class="note">' + esc(AGENCY_NAME) + ' — بتاريخ ' + TODAY_C + '</div><div class="tiles">' +
                tile('إجمالي المبيعات', fmt(tv) + ' ج') + tile('مدفوع عند البيع', fmt(tp) + ' ج') + tile('آجل', fmt(tr) + ' ج', 1) + tile('سندات التحصيل', fmt(tc) + ' ج') + tile('الرصيد الحالي', fmt(bal) + ' ج', bal > 0) + '</div>' +
                '<h4 class="sec">الفواتير</h4>' + (list.length ? htmlTable(['الفاتورة', 'التاريخ', 'الإجمالي', 'المدفوع', 'المتبقي'], list.map(function (x) { return [esc(x.n), esc(x.d), fmt(x.v), fmt(x.p), fmt(x.r)]; })) : '<div class="empty">لا توجد فواتير في البيانات المزامنة.</div>') +
                '<h4 class="sec">سندات التحصيل</h4>' + (cols.length ? htmlTable(['السند', 'التاريخ', 'المبلغ', 'الطريقة'], cols.map(function (c) { return [esc(c.n), esc(c.d), fmt(c.a), esc(c.m)]; })) : '<div class="empty">لا توجد سندات.</div>') +
                '<p class="note">الرصيد الحالي كما وصل من برنامج الكمبيوتر، والفواتير والسندات هي آخر ما تمت مزامنته.</p></div>';
            stText = 'كشف حساب العميل ' + name + ' - ' + AGENCY_NAME + NL + 'إجمالي المبيعات: ' + fmt(tv) + ' ج' + NL + 'سندات التحصيل: ' + fmt(tc) + ' ج' + NL + 'الرصيد الحالي: ' + fmt(bal) + ' ج';
        } else {
            var mine = LOADS.filter(function (l) { return l.s === name; }), gt = 0, gc = 0, gf = 0, rows = [];
            mine.forEach(function (l) {
                var f = loadFigures(l, 0);
                gt += f.total; gc += f.comm; gf += f.freight;
                rows.push([esc(l.d), esc(l.ve), esc(l.i), fmt(Math.round(f.total)), fmt(Math.round(f.comm)), fmt(Math.round(f.freight)), fmt(Math.round(f.net))]);
            });
            var pv = 0, pp = 0, prow = [];
            PURS.forEach(function (p) { if (p.s === name) { pv += p.v; pp += p.p; prow.push([esc(p.d), esc(p.i), fmt(p.v), fmt(p.p), fmt(Math.max(0, p.v - p.p))]); } });
            var net = gt - gc - gf;
            html = '<div class="form-card" id="stCard"><h3 style="margin-top:0;color:#5A0817">كشف حساب المورد: ' + esc(name) + '</h3><div class="note">' + esc(AGENCY_NAME) + ' — بتاريخ ' + TODAY_C + '</div><div class="tiles">' +
                tile('عدد السيارات', mine.length) + tile('إجمالي المبيعات', fmt(Math.round(gt)) + ' ج') + tile('العمولة', fmt(Math.round(gc)) + ' ج') + tile('النولون', fmt(Math.round(gf)) + ' ج') + tile('الصافي التقديري', fmt(Math.round(net)) + ' ج') + tile('مشتريات من المورد', fmt(pv) + ' ج') + '</div>' +
                '<h4 class="sec">السيارات</h4>' + (rows.length ? htmlTable(['التاريخ', 'السيارة', 'الصنف', 'المبيعات', 'العمولة', 'النولون', 'الصافي'], rows) : '<div class="empty">لا توجد سيارات لهذا المورد.</div>') +
                (prow.length ? '<h4 class="sec">فواتير المشتريات</h4>' + htmlTable(['التاريخ', 'الصنف', 'القيمة', 'المدفوع', 'المتبقي'], prow) : '') +
                '<p class="note">الصافي تقديري قبل الهالك وأي تصفيات سابقة. استخدم شاشة التصفية للإقفال.</p></div>';
            stText = 'كشف حساب المورد ' + name + ' - ' + AGENCY_NAME + NL + 'عدد السيارات: ' + mine.length + NL + 'إجمالي المبيعات: ' + fmt(Math.round(gt)) + ' ج' + NL + 'العمولة: ' + fmt(Math.round(gc)) + ' ج' + NL + 'النولون: ' + fmt(Math.round(gf)) + ' ج' + NL + 'الصافي التقديري: ' + fmt(Math.round(net)) + ' ج';
        }
        html += '<div class="act-row"><button type="button" class="submit-btn" onclick="printOut(\\'stCard\\', \\'كشف حساب\\')">🖨️ طباعة / PDF</button><button type="button" class="submit-btn" style="background:#128C7E" onclick="shareWa(stText)">📲 مشاركة واتساب</button><button type="button" class="submit-btn" style="background:#2A040B" onclick="exportOut(\\'stCard\\', \\'kashf\\')">⬇ Excel</button></div>';
        out.innerHTML = html;
    }

    // ===== إضافة عميل / مورد =====
    // ===== مركز الطباعة والتصدير =====
    var PD_SPECS = {
        sales: {
            title: 'سجل المبيعات',
            heads: ['رقم الفاتورة', 'التاريخ', 'العميل', 'الصنف', 'المورد', 'الفرز', 'العدد', 'الوزن', 'السعر', 'الإجمالي', 'المدفوع', 'المتبقي (آجل)', 'طريقة الدفع', 'المحاسب'],
            rows: function (from, to) {
                return SALES.filter(function (x) { return (!from || x.d >= from) && (!to || x.d <= to); }).map(function (x) {
                    return [x.n, x.d, x.c, x.i, x.su, x.gr, fmt0(x.q), (Number(x.w) || 0).toFixed(1), fmt(x.pr), fmt(x.v), fmt(x.p), fmt(x.r), x.pm, x.by];
                });
            }
        },
        collections: {
            title: 'سندات التحصيل',
            heads: ['رقم السند', 'التاريخ', 'العميل', 'المبلغ المحصل', 'طريقة الدفع'],
            rows: function (from, to) {
                return COLS.filter(function (x) { return (!from || x.d >= from) && (!to || x.d <= to); }).map(function (x) {
                    return [x.n, x.d, x.c, fmt(x.a), x.m];
                });
            }
        },
        expenses: {
            title: 'المصروفات',
            heads: ['التاريخ', 'المبلغ'],
            rows: function (from, to) {
                return EXPS.filter(function (x) { return (!from || x.d >= from) && (!to || x.d <= to); }).map(function (x) {
                    return [x.d, fmt(x.a)];
                });
            }
        },
        pending: {
            title: 'الفواتير الآجلة',
            heads: ['الفاتورة', 'التاريخ', 'العميل', 'المتبقي'],
            rows: function () {
                return PENDING.map(function (p) { return [p.invoiceNo, p.date, p.customer, fmt(p.remaining)]; });
            }
        },
        stock: {
            title: 'بضاعة الأرضية',
            heads: ['الصنف', 'السيارة', 'المورد', 'باقي عدد', 'باقي وزن'],
            rows: function () {
                return STOCK.map(function (s) { return [s.item, s.vehicle, s.supplier, fmt0(s.qty), (Number(s.weight) || 0).toFixed(1)]; });
            }
        }
    };

    function pdRender() {
        var kind = (document.getElementById('pdDoc') || {}).value || 'sales';
        var from = (document.getElementById('pdFrom') || {}).value || '';
        var to = (document.getElementById('pdTo') || {}).value || '';
        var spec = PD_SPECS[kind];
        var area = document.getElementById('pdArea');
        if (!spec || !area) return;
        var rows = spec.rows(from, to);
        var html = '<div class="tbl-wrap"><table id="pdTable" style="min-width:' + (spec.heads.length > 6 ? '860px' : '520px') + '">'
            + '<thead><tr>' + spec.heads.map(function (h) { return '<th>' + esc(h) + '</th>'; }).join('') + '</tr></thead><tbody>'
            + rows.map(function (r) { return '<tr>' + r.map(function (v) { return '<td>' + esc(v == null ? '' : v) + '</td>'; }).join('') + '</tr>'; }).join('')
            + '</tbody></table></div>';
        if (!rows.length) html = '<div class="empty">مفيش صفوف في الفترة المحددة.</div>';
        area.innerHTML = html;
        var cnt = document.getElementById('pdCount');
        if (cnt) cnt.textContent = rows.length + ' صف — ' + spec.title;
    }

    function pdPrint() {
        var kind = (document.getElementById('pdDoc') || {}).value || 'sales';
        var spec = PD_SPECS[kind];
        var table = document.getElementById('pdTable');
        if (!spec || !table) { toast('مفيش مستند معروض', false); return; }
        var size = (document.getElementById('pdSize') || {}).value || 'A4';
        // openPrint بتاخد مقاس الورق بكودها (A4/A5/A4L). الرول الحراري 80mm مالوش مقاس ورقة
        // في المتصفح، فبيتطبع A5 مع تنبيه إن الإيصال الحراري ليه زرّه في إعدادات الطابعة.
        if (size === '80mm') toast('المستند الكامل بيتطبع A5؛ الإيصال الحراري 80mm من زر «تجربة الطباعة» في إعدادات الطابعة.', true);
        openPrint(spec.title, table.outerHTML, size === 'A5' || size === '80mm' ? 'A5' : 'A4');
    }

    function pdExport() {
        var kind = (document.getElementById('pdDoc') || {}).value || 'sales';
        var spec = PD_SPECS[kind];
        if (!spec || !document.getElementById('pdTable')) { toast('مفيش مستند معروض', false); return; }
        exportTableCsv('pdTable', spec.title);
    }

    // ===== المستخدمون والصلاحيات: نفس أعمدة UsersWindow =====
    var USERS = [];
    function userSay(msg, ok) {
        var el = document.getElementById('usersState');
        if (!el) return;
        el.style.color = ok === false ? '#B91C1C' : '#0D7857';
        el.textContent = msg;
    }

    async function usersLoad() {
        userSay('بيتم قراءة المستخدمين من الكمبيوتر…');
        var body = document.getElementById('usersBody');
        if (body) body.innerHTML = '';
        var d = await mstQuery('USERS_LIST', {});
        if (!Array.isArray(d)) { userSay('مش قادر أقرأ المستخدمين من الكمبيوتر (شاشة المستخدمين للمدير العام بس).', false); return; }
        USERS = d;
        var html = '<div class="tbl-wrap"><table style="min-width:820px"><thead><tr><th>الحالة</th><th>اسم الدخول</th><th>الاسم بالكامل</th><th>المسمى الوظيفي</th><th>الدور</th><th>الصلاحيات الممنوحة</th><th>إجراء</th></tr></thead><tbody>';
        d.forEach(function (u) {
            var id = Number(u.id || 0);
            html += '<tr>'
                + '<td>' + (u.isActive ? '🟢 نشط' : '⚪ موقوف') + '</td>'
                + '<td><b>' + esc(u.username || '') + '</b></td>'
                + '<td>' + esc(u.fullName || '') + '</td>'
                + '<td>' + esc(u.jobTitle || '') + '</td>'
                + '<td>' + (String(u.role || '') === 'admin' ? '👑 مدير عام' : 'محاسب') + '</td>'
                + '<td style="font-size:11.5px;max-width:280px">' + esc(String(u.permissions || '') === 'ALL' ? 'كل الصلاحيات' : String(u.permissions || '—')) + '</td>'
                + '<td style="white-space:nowrap">'
                + '<button type="button" class="mini-btn" onclick="userFill(' + id + ')">✏️</button> '
                + '<button type="button" class="mini-btn" data-write="user.setActive" onclick="userToggle(' + id + ',' + (u.isActive ? 'false' : 'true') + ')">' + (u.isActive ? '⏸️' : '▶️') + '</button> '
                + '<button type="button" class="mini-btn red" data-write="user.delete" onclick="userDelete(' + id + ')">🗑️</button>'
                + '</td></tr>';
        });
        html += '</tbody></table></div>';
        if (body) body.innerHTML = html;
        applyWriteGate();
        userSay(d.length + ' مستخدم — التعديل بيتنفّذ على الكمبيوتر.', true);
    }

    function userFill(id) {
        var u = USERS.filter(function (x) { return Number(x.id) === id; })[0];
        if (!u) return;
        var f = document.querySelector('#tab-settings form');
        if (!f) return;
        f.id.value = u.id; f.username.value = u.username || ''; f.fullName.value = u.fullName || '';
        f.jobTitle.value = u.jobTitle || ''; f.role.value = String(u.role || '') === 'admin' ? 'admin' : 'محاسب';
        f.isActive.checked = !!u.isActive; f.password.value = '';
        document.getElementById('userFormTitle').textContent = '✏️ تعديل المستخدم: ' + (u.fullName || u.username);
        document.getElementById('userCancel').style.display = 'inline-block';
    }

    function userReset() {
        var f = document.querySelector('#tab-settings form');
        if (!f) return;
        f.reset(); f.id.value = '0';
        document.getElementById('userFormTitle').textContent = '➕ مستخدم جديد';
        document.getElementById('userCancel').style.display = 'none';
    }

    async function userSave(e) {
        e.preventDefault();
        if (!writeOpen('user.save')) { toast(WRITE_LOCKED_MSG, false); return; }
        var f = e.target;
        var ok = await sendAction('USER_SAVE', {
            id: Number(f.id.value) || 0,
            username: f.username.value.trim(),
            fullName: f.fullName.value.trim(),
            password: f.password.value,
            jobTitle: f.jobTitle.value.trim(),
            role: f.role.value,
            isActive: f.isActive.checked,
        });
        if (ok) { userReset(); usersLoad(); }
    }

    async function userToggle(id, active) {
        if (!writeOpen('user.setActive')) { toast(WRITE_LOCKED_MSG, false); return; }
        var ok = await sendAction('USER_SET_ACTIVE', { id: id, isActive: active });
        if (ok) usersLoad();
    }

    async function userDelete(id) {
        if (!writeOpen('user.delete')) { toast(WRITE_LOCKED_MSG, false); return; }
        var pw = prompt('كلمة سر الحذف (نفس كلمة سر الكمبيوتر):');
        if (!pw) { toast('كلمة سر الحذف مطلوبة', false); return; }
        if (!confirm('حذف المستخدم ده؟')) return;
        var ok = await sendAction('USER_DELETE', { id: id, deletePassword: pw });
        if (ok) usersLoad();
    }

    // ===== الإقفال: اليومية والشهر والسنة (نفس أوامر الكمبيوتر) =====
    async function fiscalLoadYears() {
        var d = await mstQuery('FISCAL_YEARS', {});
        var years = (d && Array.isArray(d.years)) ? d.years : [];
        if (!years.length) {
            var now = new Date().getFullYear();
            years = [now, now - 1, now - 2];
        }
        ['fcMonthYear', 'fcYear'].forEach(function (id) {
            var el = document.getElementById(id);
            if (!el) return;
            el.innerHTML = years.map(function (y) { return '<option value="' + y + '">' + y + '</option>'; }).join('');
        });
        var m = document.getElementById('fcMonth');
        if (m && d && d.lastMonth) m.value = String(d.lastMonth);
    }

    async function fiscalDayClose() {
        if (!writeOpen('day.close')) { toast(WRITE_LOCKED_MSG, false); return; }
        if (!confirm('تجميد وإنهاء اليومية وبدء يومية جديدة؟')) return;
        await sendAction('DAY_CLOSE', {});
    }

    async function fiscalDayReopen() {
        if (!writeOpen('day.reopen')) { toast(WRITE_LOCKED_MSG, false); return; }
        var d = (document.getElementById('fcReopenDate') || {}).value || '';
        if (!d) { toast('اختار التاريخ', false); return; }
        if (!confirm('إلغاء تجميد يومية ' + d + '؟')) return;
        await sendAction('DAY_REOPEN', { date: d });
    }

    async function fiscalCloseMonth() {
        if (!writeOpen('fiscal.closeMonth')) { toast(WRITE_LOCKED_MSG, false); return; }
        var y = Number((document.getElementById('fcMonthYear') || {}).value) || 0;
        var m = Number((document.getElementById('fcMonth') || {}).value) || 0;
        if (!y || !m) { toast('اختار السنة والشهر', false); return; }
        if (!confirm('اعتماد وإقفال شهر ' + m + '/' + y + ' وتجميد أيامه؟')) return;
        await sendAction('FISCAL_CLOSE_MONTH', { year: y, month: m });
    }

    async function fiscalCloseYear() {
        if (!writeOpen('fiscal.closeYear')) { toast(WRITE_LOCKED_MSG, false); return; }
        var y = Number((document.getElementById('fcYear') || {}).value) || 0;
        if (!y) { toast('اختار السنة', false); return; }
        var rollover = !!((document.getElementById('fcRollover') || {}).checked);
        var opening = !!((document.getElementById('fcGenerateOpening') || {}).checked);
        var noBackup = !!((document.getElementById('fcNoBackup') || {}).checked);
        if (!confirm('تنفيذ الإقفال السنوي لسنة ' + y + '؟\\nترحيل الأرصدة: ' + (rollover ? 'نعم' : 'لا') + '\\nتوليد الأرصدة الافتتاحية: ' + (opening ? 'نعم' : 'لا'))) return;
        await sendAction('FISCAL_CLOSE_YEAR', { year: y, rolloverBalances: rollover, generateOpening: opening, continueWithoutBackup: noBackup });
    }

    async function fiscalReopen() {
        if (!writeOpen('fiscal.reopen')) { toast(WRITE_LOCKED_MSG, false); return; }
        var id = Number((document.getElementById('fcReopenId') || {}).value) || 0;
        if (!id) { toast('اكتب رقم فترة الإقفال', false); return; }
        if (!confirm('فك إقفال الفترة رقم ' + id + '؟')) return;
        await sendAction('FISCAL_REOPEN', { recordId: id });
    }

    // ===== حركة الدرج: نفس أمر الكمبيوتر cash.inject =====
    async function cashInjectSubmit(e) {
        e.preventDefault();
        if (!writeOpen('cash.inject')) { toast(WRITE_LOCKED_MSG, false); return; }
        var f = e.target;
        var amount = parseFloat(f.amount.value) || 0;
        if (!(amount > 0)) { toast('اكتب مبلغ أكبر من صفر', false); return; }
        if (!confirm((f.type.value === 'حقن' ? 'حقن ' : 'سحب ') + fmt(amount) + ' ج من/إلى الدرج؟')) return;
        var ok = await sendAction('CASH_INJECT', { type: f.type.value, amount: amount, reason: f.reason.value.trim(), date: f.date.value });
        if (ok) { f.reset(); toast('اتسجلت الحركة على الكمبيوتر — اضغط تحديث الصفحة لعرضها', true); }
    }

    // ===== سيارات الأمانة (VehicleSupplyWindow): حذف وتصفية =====
    function vehNotOnWeb(label) {
        toast('«' + label + '» بتتعمل من شاشة الكمبيوتر «ساحة توريد وتصفية السيارات» — الويب بيعرض السيارة وتصفّيها وحذفها بس.', false);
    }

    async function vehDelete(loadKey) {
        if (!writeOpen('vehicle.delete')) { toast(WRITE_LOCKED_MSG, false); return; }
        if (!confirm('حذف السيارة [' + loadKey + '] نهائياً؟ الحذف بيتنفّذ على الكمبيوتر.')) return;
        var ok = await sendAction('VEHICLE_DELETE', { loadKey: loadKey });
        if (ok) toast('اتنفّذ الحذف على الكمبيوتر — اضغط تحديث القائمة', true);
    }

    function vehSettle(supplier, vehicle, date) {
        switchTab('tab-settle');
        var sel = document.getElementById('settleLoadSelect');
        if (!sel) return;
        var want = supplier + ' | ' + vehicle + ' | ' + date;
        var found = false;
        for (var i = 0; i < sel.options.length; i++) {
            if (sel.options[i].value === want) { sel.selectedIndex = i; found = true; break; }
        }
        if (!found) { toast('السيارة دي مش في قايمة التصفية', false); return; }
        if (typeof updateSettlePreview === 'function') updateSettlePreview();
    }

    // ======================================================================
    // ===== البيانات الأساسية (MasterDataWindow): كروت العملاء/الموردين/الأصناف =====
    // كل كتابة بتروح أمر على الكمبيوتر (master.customer.save / master.supplier.save /
    // master.item.save / master.toggleActive / master.delete / master.import). مفيش حفظ هنا.
    // ======================================================================
    function mstSay(msg, ok) {
        var el = document.getElementById('mstMsg');
        if (!el) return;
        el.style.display = 'block';
        el.style.color = ok === false ? '#B91C1C' : '#0D7857';
        el.innerHTML = msg;
        if (ok !== false) toast(msg.replace(/<[^>]*>/g, ''), true);
    }

    function switchMasterTab(sub) {
        ['cust', 'supp', 'items', 'gc'].forEach(function (k) {
            var box = document.getElementById('msub-' + k);
            if (box) box.style.display = k === sub ? 'block' : 'none';
        });
        Array.prototype.forEach.call(document.querySelectorAll('.msub-btn'), function (b) {
            var on = b.getAttribute('data-msub') === sub;
            b.classList.toggle('active', on);
            b.style.background = on ? '#5A0817' : '';
        });
        if (sub === 'gc') mstLoadGradesCrates();
    }

    function mstCrateTotal(form) {
        var q = Number(form.openingCrates.value) || 0, p = Number(form.openingCratesPrice.value) || 0;
        var line = document.getElementById('mstCrateTotalLine');
        if (line) line.textContent = 'إجمالي رهن البرانيك: ' + fmt(q * p) + ' ج';
    }

    function mstFilter(kind) {
        var map = { cust: ['mstCustSearch', 'mstCustBody'], supp: ['mstSuppSearch', 'mstSuppBody'], items: ['mstItemSearch', 'mstItemBody'] };
        var pair = map[kind]; if (!pair) return;
        var q = (document.getElementById(pair[0]).value || '').trim().toLowerCase();
        Array.prototype.forEach.call(document.getElementById(pair[1]).querySelectorAll('tr'), function (tr) {
            var hay = tr.getAttribute('data-search') || '';
            tr.style.display = !q || hay.indexOf(q) >= 0 ? '' : 'none';
        });
    }

    function mstSelectAll(kind, on) {
        Array.prototype.forEach.call(document.querySelectorAll('.mst-chk-' + kind), function (c) { c.checked = on; });
    }

    function mstSelected(kind) {
        return Array.prototype.slice.call(document.querySelectorAll('.mst-chk-' + kind + ':checked')).map(function (c) { return Number(c.value) || 0; }).filter(function (x) { return x > 0; });
    }

    function mstForm(kind) {
        var box = document.getElementById('msub-' + kind);
        return box ? box.querySelector('form') : null;
    }

    function mstReset(kind) {
        var f = mstForm(kind); if (!f) return;
        f.reset();
        f.id.value = '0';
        if (f.taxRegistrationNo) { f.taxRegistrationNo.disabled = true; f.taxRegistrationNo.value = ''; }
        var titles = { cust: '➕ تسجيل عميل جديد', supp: '➕ تسجيل مورد جديد', items: '➕ صنف جديد' };
        var titleEl = document.getElementById(kind === 'cust' ? 'mstCustTitle' : kind === 'supp' ? 'mstSuppTitle' : 'mstItemTitle');
        if (titleEl) titleEl.textContent = titles[kind];
        var cancel = document.getElementById(kind === 'cust' ? 'mstCustCancel' : kind === 'supp' ? 'mstSuppCancel' : 'mstItemCancel');
        if (cancel) cancel.style.display = 'none';
        if (kind === 'cust') mstCrateTotal(f);
    }

    function mstFill(kind, id) {
        var f = mstForm(kind); if (!f) return;
        if (kind === 'cust') {
            var c = M_CUST.filter(function (x) { return x.id === id; })[0]; if (!c) return;
            f.id.value = c.id; f.name.value = c.name || ''; f.phone.value = c.phone || '';
            f.nationalId.value = c.nationalId || ''; f.address.value = c.address || '';
            f.creditLimit.value = c.creditLimit || 0; f.creditDays.value = c.creditDays || 0;
            f.openingBalance.value = c.openingBalance || 0; f.openingBalanceType.value = c.openingBalanceType || 'عليه (مدين)';
            f.openingCrates.value = c.openingCrates || 0; f.openingCratesPrice.value = c.openingCratesPrice || 0;
            f.priceLevelId.value = c.priceLevelId || 0;
            f.taxRegistered.checked = !!c.taxRegistered; f.taxRegistrationNo.value = c.taxNo || ''; f.taxRegistrationNo.disabled = !c.taxRegistered;
            f.alsoSupplier.checked = false;
            document.getElementById('mstCustTitle').textContent = '✏️ تعديل العميل: ' + c.name;
            document.getElementById('mstCustCancel').style.display = 'inline-block';
            mstCrateTotal(f);
        } else if (kind === 'supp') {
            var s = M_SUPP.filter(function (x) { return x.id === id; })[0]; if (!s) return;
            f.id.value = s.id; f.name.value = s.name || ''; f.phone.value = s.phone || '';
            f.address.value = s.address || ''; f.commission.value = s.commission || 0;
            f.taxRegistered.checked = !!s.taxRegistered; f.taxRegistrationNo.value = s.taxNo || ''; f.taxRegistrationNo.disabled = !s.taxRegistered;
            f.alsoCustomer.checked = false;
            document.getElementById('mstSuppTitle').textContent = '✏️ تعديل المورد: ' + s.name;
            document.getElementById('mstSuppCancel').style.display = 'inline-block';
        } else {
            var it = M_ITEMS.filter(function (x) { return x.id === id; })[0]; if (!it) return;
            f.id.value = it.id; f.name.value = it.name || ''; f.supplier.value = it.supplier || '';
            f.unit.value = it.unit || 'كجم'; f.defaultPrice.value = it.defaultPrice || 0;
            f.defaultCostPrice.value = it.defaultCostPrice || 0; f.barcode.value = it.barcode || '';
            document.getElementById('mstItemTitle').textContent = '✏️ تعديل الصنف: ' + it.name;
            document.getElementById('mstItemCancel').style.display = 'inline-block';
        }
        switchMasterTab(kind);
        var card = document.getElementById('msub-' + kind).querySelector('.form-card');
        if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    function mstEditSelected(kind) {
        var ids = mstSelected(kind);
        if (ids.length !== 1) { toast('حدد سجل واحد بس للتعديل', false); return; }
        mstFill(kind, ids[0]);
    }

    async function mstSaveCustomer(e) {
        e.preventDefault();
        if (!writeOpen('master.customer.save')) { toast(WRITE_LOCKED_MSG, false); return; }
        var f = e.target;
        var id = Number(f.id.value) || 0;
        var data = {
            id: id,
            name: f.name.value.trim(),
            phone: f.phone.value.trim(),
            nationalId: f.nationalId.value.trim(),
            address: f.address.value.trim(),
            creditLimit: parseFloat(f.creditLimit.value) || 0,
            creditDays: parseInt(f.creditDays.value, 10) || 0,
            openingBalance: parseFloat(f.openingBalance.value) || 0,
            openingBalanceType: f.openingBalanceType.value,
            openingCrates: parseInt(f.openingCrates.value, 10) || 0,
            openingCratesPrice: parseFloat(f.openingCratesPrice.value) || 0,
            priceLevelId: parseInt(f.priceLevelId.value, 10) || 0,
            taxRegistered: f.taxRegistered.checked,
            taxRegistrationNo: f.taxRegistrationNo.value.trim(),
            alsoSupplier: f.alsoSupplier.checked,
        };
        if (!data.name) { toast('اسم العميل مطلوب', false); return; }
        var ok = await sendAction('MASTER_CUSTOMER_SAVE', data);
        if (ok) { mstReset('cust'); mstSay('اتحفظ على الكمبيوتر. الأرقام في الجدول بتتحدّث بعد المزامنة الجاية — <button type="button" class="mini-btn" onclick="location.reload()">🔄 تحديث الصفحة</button>'); }
    }

    async function mstSaveSupplier(e) {
        e.preventDefault();
        if (!writeOpen('master.supplier.save')) { toast(WRITE_LOCKED_MSG, false); return; }
        var f = e.target;
        var id = Number(f.id.value) || 0;
        if (!f.commissionConfirmed.checked) {
            toast('أكد نسبة العمولة الافتراضية للمورد الأول (نفس تأكيد شاشة الموردين على الكمبيوتر)', false);
            return;
        }
        var data = {
            id: id,
            name: f.name.value.trim(),
            phone: f.phone.value.trim(),
            address: f.address.value.trim(),
            commission: parseFloat(f.commission.value) || 0,
            taxRegistered: f.taxRegistered.checked,
            taxRegistrationNo: f.taxRegistrationNo.value.trim(),
            alsoCustomer: f.alsoCustomer.checked,
            commissionConfirmed: true,
        };
        if (!data.name) { toast('اسم المورد مطلوب', false); return; }
        var ok = await sendAction(id > 0 ? 'MASTER_SUPPLIER_UPDATE' : 'MASTER_SUPPLIER_ADD', data);
        if (ok) { mstReset('supp'); mstSay('اتحفظ على الكمبيوتر. الأرقام في الجدول بتتحدّث بعد المزامنة الجاية — <button type="button" class="mini-btn" onclick="location.reload()">🔄 تحديث الصفحة</button>'); }
    }

    async function mstSaveItem(e) {
        e.preventDefault();
        if (!writeOpen('master.item.save')) { toast(WRITE_LOCKED_MSG, false); return; }
        var f = e.target;
        var id = Number(f.id.value) || 0;
        var data = {
            id: id,
            name: f.name.value.trim(),
            supplier: f.supplier.value,
            unit: f.unit.value.trim() || 'كجم',
            defaultPrice: parseFloat(f.defaultPrice.value) || 0,
            defaultCostPrice: parseFloat(f.defaultCostPrice.value) || 0,
            barcode: f.barcode.value.trim(),
        };
        if (!data.name || !data.supplier) { toast('اسم الصنف والمورد مطلوبين', false); return; }
        var ok = await sendAction(id > 0 ? 'MASTER_ITEM_UPDATE' : 'MASTER_ITEM_ADD', data);
        if (ok) { mstReset('items'); mstSay('اتحفظ على الكمبيوتر. الجدول بيتحدّث بعد المزامنة الجاية — <button type="button" class="mini-btn" onclick="location.reload()">🔄 تحديث الصفحة</button>'); }
    }

    async function mstToggle(kind) {
        if (!writeOpen('master.toggleActive')) { toast(WRITE_LOCKED_MSG, false); return; }
        var ids = mstSelected(kind);
        if (!ids.length) { toast('حدد سجل واحد على الأقل', false); return; }
        var ok = await sendAction(kind === 'cust' ? 'MASTER_TOGGLE_CUST' : 'MASTER_TOGGLE_SUPP', { kind: kind === 'cust' ? 'customer' : 'supplier', ids: ids });
        if (ok) mstSay('اتغيّرت حالة ' + ids.length + ' سجل على الكمبيوتر — <button type="button" class="mini-btn" onclick="location.reload()">🔄 تحديث الصفحة</button>');
    }

    async function mstDelete(kind) {
        if (!writeOpen('master.delete')) { toast(WRITE_LOCKED_MSG, false); return; }
        var ids = mstSelected(kind);
        if (!ids.length) { toast('حدد سجل واحد على الأقل', false); return; }
        var label = kind === 'cust' ? 'عميل' : kind === 'supp' ? 'مورد' : 'صنف';
        var pw = prompt('كلمة سر الحذف (نفس كلمة سر الكمبيوتر) لحذف ' + ids.length + ' ' + label + ':');
        if (pw === null) return;
        if (!pw) { toast('كلمة سر الحذف مطلوبة', false); return; }
        if (!confirm('حذف ' + ids.length + ' ' + label + ' نهائياً؟')) return;
        var ok = await sendAction('MASTER_DELETE', { kind: kind === 'cust' ? 'customer' : kind === 'supp' ? 'supplier' : 'item', ids: ids, deletePassword: pw });
        if (ok) mstSay('اتنفّذ الحذف على الكمبيوتر — <button type="button" class="mini-btn" onclick="location.reload()">🔄 تحديث الصفحة</button>');
    }

    function mstCsv(rows, heads, name) {
        var sb = '\\uFEFF' + heads.join(',') + '\\r\\n';
        rows.forEach(function (r) {
            sb += r.map(function (v) { return '"' + String(v === undefined || v === null ? '' : v).split('"').join('""') + '"'; }).join(',') + '\\r\\n';
        });
        var blob = new Blob([sb], { type: 'text/csv;charset=utf-8' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name + '_' + TODAY_C + '.csv';
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        toast('تم تنزيل ملف CSV (يفتح في Excel)', true);
    }

    function mstExport(kind) {
        if (kind === 'customer') {
            mstCsv(M_CUST.map(function (c) { return [c.code, c.name, c.phone, c.address, c.creditLimit, c.totalPurchases, c.totalPaid, c.balance, c.isActive ? 'نشط' : 'موقوف']; }),
                ['الكود', 'الاسم', 'الهاتف', 'العنوان', 'سقف الائتمان', 'إجمالي المشتريات', 'المسدد', 'الرصيد المتبقي', 'الحالة'], 'العملاء');
        } else if (kind === 'supplier') {
            mstCsv(M_SUPP.map(function (s) { return [s.code, s.name, s.phone, s.address, s.commission, s.isActive ? 'نشط' : 'موقوف']; }),
                ['الكود', 'اسم المورد', 'الهاتف', 'العنوان', 'العمولة', 'الحالة'], 'الموردين');
        } else {
            mstCsv(M_ITEMS.map(function (i) { return [i.code, i.name, i.supplier, i.unit, i.defaultPrice, i.defaultCostPrice, i.barcode]; }),
                ['كود الصنف', 'اسم الصنف', 'المورد', 'الوحدة', 'السعر الافتراضي', 'سعر التكلفة', 'الباركود'], 'الأصناف');
        }
    }

    async function mstQuery(action_type, data) {
        if (!currentUser || !currentUser.token) { toast('سجّل الدخول الأول', false); return null; }
        var resp = await postAction({ agency_key: AGENCY_KEY, action_type: action_type, user_name: currentUser.full_name, data: data || {}, client_id: 'WEB-MST-' + action_type + '-' + uid(), token: currentUser.token });
        if (!resp || resp.netErr) { toast('تعذّر الوصول للسيرفر', false); return null; }
        var j = resp.json;
        if (!j || j.success !== true) { toast((j && j.message) || 'الكمبيوتر مش متاح دلوقتي', false); return null; }
        return j.data;
    }

    async function mstTemplate(kind) {
        var d = await mstQuery('MASTER_TEMPLATE', { kind: kind });
        if (!d || !d.base64) { toast('القالب محتاج اتصال بالكمبيوتر', false); return; }
        var bin = atob(d.base64), bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        var a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
        a.download = d.fileName || (kind + '.xlsx');
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        toast('تم تنزيل قالب الاستيراد', true);
    }

    function mstImport(kind) {
        if (!writeOpen('master.import')) { toast(WRITE_LOCKED_MSG, false); return; }
        var inp = document.createElement('input');
        inp.type = 'file';
        inp.accept = '.xlsx,.xls';
        inp.onchange = function () {
            var file = inp.files && inp.files[0];
            if (!file) return;
            var reader = new FileReader();
            reader.onload = async function () {
                var b64 = String(reader.result).split(',')[1] || '';
                if (!b64) { toast('الملف فاضي', false); return; }
                var ok = await sendAction('MASTER_IMPORT', { kind: kind, fileName: file.name, fileBase64: b64 });
                if (ok) mstSay('اترفع الملف للكمبيوتر — النتيجة بتظهر على شاشة الكمبيوتر وفي سجل النشاط. <button type="button" class="mini-btn" onclick="location.reload()">🔄 تحديث الصفحة</button>');
            };
            reader.readAsDataURL(file);
        };
        inp.click();
    }

    function mstOpenStatement(kind) {
        switchTab('tab-statement');
        var t = document.getElementById('stType');
        if (t) { t.value = kind; if (typeof fillStParties === 'function') fillStParties(); }
    }

    async function mstLoadGradesCrates() {
        var gb = document.getElementById('mstGradeBody'), cb = document.getElementById('mstCrateBody');
        var g = await mstQuery('MASTER_GRADE_LIST', {});
        if (Array.isArray(g)) {
            gb.innerHTML = g.length ? g.map(function (x) {
                var id = Number(x.Id !== undefined ? x.Id : x.id) || 0, name = x.Name || x.name || '';
                return '<tr><td>' + esc(name) + '</td><td><button type="button" class="mini-btn" data-lic="Grades_Delete" data-write="master.grade.delete" onclick="mstDelGrade(' + id + ')">🗑️</button></td></tr>';
            }).join('') : '<tr><td colspan="2" class="note">مفيش درجات مسجلة.</td></tr>';
        } else if (gb) {
            gb.innerHTML = '<tr><td colspan="2" class="note">الكمبيوتر مش متاح — الجدول فاضي.</td></tr>';
        }
        var c = await mstQuery('MASTER_CRATE_LIST', {});
        if (Array.isArray(c)) {
            cb.innerHTML = c.length ? c.map(function (x) {
                var id = Number(x.id !== undefined ? x.id : x.Id) || 0;
                return '<tr><td>' + esc(x.name || x.Name || '') + '</td><td>' + fmt(x.tareWeight !== undefined ? x.tareWeight : x.TareWeight) + '</td><td>' + fmt(x.defaultPrice !== undefined ? x.defaultPrice : x.DefaultPrice) + ' ج</td>'
                    + '<td><button type="button" class="mini-btn" data-lic="CrateTypes_Delete" data-write="master.crate.delete" onclick="mstDelCrate(' + id + ')">🗑️</button></td></tr>';
            }).join('') : '<tr><td colspan="4" class="note">مفيش أنواع صناديق مسجلة.</td></tr>';
        } else if (cb) {
            cb.innerHTML = '<tr><td colspan="4" class="note">الكمبيوتر مش متاح — الجدول فاضي.</td></tr>';
        }
        applyLicenceToButtons();
    }

    async function mstAddGrade(e) {
        e.preventDefault();
        if (!writeOpen('master.grade.add')) { toast(WRITE_LOCKED_MSG, false); return; }
        var f = e.target;
        var ok = await sendAction('MASTER_GRADE_ADD', { name: f.name.value.trim() });
        if (ok) { f.reset(); mstLoadGradesCrates(); }
    }

    async function mstDelGrade(id) {
        if (!confirm('حذف الدرجة دي؟')) return;
        var ok = await sendAction('MASTER_GRADE_DELETE', { id: id });
        if (ok) mstLoadGradesCrates();
    }

    async function mstSaveCrate(e) {
        e.preventDefault();
        if (!writeOpen('master.crate.save')) { toast(WRITE_LOCKED_MSG, false); return; }
        var f = e.target;
        var ok = await sendAction('MASTER_CRATE_SAVE', {
            name: f.name.value.trim(),
            tareWeight: parseFloat(f.tareWeight.value) || 0,
            defaultPrice: parseFloat(f.defaultPrice.value) || 0,
        });
        if (ok) { f.reset(); mstLoadGradesCrates(); }
    }

    async function mstDelCrate(id) {
        if (!confirm('حذف نوع الصندوق ده؟')) return;
        var ok = await sendAction('MASTER_CRATE_DELETE', { id: id });
        if (ok) mstLoadGradesCrates();
    }

    async function handlePartySubmit(e) {
        e.preventDefault();
        var f = e.target, isC = f.Kind.value === 'c', x = parseFloat(f.Extra.value) || 0;
        var data = { Name: f.Name.value.trim(), Phone: f.Phone.value.trim() };
        if (isC) {
            data.CreditLimit = x;
        } else {
            data.DefaultCommission = x || 5;
            // الديسكتوب ما بيحفظش مورد جديد بالعمولة الافتراضية قبل تأكيد صريح للنسبة.
            if (!f.CommissionConfirmed.checked) { toast('أكد نسبة العمولة الافتراضية للمورد أول (زي شاشة الموردين على الكمبيوتر)', false); return; }
            data.commissionConfirmed = true;
        }
        var ok = await sendAction(isC ? 'ADD_CUSTOMER' : 'ADD_SUPPLIER', data);
        if (ok) f.reset();
    }

    function toggleSupplierConfirm(f) {
        var box = document.getElementById('supplierConfirmBox');
        if (box) box.style.display = f.Kind.value === 's' ? 'block' : 'none';
    }

    // ===== رسم آخر 7 أيام =====
    function chart7() {
        var box = document.getElementById('chart7'); if (!box) return;
        var days = [], i;
        for (i = 6; i >= 0; i--) { var d = new Date(TODAY_C + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - i); days.push(d.toISOString().slice(0, 10)); }
        function sum(arr, key) { var m = {}; arr.forEach(function (x) { m[x.d] = (m[x.d] || 0) + x[key]; }); return days.map(function (dd) { return m[dd] || 0; }); }
        var series = [{ n: 'مبيعات', c: '#0D7857', v: sum(SALES, 'v') }, { n: 'تحصيلات', c: '#2563EB', v: sum(COLS, 'a') }, { n: 'مصروفات', c: '#DC2626', v: sum(EXPS, 'a') }];
        var max = 1; series.forEach(function (s) { s.v.forEach(function (x) { if (x > max) max = x; }); });
        var W = 700, H = 210, padB = 30, padT = 12, gw = W / 7, bw = 16;
        var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto">';
        days.forEach(function (dd, di) {
            series.forEach(function (s, si) {
                var h = Math.round((s.v[di] / max) * (H - padB - padT)), x = di * gw + gw / 2 - 26 + si * (bw + 2), y = H - padB - h;
                svg += '<rect x="' + x + '" y="' + y + '" width="' + bw + '" height="' + h + '" rx="3" fill="' + s.c + '"><title>' + s.n + ': ' + fmt(s.v[di]) + '</title></rect>';
            });
            svg += '<text x="' + (di * gw + gw / 2) + '" y="' + (H - 10) + '" font-size="12" text-anchor="middle" fill="#5A0817">' + dd.slice(8) + '/' + dd.slice(5, 7) + '</text>';
        });
        svg += '</svg>';
        var legend = '<div style="display:flex;gap:12px;flex-wrap:wrap;font-size:12px;margin-top:4px">' + series.map(function (s) { return '<span><i style="display:inline-block;width:10px;height:10px;background:' + s.c + ';border-radius:2px;margin-left:4px"></i>' + s.n + ' (' + fmt(s.v.reduce(function (a, b) { return a + b; }, 0)) + ')</span>'; }).join('') + '</div>';
        box.innerHTML = svg + legend;
    }

    // ===== سجل النشاط =====
    async function retryOrder(id) {
        try {
            var r = await fetch('/api/web/orders/retry', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ agency_key: AGENCY_KEY, id: id, token: currentUser.token })
            });
            var j = await r.json();
            alert(j.message || (j.success ? 'تمت إعادة الأمر إلى قائمة المزامنة.' : 'تعذرت إعادة الأمر.'));
            loadActivity();
        } catch (e) { alert('تعذر الاتصال بالسيرفر.'); }
    }

    async function loadActivity() {
        var body = document.getElementById('logBody');
        body.innerHTML = '<tr><td colspan="3">جاري التحميل...</td></tr>';
        try {
            var r = await fetch('/api/web/activity?key=' + encodeURIComponent(AGENCY_KEY), { headers: { 'x-session-token': currentUser.token } });
            var j = await r.json();
            if (!j.success) { body.innerHTML = '<tr><td colspan="3">' + esc(j.message || 'تعذر التحميل') + '</td></tr>'; return; }
            body.innerHTML = j.items.length ? j.items.map(function (x) { return '<tr><td>' + esc(x.ts ? new Date(x.ts).toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' }) : '') + '</td><td>' + esc(x.user) + '</td><td>' + esc(x.summary) + '</td></tr>'; }).join('') : '<tr><td colspan="3">لا توجد عمليات مسجلة بعد.</td></tr>';

            // تصفيات السيارة اللي الكمبيوتر رحّلها فعلاً: الرقم المعروض هو المُرحَّل، مش تقدير المتصفح.
            if (j.settledOrders && j.settledOrders.length) {
                body.innerHTML += j.settledOrders.map(function (x) {
                    return '<tr style="background:#12301f">'
                        + '<td>' + esc(x.settledAt) + '</td>'
                        + '<td>الكمبيوتر</td>'
                        + '<td>✅ تصفية سيارة مؤكدة — الصافي المُرحَّل: <b>' + fmt(Math.round(x.net)) + ' ج</b>'
                        + ' <span style="opacity:.8">(مبيعات ' + fmt(Math.round(x.sales)) + '، عمولة ' + fmt(Math.round(x.commission))
                        + '، نولون ' + fmt(Math.round(x.freight)) + '، تالف ' + fmt(Math.round(x.wastage))
                        + '، سلف ' + fmt(Math.round(x.advances)) + ') — أمر ' + esc(x.id) + '</span></td></tr>';
                }).join('');
            }

            // أوامر فشلت على الكمبيوتر: كانت مخفية تماماً. بقت تظهر هنا بسببها ومعاها إعادة محاولة.
            if (j.failedOrders && j.failedOrders.length) {
                body.innerHTML += j.failedOrders.map(function (f) {
                    return '<tr style="background:#3a1d1d">'
                        + '<td>' + esc(f.date) + '</td>'
                        + '<td>' + esc(f.action) + '</td>'
                        + '<td>⚠️ فشل: ' + esc(f.error)
                        + (f.invoice ? ' — فاتورة ' + esc(f.invoice) : '')
                        + (f.item ? ' / ' + esc(f.item) : '')
                        + (f.attempts ? ' (محاولات: ' + f.attempts + ')' : '')
                        + ' <button class="btn small" onclick="retryOrder(\\'' + esc(f.id) + '\\')">إعادة المحاولة</button>'
                        + '</td></tr>';
                }).join('');
            }
        } catch (e) { body.innerHTML = '<tr><td colspan="3">تعذر الاتصال بالسيرفر.</td></tr>'; }
    }

    initTableTools(); chart7(); fillStParties(); updateOfflineBadge(); flushOffline();
    try { fillPartiesFromDesktop(); } catch (e) { /* البديل اختياري */ }
    window.addEventListener('online', flushOffline);
    setInterval(flushOffline, 30000);

    setDateRange('today');
    (function () {
        const active = document.querySelector('.tab-content.active');
        updateDateBar(active ? active.id : 'tab-dash');
    })();
    updateSummaries();
    (function () {
        const h = (location.hash || '').replace('#', '');
        if (h.indexOf('tab-') === 0 && document.getElementById(h)) switchTab(h);
    })();
    </script>
<script>${liveSync.liveScript(key, await liveSync.getCursor(key))}</script>
</body>
</html>
`);
        }

        res.statusCode = 404;
        return res.end("Not Found");
    } catch (err) {
        console.error(err);
        return sendJson(res, 500, { success: false, message: 'خطأ في السيرفر السحابي.' });
    }
};
