'use strict';
/*
 * التقارير المركّبة على السيرفر (المرحلة 3 من خطة الويب).
 * كل تقرير دالة صافية: بتاخد صفوف لقطة السحابة + الفترة، وبترجّع صفوف وإجماليات.
 * مفيش أي حالة داخلية ولا قراءة من قاعدة — عشان الاختبار يقدر يشغّلها على بيانات مصنوعة.
 *
 * قاعدة صاحب العمل: الشاشات عرض بس. التقارير هنا قراءة، والكتابة من الكمبيوتر.
 */

const money = v => Math.round((Number(v) || 0) * 100) / 100;

// قيمة الصف: الفواتير في اللقطة بتحمل Value، وبعض النسخ بتحمل GrandTotal — بنقرأ الاتنين.
const rowValue = r => Number((r && (r.Value ?? r.value ?? r.GrandTotal ?? r.grandtotal)) || 0);
const dayOf = v => String(v || '').slice(0, 10);

function inRange(row, from, to, field = 'Date') {
    const d = dayOf(row && row[field]);
    if (!d) return false;
    if (from && d < from) return false;
    if (to && d > to) return false;
    return true;
}

// ===== 1) ملخص اليوم =====
const daySummary = {
    key: 'day',
    title: 'ملخص اليوم',
    roles: ['admin', 'manager', 'accountant', 'viewer'],
    run(data, { from, to }) {
        const sales = data.sales.filter(r => inRange(r, from, to) && !r.IsReturn);
        const returns = data.sales.filter(r => inRange(r, from, to) && r.IsReturn);
        const collections = data.collections.filter(r => inRange(r, from, to));
        const expenses = data.expenses.filter(r => inRange(r, from, to));

        // «المبيعات» قيمة الفواتير، مش نقد داخل الدرج. النقد الداخل = المدفوع على الفواتير + سندات القبض.
        // الفصل ده مقصود: قبل كده كان الرقم بيتبان صفر لو مفيش سندات، والمدير يفهمه إن مفيش تحصيل.
        const invoicePaid = money(sales.reduce((a, r) => a + (Number(r.PaidAmount ?? r.paidamount) || 0), 0));
        const cashCollections = money(collections.reduce((a, r) => a + (Number(r.Amount) || 0), 0));
        const cashExpenses = money(Math.abs(expenses.reduce((a, r) => a + (Number(r.Amount) || 0), 0)));

        const rows = [
            { label: 'مبيعات (قيمة الفواتير)', value: money(sales.reduce((a, r) => a + rowValue(r), 0)), note: 'قيمة الفواتير نفسها، مش نقد داخل الدرج' },
            { label: 'مرتجعات (قيمة)', value: money(-Math.abs(returns.reduce((a, r) => a + rowValue(r), 0))), note: 'قيمة المرتجعات' },
            { label: 'مدفوع نقداً على الفواتير', value: invoicePaid, note: 'الجزء المدفوع من الفواتير' },
            { label: 'تحصيلات سندات القبض', value: cashCollections, note: 'سندات قبض مسجّلة في الفترة' },
            { label: 'مصروفات نقدية', value: money(-cashExpenses), note: 'مصروفات خارجة من الدرج' },
        ];
        rows.push({
            label: 'صافي الحركة النقدية',
            value: money(invoicePaid + cashCollections - cashExpenses),
            note: 'مدفوع الفواتير + سندات القبض - المصروفات',
            strong: true,
        });
        return { columns: [{ field: 'label', label: 'البند' }, { field: 'value', label: 'المبلغ', type: 'money' }, { field: 'note', label: 'من إيه' }], rows, count: rows.length };
    },
};

