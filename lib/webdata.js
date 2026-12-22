'use strict';
/*
 * أرقام الويب المشتقّة من نفس مصادر الكمبيوتر — مصدر واحد بدل حساب مكرر في الصفحة.
 *
 * المشكلة اللي الملف ده بيحلها: صفحة الويب كانت بتحسب المديونيات والخزنة والمديونية من
 * عمود Balance في جدول customers، والعمود ده مش موجود في قاعدة الكمبيوتر أصلاً:
 * Customers.Balance في MizanCore/MizanApp.Core.Models/Models.cs خاصية [Ignore] بتتحسب من
 * مجاميع (TotalPurchases/TotalPaid/TotalAdjustments) استعلامات الشاشات هي اللي بتجيبها،
 * وReadAllPaged<Customer> بينفّذ SELECT * FROM customers فبيرجع OpeningBalance بس.
 * فكانت كل أرصدة العملاء على الويب = الرصيد الافتتاحي، والخزنة = صفر لو مفيش وردية مفتوحة.
 *
 * كل دالة هنا بتطابق استعلام الكمبيوتر اللي بيغذّي نفس الشاشة، بالحرف:
 *  - computeLedger  ← MainWindow.xaml.cs/LoadDashboardMetricsAsync (رصيد الدرج، ديون السوق، أرباح اليوم)
 *  - customerBalances ← DbManager.Schema.cs/CREATE VIEW v_customer_balances_live
 *  - pendingInvoices ← DbManager.Transactions.cs/GetPendingInvoices + PendingInvoicesWindow (تجميع بالفاتورة)
 *  - openCarsCount  ← DbManager.DaySummary.cs/GetDaySummary
 */

const CASH_ACCOUNTS = ['1110', '1111', '1112'];
const CASH_CUSTOMER = 'عميل نقدي';

/* نفس JournalReferencePatterns في MizanCore: مراجع القيود المستبعدة من الأرصدة. */
const REF_CANCELLED = '-CANCELED';
const REF_CLOSE = '-CLOSE';
const REF_YEAR_OPEN = 'YEAR-OPEN-';

const num = v => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
};

/** تقريب المبالغ زي RoundingPolicy.RoundMoney: خانتان عشريتان، AwayFromZero. */
function round2(v) {
    const n = num(v);
    const sign = n < 0 ? -1 : 1;
    return sign * Math.round(Math.abs(n) * 100 + 1e-9) / 100;
}

/* ---------- قراءة أقسام المرجعيات (نفس تخزين lib/sync.js) ---------- */

