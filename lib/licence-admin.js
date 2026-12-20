'use strict';
/*
 * صفحة المطوّر: كل اشتراكات الكمبيوتر (التراخيص) اللي اتفعّلت على السيرفر.
 *
 * البيانات كلها من تسجيل المفاتيح نفسه: license_info:<agency> (الباقة والانتهاء) و
 * license_device:<agency>:<machineId> (كل جهاز بآخر اتصال بيه) — مفيش أي مصدر تاني.
 * الدخول بـ ADMIN_TOKEN بس (نفس رمز لوحة المطوّر)، وأي حساب عميل بيترفض.
 */
const { CATALOG, decodeMask, allows } = require('./licensing');

const TOTAL_ITEMS = CATALOG.items.length;

function endOfDayMs(text) {
    const s = String(text || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return 0;
    const ms = Date.parse(s + 'T23:59:59.999Z');
    return Number.isFinite(ms) ? ms : 0;
}

function stateOf(expiry, nowMs) {
    const end = endOfDayMs(expiry);
    if (!end) return 'permanent';
    return nowMs > end ? 'expired' : 'active';
}

function labelOf(key) {
    const item = CATALOG.items.find(it => it.key === key);
    return item ? item.label : key;
}

/** ملخص باقة وكالة: المفتوح من ١١٩ وأهم المقفول. */
function planOf(perm) {
    const mask = decodeMask(perm);
    const denied = CATALOG.items.filter(it => !allows(mask, it.key));
    return {
        total: TOTAL_ITEMS,
        open: TOTAL_ITEMS - denied.length,
        denied_count: denied.length,
        top_locked: denied.slice(0, 8).map(it => ({ key: it.key, label: it.label })),
        locked_keys: denied.map(it => it.key)
    };
}

async function readDevices(redis, agencyKey) {
    let keys = [];
    try {
        keys = await redis.keys(`license_device:${agencyKey}:*`);
    } catch (err) {
        keys = [];
    }

    const out = [];
    for (const k of keys) {
        let rec = null;
        try {
            rec = await redis.get(k);
        } catch (err) {
            rec = null;
        }
        if (!rec) continue;
        out.push({
            machine_id: String(rec.machine_id || ''),
            client_name: String(rec.client_name || ''),
            type: String(rec.type || ''),
            expiry: String(rec.expiry || ''),
            registered_at: String(rec.registered_at || ''),
            last_seen: String(rec.last_seen || rec.registered_at || ''),
            devices_allowed: Number(rec.devices_allowed || 0),
            state: stateOf(rec.expiry, Date.now())
        });
    }

    out.sort((a, b) => String(b.last_seen).localeCompare(String(a.last_seen)));
    return out;
}

/** لقطة كاملة لكل الاشتراكات: ملخص + وكالة لكل عميل + جهاز لكل سطر. */
async function snapshot(redis) {
    let infoKeys = [];
    try {
        infoKeys = await redis.keys('license_info:*');
    } catch (err) {
        infoKeys = [];
    }

    const agencies = [];
    const nowMs = Date.now();

    for (const k of infoKeys) {
        const agencyKey = String(k).slice('license_info:'.length);
        let info = null;
        try {
            info = await redis.get(k);
        } catch (err) {
            info = null;
        }
        if (!info) continue;

        let agency = null;
        try {
            agency = await redis.get(`agency:${agencyKey}`);
        } catch (err) {
            agency = null;
        }

        let seen = '';
        try {
            seen = String((await redis.get(`license_seen:${agencyKey}`)) || '');
        } catch (err) {
            seen = '';
        }

        const devices = await readDevices(redis, agencyKey);
        const lastSeen = [seen].concat(devices.map(d => d.last_seen)).filter(Boolean).sort().pop() || '';

        // الإيقاف من صفحة المطوّر وتنبيهات التلاعب بالساعة — بيتقروا من نفس الريديس.
        let state = { disabled: false, by: '', at: '' };
        try {
            const rec = await redis.get(`license_state:${agencyKey}`);
            state = { disabled: !!(rec && rec.disabled), by: String((rec && rec.by) || ''), at: String((rec && rec.at) || '') };
        } catch (err) { state = { disabled: false, by: '', at: '' }; }

        let tamperItems = [];
        try {
            tamperItems = (await redis.lrange(`license_tamper:${agencyKey}`, 0, 199)) || [];
        } catch (err) { tamperItems = []; }

        const lastTamper = tamperItems[0] || null;

        // حساب الويب المرتبط بالوكالة (keyidx) — عشان «إدارة» من تبويب تراخيص الكمبيوتر
        // تفتح نفس شاشة إدارة الحساب اللي في تبويب الحسابات.
        let username = '';
        try { username = String((await redis.get(`keyidx:${agencyKey}`)) || ''); } catch (err) { username = ''; }

        agencies.push({
            key: agencyKey,
            username,
            name: String((agency && agency.agency_name) || info.client_name || ''),
            state: state.disabled ? 'disabled' : stateOf(info.expiry, nowMs),
            disabled: state.disabled,
            disabled_by: state.by,
            disabled_at: state.at,
            tamper_count: tamperItems.length,
            tamper_last_at: String((lastTamper && lastTamper.at) || ''),
            tamper_last_machine: String((lastTamper && lastTamper.machine_id) || ''),
            tamper_last_kind: String((lastTamper && lastTamper.kind) || ''),
            expiry: String(info.expiry || ''),
            type: String(info.type || ''),
            machine_id: String(info.machine_id || ''),
            registered_at: String(info.registered_at || ''),
            devices_allowed: Number(info.devices_allowed || 0),
            device_count: devices.length,
            last_seen: lastSeen,
            plan: planOf(info.perm),
            devices
        });
    }

    agencies.sort((a, b) => String(a.name || a.key).localeCompare(String(b.name || b.key), 'ar'));

    const totals = {
        agencies: agencies.length,
        devices: agencies.reduce((n, a) => n + a.device_count, 0),
        active: agencies.filter(a => a.state === 'active').length,
        expired: agencies.filter(a => a.state === 'expired').length,
        permanent: agencies.filter(a => a.state === 'permanent').length,
        disabled: agencies.filter(a => a.disabled).length,
        tampered: agencies.filter(a => a.tamper_count > 0).length
    };

    return { generated_at: new Date().toISOString(), totals, agencies };
}

/** صفحة البوابة: رمز المطوّر ثم الملخص والجدول. البيانات من /api/admin/licences. */
function page() {
    return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>اشتراكات الكمبيوتر | ميزان</title>
<style>
:root{--bg:#0B0F14;--card:#131A22;--line:#243040;--ink:#F4EDEA;--dim:#9FB0C0;--ok:#22c55e;--bad:#ef4444;--warn:#f59e0b}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font-family:system-ui,Segoe UI,Tahoma,sans-serif}
header{padding:18px 22px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:12px;flex-wrap:wrap}
h1{font-size:19px;margin:0}
.sub{color:var(--dim);font-size:13px}
main{padding:18px 22px;max-width:1180px;margin:0 auto}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px}
.card .n{font-size:26px;font-weight:700}
.card .t{color:var(--dim);font-size:12.5px;margin-top:4px}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}
th,td{padding:10px 12px;text-align:right;font-size:13px;border-bottom:1px solid var(--line);vertical-align:top}
th{background:#0F1620;color:var(--dim);font-weight:600;font-size:12px}
tr:last-child td{border-bottom:0}
.badge{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:700}
.b-ok{background:rgba(34,197,94,.15);color:var(--ok)}
.b-bad{background:rgba(239,68,68,.15);color:var(--bad)}
.b-perm{background:rgba(56,189,248,.15);color:#38bdf8}
.mono{font-family:ui-monospace,Menlo,Consolas,monospace;direction:ltr;display:inline-block}
.dim{color:var(--dim)}
.agency td{background:#0F1620;font-weight:700}
.dev td:first-child{padding-inline-start:26px}
.locked{color:var(--warn);font-size:12px}
#login{max-width:380px;margin:60px auto;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px}
input{width:100%;padding:11px;border-radius:9px;border:1px solid var(--line);background:#0B0F14;color:var(--ink);margin:10px 0}
button{width:100%;padding:11px;border-radius:9px;border:0;background:#1D4ED8;color:#fff;font-weight:700;cursor:pointer}
.msg{color:var(--bad);font-size:13px;min-height:18px}
</style></head><body>
<header><h1>اشتراكات الكمبيوتر</h1><span class="sub" id="gen"></span></header>
<main>
  <div id="login">
    <div class="sub">الصفحة دي للمطوّر بس. اكتب رمز الإدارة.</div>
    <input id="tok" type="password" placeholder="ADMIN_TOKEN" autocomplete="off">
    <button id="go">دخول</button>
    <div class="msg" id="msg"></div>
  </div>
  <div id="view" style="display:none">
    <div class="cards" id="cards"></div>
    <table><thead><tr>
      <th>العميل / الجهاز</th><th>كود الجهاز</th><th>التفعيل</th><th>الانتهاء</th><th>الحالة</th><th>آخر اتصال</th><th>الباقة</th>
    </tr></thead><tbody id="rows"></tbody></table>
  </div>
</main>
<script>
var T = sessionStorage.getItem('mz_admin') || '';
function el(tag, cls, txt){var e=document.createElement(tag); if(cls)e.className=cls; if(txt!=null)e.textContent=txt; return e;}
function fmt(s){ if(!s) return '—'; var d=new Date(s); if(isNaN(d)) return s; return d.toLocaleString('ar-EG'); }
function badge(state){ var m={active:['b-ok','شغال'],expired:['b-bad','منتهي'],permanent:['b-perm','دائم']}; var v=m[state]||['b-bad',state]; return el('span','badge '+v[0],v[1]); }
async function load(){
  var r = await fetch('/api/admin/licences', { headers: { Authorization: 'Bearer ' + T } });
  if (!r.ok) { document.getElementById('login').style.display='block'; document.getElementById('view').style.display='none'; document.getElementById('msg').textContent = r.status===429?'محاولات كثيرة، حاول لاحقاً':'رمز غير صحيح'; return; }
  var d = await r.json();
  sessionStorage.setItem('mz_admin', T);
  document.getElementById('login').style.display='none';
  document.getElementById('view').style.display='block';
  document.getElementById('gen').textContent = 'آخر تحديث: ' + fmt(d.generated_at);
  var c = document.getElementById('cards'); c.innerHTML='';
  [['العملاء', d.totals.agencies],['الأجهزة', d.totals.devices],['ترخيص شغال', d.totals.active],['منتهي', d.totals.expired],['دائم', d.totals.permanent]].forEach(function(p){
    var card = el('div','card'); card.appendChild(el('div','n', String(p[1]))); card.appendChild(el('div','t', p[0])); c.appendChild(card);
  });
  var tb = document.getElementById('rows'); tb.innerHTML='';
  if (!d.agencies.length) { var tr=el('tr'); var td=el('td','dim','مفيش أي ترخيص متسجل على السيرفر لسه.'); td.colSpan=7; tr.appendChild(td); tb.appendChild(tr); }
  d.agencies.forEach(function(a){
    var tr = el('tr','agency');
    var tdName = el('td', null, a.name || a.key);
    tdName.appendChild(el('div','dim', a.key));
    tr.appendChild(tdName);
    tr.appendChild(el('td','mono', a.machine_id || '—'));
    tr.appendChild(el('td','dim', fmt(a.registered_at)));
    tr.appendChild(el('td', null, a.expiry || 'بدون انتهاء'));
    var tdState = el('td'); tdState.appendChild(badge(a.state)); tr.appendChild(tdState);
    tr.appendChild(el('td','dim', fmt(a.last_seen)));
    var tdPlan = el('td', null, 'مفتوح ' + a.plan.open + ' من ' + a.plan.total + ' · أجهزة ' + a.device_count + (a.devices_allowed? ' / ' + a.devices_allowed : ''));
    if (a.plan.top_locked.length) {
      var lk = el('div','locked','مقفول: ' + a.plan.top_locked.map(function(x){return x.label;}).join(' · '));
      tdPlan.appendChild(lk);
    }
    tr.appendChild(tdPlan);
    tb.appendChild(tr);
    a.devices.forEach(function(dv){
      var dtr = el('tr','dev');
      dtr.appendChild(el('td', null, dv.client_name || 'جهاز'));
      dtr.appendChild(el('td','mono', dv.machine_id));
      dtr.appendChild(el('td','dim', fmt(dv.registered_at)));
      dtr.appendChild(el('td', null, dv.expiry || 'بدون انتهاء'));
      var s = el('td'); s.appendChild(badge(dv.state)); dtr.appendChild(s);
      dtr.appendChild(el('td','dim', fmt(dv.last_seen)));
      dtr.appendChild(el('td','dim', dv.type || ''));
      tb.appendChild(dtr);
    });
  });
}
document.getElementById('go').onclick = function(){ T = document.getElementById('tok').value.trim(); load(); };
document.getElementById('tok').addEventListener('keydown', function(e){ if(e.key==='Enter'){ document.getElementById('go').click(); } });
if (T) load();
</script></body></html>`;
}

module.exports = { snapshot, page, planOf, stateOf };