// ===== 2) ميزان المراجعة =====
const trialBalance = {
    key: 'tb',
    title: 'ميزان المراجعة',
    roles: ['admin', 'manager', 'accountant'],
    run(data, { from, to }) {
        const byId = new Map();
        for (const a of data.accounts) {
            byId.set(Number(a.Id ?? a.id), { code: a.AccountCode ?? a.account_code, name: a.AccountName ?? a.account_name });
        }

        const entryDate = new Map();
        for (const e of data.entries) entryDate.set(Number(e.Id ?? e.id), dayOf(e.EntryDate ?? e.entry_date));

        const acc = new Map();
        for (const l of data.lines) {
            const entryId = Number(l.EntryId ?? l.entry_id);
            const d = entryDate.get(entryId);
            if (!d) continue; // قيد خارج نافذة اللي نزل
            if (from && d < from) continue;
            if (to && d > to) continue;
            const accId = Number(l.AccountId ?? l.account_id);
            const meta = byId.get(accId) || { code: String(accId), name: '' };
            const cur = acc.get(meta.code) || { code: meta.code, name: meta.name, debit: 0, credit: 0 };
            cur.debit += Number(l.DebitAmount ?? l.debit_amount) || 0;
            cur.credit += Number(l.CreditAmount ?? l.credit_amount) || 0;
            acc.set(meta.code, cur);
        }

        const rows = [...acc.values()]
            .map(r => ({
                AccountCode: r.code,
                AccountName: r.name,
                Debit: money(r.debit),
                Credit: money(r.credit),
                Balance: money(r.debit - r.credit),
            }))
            .filter(r => r.Debit !== 0 || r.Credit !== 0)
            .sort((a, b) => String(a.AccountCode).localeCompare(String(b.AccountCode)));

        const totals = {
            debit: money(rows.reduce((a, r) => a + r.Debit, 0)),
            credit: money(rows.reduce((a, r) => a + r.Credit, 0)),
        };
        return {
            columns: [
                { field: 'AccountCode', label: 'الكود', type: 'ltr' },
                { field: 'AccountName', label: 'الحساب' },
                { field: 'Debit', label: 'مدين', type: 'money' },
                { field: 'Credit', label: 'دائن', type: 'money' },
                { field: 'Balance', label: 'الرصيد', type: 'money' },
            ],
            rows,
            totals,
            count: rows.length,
        };
    },
};

// ===== 3) الأرباح والخسائر =====
const profitLoss = {
    key: 'pl',
    title: 'الأرباح والخسائر',
    roles: ['admin', 'manager', 'accountant'],
    run(data, { from, to }) {
        const byId = new Map();
        for (const a of data.accounts) byId.set(Number(a.Id ?? a.id), a);

        const entryDate = new Map();
        for (const e of data.entries) entryDate.set(Number(e.Id ?? e.id), dayOf(e.EntryDate ?? e.entry_date));

        const groups = { revenue: 0, cost: 0, expense: 0, other: 0 };
        for (const l of data.lines) {
            const d = entryDate.get(Number(l.EntryId ?? l.entry_id));
            if (!d) continue;
            if (from && d < from) continue;
            if (to && d > to) continue;
            const a = byId.get(Number(l.AccountId ?? l.account_id));
            if (!a) continue;
            const code = String((a.AccountCode ?? a.account_code) || '');
            const net = (Number(l.CreditAmount ?? l.credit_amount) || 0) - (Number(l.DebitAmount ?? l.debit_amount) || 0);
            if (code.startsWith('4')) groups.revenue += net;
            else if (code.startsWith('5')) groups.expense += -net;
            else if (code.startsWith('2')) groups.other += -net;
            else groups.cost += 0;
        }

        const rows = [
            { label: 'الإيرادات', value: money(groups.revenue) },
            { label: 'تكلفة المبيعات والمصروفات', value: money(-groups.expense) },
            { label: 'صافي الربح', value: money(groups.revenue - groups.expense), strong: true },
        ];
        return { columns: [{ field: 'label', label: 'البند' }, { field: 'value', label: 'المبلغ', type: 'money' }], rows, count: rows.length };
    },
};

// ===== 4) أعمار الديون =====
const aging = {
    key: 'aging',
    title: 'أعمار الديون',
    roles: ['admin', 'manager', 'accountant'],
    run(data) {
        const buckets = new Map();
        const today = new Date();
        for (const s of data.sales) {
            if (s.IsReturn) continue;
            const remaining = Number(s.RemainingAmount ?? s.remainingamount) || 0;
            if (remaining <= 0) continue;
            const d = dayOf(s.Date);
            const age = d ? Math.floor((today - new Date(d + 'T00:00:00')) / 86400000) : 0;
            const key = age <= 30 ? '0-30 يوم' : age <= 60 ? '31-60 يوم' : age <= 90 ? '61-90 يوم' : 'أكثر من 90 يوم';
            const cur = buckets.get(key) || { label: key, value: 0, count: 0 };
            cur.value += remaining;
            cur.count += 1;
            buckets.set(key, cur);
        }

        const order = ['0-30 يوم', '31-60 يوم', '61-90 يوم', 'أكثر من 90 يوم'];
        const rows = order.map(k => buckets.get(k) || { label: k, value: 0, count: 0 })
            .map(r => ({ label: r.label, value: money(r.value), count: r.count }));
        rows.push({ label: 'الإجمالي', value: money(rows.reduce((a, r) => a + r.value, 0)), count: rows.reduce((a, r) => a + r.count, 0), strong: true });
        return {
            columns: [
                { field: 'label', label: 'الفئة' },
                { field: 'count', label: 'عدد الفواتير', type: 'number' },
                { field: 'value', label: 'المتبقي', type: 'money' },
            ],
            rows,
            count: rows.length,
        };
    },
};