async function readSection(redis, key, section) {
    const meta = await redis.get(`ref:${key}:sec:${section}`);
    if (!meta || !Number(meta.parts)) return null;
    let text = '';
    for (let i = 0; i < Number(meta.parts); i++) {
        let chunk = await redis.get(`ref:${key}:${section}:${i}`);
        if (typeof chunk !== 'string') chunk = JSON.stringify(chunk);
        if (chunk.startsWith('J')) chunk = chunk.slice(1);
        text += chunk;
    }
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

async function sectionVersions(redis, key, sections) {
    const out = {};
    for (const s of sections) {
        const meta = await redis.get(`ref:${key}:sec:${s}`);
        out[s] = meta && meta.version ? String(meta.version) : (meta ? `p${meta.parts}` : '-');
    }
    return out;
}

/* ---------- شكل صفوف الأستاذ ----------
 * الكمبيوتر بيرفع الأقسام كمصفوفات صفوف (List<object[]>) مش كائنات:
 *   ChartOfAccounts  : [id, account_code, account_name, account_type, is_active, has_lines]
 *   JournalEntries   : [id, "yyyy-MM-dd", reference_number, description, created_by]
 *   JournalEntryLines: [id, entry_id, account_id, debit, credit, description]
 * وبنقبل الكائنات كمان لو النسخة اللي بترفع بقت تبعت مفاتيح بأسمائها.
 */
const isObj = r => r && typeof r === 'object' && !Array.isArray(r);

function accounts(rows) {
    return (Array.isArray(rows) ? rows : []).map(r => isObj(r)
        ? { id: num(r.Id ?? r.id), code: String(r.AccountCode ?? r.account_code ?? r.code ?? ''), name: String(r.AccountName ?? r.account_name ?? '') }
        : { id: num(r[0]), code: String(r[1] ?? ''), name: String(r[2] ?? '') });
}

function entries(rows) {
    return (Array.isArray(rows) ? rows : []).map(r => isObj(r)
        ? { id: num(r.Id ?? r.id), date: String(r.EntryDate ?? r.entry_date ?? r.Date ?? r.d ?? '').slice(0, 10), ref: String(r.ReferenceNumber ?? r.reference_number ?? '') }
        : { id: num(r[0]), date: String(r[1] ?? '').slice(0, 10), ref: String(r[2] ?? '') });
}

function lines(rows) {
    return (Array.isArray(rows) ? rows : []).map(r => isObj(r)
        ? { entryId: num(r.EntryId ?? r.entry_id), accountId: num(r.AccountId ?? r.account_id), debit: num(r.DebitAmount ?? r.debit_amount ?? r.Debit), credit: num(r.CreditAmount ?? r.credit_amount ?? r.Credit) }
        : { entryId: num(r[1]), accountId: num(r[2]), debit: num(r[3]), credit: num(r[4]) });
}

/* ---------- الأستاذ: الخزنة والمديونيات وأرباح اليوم ---------- */

/**
 * نفس استعلام لوحة الديسكتوب (LoadDashboardMetricsAsync):
 *   NetDrawer        = مدين-دائن على 1110/1111/1112، بلا CANCELED وبلا YEAR-OPEN
 *   TotalReceivables = مدين-دائن على 1120%، بنفس الاستبعاد
 *   TodayProfit      = قيود اليوم على حسابات 4xxx/5xxx بقواعد الاستعلام نفسه
 */
function computeLedger(accRows, entryRows, lineRows) {
    const acc = accounts(accRows);
    const ent = entries(entryRows);
    const lin = lines(lineRows);
    if (!acc.length || !ent.length || !lin.length) return { hasData: false };

    const codeById = new Map(acc.map(a => [a.id, a.code]));
    const entryById = new Map(ent.map(e => [e.id, e]));

    let cash = 0;
    let receivables = 0;
    const profitByDay = new Map();

    for (const l of lin) {
        const e = entryById.get(l.entryId);
        if (!e) continue;
        const ref = e.ref || '';
        const code = codeById.get(l.accountId) || '';
        const isCanceled = ref.indexOf(REF_CANCELLED) >= 0;
        const isClose = ref.indexOf(REF_CLOSE) >= 0;
        const isYearOpen = ref.indexOf(REF_YEAR_OPEN) === 0;

        if (!isCanceled && !isYearOpen) {
            if (CASH_ACCOUNTS.indexOf(code) >= 0) cash += l.debit - l.credit;
            if (code.indexOf('1120') === 0) receivables += l.debit - l.credit;
        }

        // أرباح اليوم: نفس شروط استعلام اللوحة (بلا CANCELED وبلا قيود الإقفال).
        if (!isCanceled && !isClose && e.date) {
            let delta = 0;
            if (code === '4120' || code === '4130') delta = l.credit - l.debit;
            else if (code === '5120') delta = -(l.debit - l.credit);
            else if (code === '4150' || code === '4220') delta = l.credit - l.debit;
            else if (code.indexOf('4') === 0 && ['4120', '4130', '4160', '4140'].indexOf(code) < 0) delta = l.credit - l.debit;
            else if (code === '4160' || code === '4140') delta = -(l.debit - l.credit);
            else if (code.indexOf('5') === 0) delta = -(l.debit - l.credit);
            if (delta) profitByDay.set(e.date, num(profitByDay.get(e.date)) + delta);
        }
    }

    return {
        hasData: true,
        cash: round2(cash),
        receivables: round2(receivables),
        profitByDay,
        profitOn: (d) => round2(profitByDay.get(String(d || '').slice(0, 10)) || 0),
    };
}

/**
 * أرقام الأستاذ مع كاش Redis: مفتاحها بصمات أقسام المرجعيات، فبتتحسب مرة واحدة
 * لكل نسخة من الأستاذ بدل ما تقرأ ملايين السطور في كل فتح صفحة.
 */
async function ledgerFigures(redis, key, ttlSeconds = 86400) {
    const sections = ['ChartOfAccounts', 'JournalEntries', 'JournalEntryLines'];
    const v = await sectionVersions(redis, key, sections);
    const cacheKey = `webleg:${key}:${v.ChartOfAccounts}:${v.JournalEntries}:${v.JournalEntryLines}`;
    try {
        const hit = await redis.get(cacheKey);
        if (hit && typeof hit === 'object' && hit.hasData) {
            hit.profitOn = (d) => round2((hit.profitByDay || {})[String(d || '').slice(0, 10)] || 0);
            return hit;
        }
    } catch { /* كاش بايظ: بنحسب من جديد */ }

    const [acc, ent, lin] = await Promise.all(sections.map(s => readSection(redis, key, s)));
    const fig = computeLedger(acc, ent, lin);
    if (fig.hasData) {
        const flat = { hasData: true, cash: fig.cash, receivables: fig.receivables, profitByDay: Object.fromEntries(fig.profitByDay) };
        try { await redis.set(cacheKey, flat, { ex: ttlSeconds }); } catch { /* التخزين اختياري */ }
        fig.profitByDay = new Map(Object.entries(flat.profitByDay));
    }
    return fig;
}

/* ---------- أرصدة العملاء ---------- */

/**
 * نفس معادلة العرض v_customer_balances_live:
 *   الرصيد = الافتتاحي (بإشارته) + المبيعات (Value + TaxAmount) − (المدفوع مع الفاتورة + سندات التحصيل)
 * بلا العميل النقدي، وبعد آخر إقفال سنة ساري فقط.
 * المجموعات اللي مش في اللقطة (archived_transactions, settlements) مش داخلة — مكتوب في التقرير.
 */
function lastCloseDate(closedYears, logicalDate) {
    const years = (Array.isArray(closedYears) ? closedYears : []).map(y => num(isObj(y) ? (y.Year ?? y.year) : y)).filter(y => y > 1900);
    if (!years.length) return '2000-01-01';
    const max = Math.max.apply(null, years);
    const d = `${max}-12-31`;
    return d <= String(logicalDate || '').slice(0, 10) ? d : '2000-01-01';
}

/* ---------- أقسام الأرشيف والتسويات (بناء 46) ----------
 * الكمبيوتر بقى بيرفع في نفس الحمولة: archived_sales / archived_collections / settlements
 * ومعاهم _meta (Version/Chunk/Complete) وسكيلار balance_cutoff_date.
 * المبالغ بالجنيه بنفس دقة numeric(18,4)، والتواريخ أول ١٠ حروف (YYYY-MM-DD).
 * العقد الكامل في CHANGES_ARCHIVE_SNAPSHOT_AR (نفس أسماء أعمدة قاعدة الكمبيوتر).
 */

const truthy = v => v === true || v === 1 || v === 'true' || v === 'True';

const date10 = v => String(v || '').slice(0, 10);

function archivedSales(rows) {
    return (Array.isArray(rows) ? rows : []).map(r => ({
        id: num(r.Id ?? r.id),
        invoiceNo: String(r.InvoiceNo ?? r.invoiceNo ?? ''),
        customer: String(r.Customer ?? r.customer ?? '').trim(),
        date: date10(r.Date ?? r.date),
        value: num(r.Value ?? r.value),
        tax: num(r.TaxAmount ?? r.taxAmount),
        paid: num(r.PaidAmount ?? r.paidAmount),
        remaining: num(r.RemainingAmount ?? r.remainingAmount),
        isReturn: truthy(r.IsReturn ?? r.isReturn),
        isCanceled: truthy(r.IsCanceled ?? r.isCanceled),
    }));
}

function archivedCollections(rows) {
    return (Array.isArray(rows) ? rows : []).map(r => ({
        id: num(r.Id ?? r.id),
        receiptNo: String(r.ReceiptNo ?? r.receiptNo ?? ''),
        customer: String(r.Customer ?? r.customer ?? '').trim(),
        date: date10(r.Date ?? r.date),
        amount: num(r.Amount ?? r.amount),
        isCanceled: truthy(r.IsCanceled ?? r.isCanceled),
    }));
}

function settlements(rows) {
    return (Array.isArray(rows) ? rows : []).map(r => ({
        id: num(r.Id ?? r.id),
        settlementNo: String(r.SettlementNo ?? r.settlementNo ?? ''),
        date: date10(r.Date ?? r.date),
        customer: String(r.CustomerName ?? r.customerName ?? '').trim(),
        supplier: String(r.SupplierName ?? r.supplierName ?? '').trim(),
        type: String(r.SettlementType ?? r.settlementType ?? '').trim().toLowerCase(),
        amount: num(r.Amount ?? r.amount),
        description: String(r.Description ?? r.description ?? ''),
    }));
}

/**
 * أثر التسوية على رصيد العميل (نفس اتجاه v_customer_balances_live):
 *   credit_note / bad_debt / contra → −Amount     |     debit_note → +Amount
 * واتجاه مستحق المورد معكوس عمداً (GetPayablesAgingReport).
 */
function settlementCustomerEffect(type, amount) {
    switch (String(type || '').toLowerCase()) {
    case 'credit_note':
    case 'bad_debt':
    case 'contra':
        return -num(amount);
    case 'debit_note':
        return num(amount);
    default:
        return 0;
    }
}

function settlementSupplierEffect(type, amount) {
    switch (String(type || '').toLowerCase()) {
    case 'credit_note':
        return -num(amount);
    case 'contra':
    case 'debit_note':
        return num(amount);
    default:
        return 0;
    }
}

/** مستحق المورد من التسويات — بلا فلترة بتاريخ الإقفال (كل التسويات بتتخصم من المستحق). */
function supplierSettlementNet(settlementRows, supplierName) {
    const name = String(supplierName || '').trim();
    let total = 0;
    for (const s of settlements(settlementRows)) {
        if (name && s.supplier !== name) continue;
        total += settlementSupplierEffect(s.type, s.amount);
    }
    return round2(total);
}

/* ---------- بروتوكول المقاطع ---------- */

const chunkKey = (key, section) => `snapchunk:${key}:${section}`;

function mergeById(base, incoming) {
    const byId = new Map();
    const noId = [];
    for (const row of Array.isArray(base) ? base : []) {
        const id = num(row && (row.Id ?? row.id));
        if (id) byId.set(id, row); else noId.push(row);
    }
    for (const row of Array.isArray(incoming) ? incoming : []) {
        const id = num(row && (row.Id ?? row.id));
        if (id) byId.set(id, row); else noId.push(row);
    }
    return [...byId.values(), ...noId];
}

/**
 * قسم ممكن ييجي على مقاطع (حد ٥٠٠٠ صف). القاعدة:
 *  - مفيش _meta  → القسم اتبعت كامل، والسيرفر استبدل المصفوفة: خُد اللقطة زي ما هي.
 *  - فيه _meta   → اجمع صفوف نفس Version بالمعرّف، ولسه ما تحسبش على مجموعة ناقصة:
 *                  استخدم آخر مجموعة كاملة (Complete = true) لحد ما النسخة الحالية تكتمل،
 *                  ولما Complete = true بدّل المخزون بالمجموعة المجمّعة.
 * النتيجة: الأرصدة ما بتتحسبش أبداً على أرشيف نصّه وصل، والحذف من الأرشيف بيوصل عند اكتمال النسخة.
 */
async function resolveSection(redis, key, section, snapshotRows, meta) {
    const rows = Array.isArray(snapshotRows) ? snapshotRows : [];
    if (!meta || !meta.Version) {
        return { rows, complete: true, version: null, usedLastComplete: false };
    }

    const version = String(meta.Version);
    const complete = truthy(meta.Complete);
    let state = null;
    try {
        state = await redis.get(chunkKey(key, section));
        if (typeof state === 'string') state = JSON.parse(state);
    } catch { state = null; }
    if (!state || typeof state !== 'object') state = {};

    const pending = state.pending && String(state.pending.version) === version
        ? { version, rows: mergeById(state.pending.rows, rows) }
        : { version, rows: mergeById([], rows) };

    if (complete) {
        state.lastComplete = { version, rows: pending.rows };
        state.pending = null;
        try { await redis.set(chunkKey(key, section), JSON.stringify(state)); } catch { /* التخزين اختياري */ }
        return { rows: pending.rows, complete: true, version, usedLastComplete: false };
    }

    state.pending = pending;
    try { await redis.set(chunkKey(key, section), JSON.stringify(state)); } catch { /* التخزين اختياري */ }
    const last = state.lastComplete && Array.isArray(state.lastComplete.rows) ? state.lastComplete.rows : null;
    return {
        rows: last || pending.rows,
        complete: false,
        version,
        usedLastComplete: !!last,
        rowsSoFar: pending.rows.length,
        totalRows: num(meta.TotalRows) || null,
    };
}

/** تاريخ الإقفال الساري: balance_cutoff_date من اللقطة، وإلا آخر سنة مقفولة (نفس last_close). */
function balanceCutoff(cutoffDate, closedYears, logicalDate) {
    const c = date10(cutoffDate);
    if (c && c !== '0000-00-00') return c;
    return lastCloseDate(closedYears, logicalDate);
}

/**
 * أرصدة العملاء — معادلة v_customer_balances_live و GetOverLimitCustomers بالحرف:
 *   الرصيد = الافتتاحي (بإشارته)
 *          + Σ (Value + TaxAmount) للحركات الحية بعد balance_cutoff_date
 *          + Σ (Value + TaxAmount) لـ archived_sales اللي IsCanceled = false
 *          − Σ PaidAmount للحركات الحية بعد الإقفال
 *          − Σ PaidAmount لـ archived_sales اللي IsCanceled = false
 *          − Σ Amount للتحصيلات الحية بعد الإقفال
 *          − Σ Amount لـ archived_collections اللي IsCanceled = false
 *          + Σ أثر التسويات (CustomerName = العميل و Date > الإقفال)
 * بلا العميل النقدي.
 */
function customerBalances({
    customers, sales, collections, closedYears, logicalDate,
    archivedSales: archivedSalesRows, archivedCollections: archivedCollectionsRows,
    settlements: settlementRows, cutoffDate,
}) {
    const close = balanceCutoff(cutoffDate, closedYears, logicalDate);
    const afterClose = d => date10(d) > close;

    const totals = new Map();
    const row = n => {
        if (!totals.has(n)) totals.set(n, { sales: 0, paid: 0, collections: 0, archivedSales: 0, archivedPaid: 0, archivedCollections: 0, settlements: 0 });
        return totals.get(n);
    };

    for (const s of Array.isArray(sales) ? sales : []) {
        const name = String(s.Customer || s.customer || '').trim();
        if (!name || name === CASH_CUSTOMER) continue;
        if (!afterClose(s.Date || s.date)) continue;
        if (truthy(s.IsCanceled ?? s.isCanceled)) continue;
        const r = row(name);
        r.sales += num(s.Value ?? s.value) + num(s.TaxAmount ?? s.taxAmount);
        r.paid += num(s.PaidAmount ?? s.paidAmount);
    }
    for (const c of Array.isArray(collections) ? collections : []) {
        const name = String(c.Customer || c.customer || '').trim();
        if (!name || name === CASH_CUSTOMER) continue;
        if (!afterClose(c.Date || c.date)) continue;
        if (truthy(c.IsCanceled ?? c.isCanceled)) continue;
        row(name).collections += num(c.Amount ?? c.amount);
    }
    for (const a of archivedSales(archivedSalesRows)) {
        if (!a.customer || a.customer === CASH_CUSTOMER || a.isCanceled) continue;
        const r = row(a.customer);
        r.archivedSales += a.value + a.tax;
        r.archivedPaid += a.paid;
    }
    for (const a of archivedCollections(archivedCollectionsRows)) {
        if (!a.customer || a.customer === CASH_CUSTOMER || a.isCanceled) continue;
        row(a.customer).archivedCollections += a.amount;
    }
    for (const st of settlements(settlementRows)) {
        if (!st.customer || st.customer === CASH_CUSTOMER) continue;
        if (!afterClose(st.date)) continue;
        row(st.customer).settlements += settlementCustomerEffect(st.type, st.amount);
    }

    const out = new Map();
    const empty = { sales: 0, paid: 0, collections: 0, archivedSales: 0, archivedPaid: 0, archivedCollections: 0, settlements: 0 };
    for (const c of Array.isArray(customers) ? customers : []) {
        const name = String(c.Name || c.name || '').trim();
        if (!name || name === CASH_CUSTOMER) continue;
        const opening = num(c.OpeningBalance ?? c.openingBalance);
        const signedOpening = String(c.OpeningBalanceType || c.openingBalanceType || '') === 'له (دائن)' ? -opening : opening;
        const t = totals.get(name) || empty;
        out.set(name, {
            name,
            opening: round2(signedOpening),
            sales: round2(t.sales),
            paid: round2(t.paid),
            collections: round2(t.collections),
            archivedSales: round2(t.archivedSales),
            archivedPaid: round2(t.archivedPaid),
            archivedCollections: round2(t.archivedCollections),
            settlements: round2(t.settlements),
            balance: round2(signedOpening + t.sales + t.archivedSales - (t.paid + t.archivedPaid + t.collections + t.archivedCollections) + t.settlements),
        });
    }
    return { byName: out, lastClose: close };
}

/* ---------- الفواتير الآجلة ---------- */

/**
 * نفس GetPendingInvoices + تجميع PendingInvoicesWindow:
 *   RemainingAmount > 0.01، بلا العميل النقدي، صف واحد لكل رقم فاتورة.
 * (archived_transactions مش في اللقطة؛ الفواتير المؤرشفة بمديونية مش ظاهرة هنا.)
 */
function pendingInvoices(sales) {
    const byInvoice = new Map();
    for (const s of Array.isArray(sales) ? sales : []) {
        const customer = String(s.Customer || s.customer || '').trim();
        if (customer === CASH_CUSTOMER) continue;
        const remaining = num(s.RemainingAmount ?? s.remainingAmount);
        if (remaining <= 0.01) continue;
        const no = String(s.InvoiceNo || s.invoiceNo || '');
        if (!byInvoice.has(no)) {
            byInvoice.set(no, {
                invoiceNo: no,
                date: String(s.Date || s.date || '').slice(0, 10),
                customer,
                total: 0,
                paid: 0,
                remaining: 0,
                items: [],
            });
        }
        const g = byInvoice.get(no);
        g.total += num(s.Value ?? s.value) + num(s.TaxAmount ?? s.taxAmount);
        g.paid += num(s.PaidAmount ?? s.paidAmount);
        g.remaining += remaining;
        const item = String(s.Item || s.item || '');
        if (item) g.items.push(item);
    }
    return Array.from(byInvoice.values())
        .map(g => Object.assign(g, {
            total: round2(g.total),
            paid: round2(g.paid),
            remaining: round2(g.remaining),
            itemsSummary: Array.from(new Set(g.items)).join(' • '),
        }))
        .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/* ---------- سيارات مفتوحة ---------- */

/** نفس GetDaySummary: عدد الحمولات (LoadKey) اللي لسه فيها بضاعة. */
function openCarsCount(floorStock) {
    const keys = new Set();
    for (const f of Array.isArray(floorStock) ? floorStock : []) {
        const q = num(f.QtyRemaining ?? f.qtyRemaining);
        const w = num(f.WeightRemaining ?? f.weightRemaining);
        if (q > 0.01 || w > 0.01) {
            const k = String(f.LoadKey ?? f.loadKey ?? '') || `${f.Supplier ?? f.supplier ?? ''}|${f.Vehicle ?? f.vehicle ?? ''}`;
            keys.add(k);
        }
    }
    return keys.size;
}

/* ---------- الشيكات ---------- */

/**
 * شاشة البنوك على الديسكتوب بتعرض كل الشيكات. اللقطة بتحمل شيكات «تحت التحصيل» بس
 * (CloudSyncManager: GetChecks("under_collection"))، فالمرجعيات هي المصدر الكامل.
 */
async function allChecks(redis, key, snapshotChecks) {
    const rows = await readSection(redis, key, 'Checks');
    if (Array.isArray(rows) && rows.length) return rows;
    return Array.isArray(snapshotChecks) ? snapshotChecks : [];
}

/* ---------- مبيعات اليوم ---------- */

/** نفس استعلام اللوحة: الصافي، الإجمالي، والمرتجعات لليومية. */
function daySales(sales, day) {
    const d = String(day || '').slice(0, 10);
    let net = 0, gross = 0, returns = 0, invoices = new Set();
    for (const s of Array.isArray(sales) ? sales : []) {
        if (String(s.Date || s.date || '').slice(0, 10) !== d) continue;
        const v = num(s.Value ?? s.value);
        const isReturn = s.IsReturn === true || s.IsReturn === 1 || s.IsReturn === 'true';
        net += v;
        if (isReturn) returns += Math.abs(v); else gross += v;
        const no = String(s.InvoiceNo || s.invoiceNo || '');
        if (no) invoices.add(no);
    }
    return { net: round2(net), gross: round2(gross), returns: round2(returns), invoices: invoices.size };
}

module.exports = {
    CASH_CUSTOMER,
    readSection,
    sectionVersions,
    accounts,
    entries,
    lines,
    computeLedger,
    ledgerFigures,
    customerBalances,
    archivedSales,
    archivedCollections,
    settlements,
    settlementCustomerEffect,
    settlementSupplierEffect,
    supplierSettlementNet,
    resolveSection,
    mergeById,
    balanceCutoff,
    pendingInvoices,
    openCarsCount,
    allChecks,
    daySales,
    lastCloseDate,
    round2,
};