// ===== 5) كشف حساب بمدى =====
const statement = {
    key: 'statement',
    title: 'كشف حساب بمدى',
    roles: ['admin', 'manager', 'accountant', 'viewer'],
    run(data, { from, to, party, partyType }) {
        const isSupplier = String(partyType || 'customer') === 'supplier';
        const movements = [];

        if (isSupplier) {
            for (const p of data.purchases) {
                if (!inRange(p, from, to)) continue;
                if (party && String(p.Supplier ?? '') !== party) continue;
                movements.push({ Date: dayOf(p.Date), Ref: String(p.InvoiceNo ?? ''), Desc: 'فاتورة مشتريات', Debit: 0, Credit: money(rowValue(p)) });
            }
        } else {
            for (const s2 of data.sales) {
                if (!inRange(s2, from, to)) continue;
                if (party && String(s2.Customer ?? '') !== party) continue;
                const v = rowValue(s2);
                if (s2.IsReturn) {
                    movements.push({ Date: dayOf(s2.Date), Ref: String(s2.InvoiceNo ?? ''), Desc: 'مرتجع', Debit: 0, Credit: money(Math.abs(v)) });
                } else {
                    movements.push({ Date: dayOf(s2.Date), Ref: String(s2.InvoiceNo ?? ''), Desc: 'فاتورة بيع', Debit: money(v), Credit: 0 });
                }
            }
            for (const c of data.collections) {
                if (!inRange(c, from, to)) continue;
                if (party && String(c.Customer ?? '') !== party) continue;
                movements.push({ Date: dayOf(c.Date), Ref: String(c.ReceiptNo ?? ''), Desc: 'سند تحصيل', Debit: 0, Credit: money(c.Amount) });
            }
        }

        movements.sort((a, b) => String(a.Date).localeCompare(String(b.Date)));
        let running = 0;
        for (const m of movements) {
            running = money(running + m.Debit - m.Credit);
            m.Balance = running;
        }

        return {
            columns: [
                { field: 'Date', label: 'التاريخ', type: 'date' },
                { field: 'Ref', label: 'المستند', type: 'ltr' },
                { field: 'Desc', label: 'البيان' },
                { field: 'Debit', label: 'مدين', type: 'money' },
                { field: 'Credit', label: 'دائن', type: 'money' },
                { field: 'Balance', label: 'الرصيد', type: 'money' },
            ],
            rows: movements,
            totals: { debit: money(movements.reduce((a, m) => a + m.Debit, 0)), credit: money(movements.reduce((a, m) => a + m.Credit, 0)), balance: running },
            count: movements.length,
        };
    },
};

// ===== 6) قائمة المركز المالي (IFRS) =====
const ifrs = {
    key: 'ifrs',
    title: 'المركز المالي (IFRS)',
    roles: ['admin', 'manager', 'accountant'],
    run(data, { from, to }) {
        const byId = new Map();
        for (const a of data.accounts) byId.set(Number(a.Id ?? a.id), a);
        const entryDate = new Map();
        for (const e of data.entries) entryDate.set(Number(e.Id ?? e.id), dayOf(e.EntryDate ?? e.entry_date));

        const g = { assets: 0, liabilities: 0, equity: 0, revenue: 0, expense: 0 };
        for (const l of data.lines) {
            const d = entryDate.get(Number(l.EntryId ?? l.entry_id));
            if (!d) continue;
            if (to && d > to) continue; // المركز المالي تراكمي لحد تاريخ، مش مدى
            const a = byId.get(Number(l.AccountId ?? l.account_id));
            if (!a) continue;
            const code = String((a.AccountCode ?? a.account_code) || '');
            const net = (Number(l.DebitAmount ?? l.debit_amount) || 0) - (Number(l.CreditAmount ?? l.credit_amount) || 0);
            if (code.startsWith('1')) g.assets += net;
            else if (code.startsWith('2')) g.liabilities += -net;
            else if (code.startsWith('3')) g.equity += -net;
            else if (code.startsWith('4')) g.revenue += -net;
            else if (code.startsWith('5')) g.expense += net;
        }

        const profit = money(g.revenue - g.expense);
        const rows = [
            { label: 'الأصول', value: money(g.assets) },
            { label: 'الالتزامات', value: money(g.liabilities) },
            { label: 'حقوق الملكية', value: money(g.equity) },
            { label: 'صافي الربح', value: profit, strong: true },
            { label: 'حقوق الملكية + الربح', value: money(g.equity + profit) },
            { label: 'الفرق (أصول - التزامات - حقوق)', value: money(g.assets - g.liabilities - (g.equity + profit)), strong: true },
        ];
        return { columns: [{ field: 'label', label: 'البند' }, { field: 'value', label: 'المبلغ', type: 'money' }], rows, count: rows.length };
    },
};

// ===== 7) تفاصيل الدرج =====
const drawer = {
    key: 'drawer',
    title: 'تفاصيل الدرج',
    roles: ['admin', 'manager', 'accountant'],
    run(data, { from, to }) {
        const cashSales = data.sales
            .filter(r => inRange(r, from, to) && !r.IsReturn && !/إنستاباي|instapay|فودافون|محفظة|بنك|تحويل|شيك|check/i.test(String(r.PaymentMethod ?? '')))
            .reduce((a, r) => a + (Number(r.PaidAmount ?? r.paidamount) || 0), 0);
        const cashCollections = data.collections
            .filter(r => inRange(r, from, to) && !/إنستاباي|instapay|فودافون|محفظة|بنك|تحويل|شيك|check/i.test(String(r.PaymentMethod ?? '')))
            .reduce((a, r) => a + (Number(r.Amount) || 0), 0);
        const cashExpenses = data.expenses
            .filter(r => inRange(r, from, to))
            .reduce((a, r) => a + (Number(r.Amount) || 0), 0);

        const rows = [
            { label: 'مبيعات نقدية', value: money(cashSales) },
            { label: 'تحصيلات نقدية', value: money(cashCollections) },
            { label: 'مصروفات نقدية', value: money(-Math.abs(cashExpenses)) },
            { label: 'المتوقع في الدرج من الحركة', value: money(cashSales + cashCollections - cashExpenses), strong: true },
        ];
        return { columns: [{ field: 'label', label: 'البند' }, { field: 'value', label: 'المبلغ', type: 'money' }], rows, count: rows.length };
    },
};

// ===== 8) الحمولات =====
const loadsReport = {
    key: 'loads',
    title: 'الحمولات',
    roles: ['admin', 'manager', 'accountant', 'viewer'],
    run(data, { from, to }) {
        const rows = (data.loads || [])
            .filter(l => inRange(l, from, to))
            .map(l => ({
                Date: dayOf(l.Date),
                Vehicle: String(l.Vehicle ?? ''),
                Supplier: String(l.Supplier ?? ''),
                Item: String(l.Item ?? ''),
                QtyIn: Number(l.QtyIn ?? 0),
                WeightIn: Number(l.WeightIn ?? 0),
                Freight: money(l.Freight),
                Commission: money(l.Commission),
                Settled: (l.IsSettled === true || l.IsSettled === 1) ? 'مسددة' : 'مفتوحة',
            }));

        return {
            columns: [
                { field: 'Date', label: 'التاريخ', type: 'date' },
                { field: 'Vehicle', label: 'السيارة' },
                { field: 'Supplier', label: 'المورد' },
                { field: 'Item', label: 'الصنف' },
                { field: 'QtyIn', label: 'الكمية', type: 'number' },
                { field: 'WeightIn', label: 'الوزن', type: 'number' },
                { field: 'Freight', label: 'النولون', type: 'money' },
                { field: 'Commission', label: 'العمولة', type: 'money' },
                { field: 'Settled', label: 'الحالة' },
            ],
            rows,
            totals: { commission: money(rows.reduce((a, r) => a + r.Commission, 0)), freight: money(rows.reduce((a, r) => a + r.Freight, 0)) },
            count: rows.length,
        };
    },
};

const REPORTS = [daySummary, trialBalance, profitLoss, aging, statement, ifrs, drawer, loadsReport];
const byKey = new Map(REPORTS.map(r => [r.key, r]));

module.exports = { REPORTS, get: key => byKey.get(String(key || '')) || null };
