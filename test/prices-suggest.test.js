'use strict';
/*
 * اختبار اقتراح السعر من السحابة (GET /api/prices/suggest).
 * التشغيل: NODE_PATH=test/stubs node test/prices-suggest.test.js
 *
 * اللي بيتقاس: نفس قواعد الديسكتوب بالحرف —
 *   آخر سعر بيع للعميل  >  سعر مستوى سعره  >  سعر الصنف الافتراضي،
 * والمستوى المخصَّص للعميل بيفرق عن المستوى الافتراضي، والفاتورة الصفرية مش سعر.
 */
const http = require('http');
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const A_KEY = 'AGENCY-PRICE-KEY';
const B_KEY = 'AGENCY-EMPTY-KEY';

__store.clear();
__store.set(`keyidx:${A_KEY}`, 'owner-p');
__store.set(`terms_accepted:${A_KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`keyidx:${B_KEY}`, 'owner-e');

__store.set(`agency:${A_KEY}`, {
    agency_name: 'وكالة أسعار',
    items: [
        { Name: 'طماطم', DefaultPrice: 10 },
        { Name: 'بصل', DefaultPrice: 7 },
        { Name: 'بطاطس', DefaultPrice: 0 },
    ],
    customers: [
        { Name: 'تاجر جملة', PriceLevelId: 2 },
        { Name: 'تاجر تجزئة', PriceLevelId: 1 },
        { Name: 'تاجر بلا مستوى', PriceLevelId: null },
    ],
    price_levels: [
        { Id: 1, Name: 'تجزئة', IsDefault: true, IsActive: true, SortOrder: 1 },
        { Id: 2, Name: 'جملة', IsDefault: false, IsActive: true, SortOrder: 2 },
        { Id: 3, Name: 'خاص', IsDefault: false, IsActive: true, SortOrder: 3 },
    ],
    item_level_prices: [
        { Item: 'طماطم', LevelId: 1, Price: 12 },
        { Item: 'طماطم', LevelId: 2, Price: 8.5 },
        { Item: 'بصل', LevelId: 2, Price: 6 },
    ],
    last_prices: [
        { c: 'تاجر جملة', i: 'طماطم', p: 8.25, d: '2026-12-01 10:00' },
        { c: 'تاجر تجزئة', i: 'بصل', p: 0, d: '2026-12-02 11:00' },
    ],
});
__store.set(`agency:${B_KEY}`, null);

let pass = 0, fail = 0; const out = [];
const check = (n, c, d) => { if (c) { pass++; out.push('PASS  ' + n); } else { fail++; out.push('FAIL  ' + n + (d !== undefined ? '  <- ' + JSON.stringify(d) : '')); } };

let server, base;
function get(path) {
    return new Promise((resolve, reject) => {
        http.get(base + path, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { /* */ } resolve({ status: res.statusCode, json: j, text: s }); });
        }).on('error', reject);
    });
}

const q = (customer, item, key) => `/api/prices/suggest?key=${encodeURIComponent(key === undefined ? A_KEY : key)}&customer=${encodeURIComponent(customer)}&item=${encodeURIComponent(item)}`;

async function main() {
    server = http.createServer((req, res) => handler(req, res));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = 'http://127.0.0.1:' + server.address().port;

    // 1) بلا كود وكالة
    let r = await get(`/api/prices/suggest?customer=${encodeURIComponent('تاجر جملة')}&item=${encodeURIComponent('طماطم')}`);
    check('بلا كود وكالة -> 400', r.status === 400 && r.json && r.json.success === false, r.json);

    // 2) كود غير معروف
    r = await get(q('تاجر جملة', 'طماطم', 'WRONG'));
    check('كود وكالة غير معروف -> 401', r.status === 401 && r.json && r.json.success === false, r.json);

    // 3) صنف ناقص
    r = await get(`/api/prices/suggest?key=${encodeURIComponent(A_KEY)}&customer=${encodeURIComponent('تاجر جملة')}`);
    check('بلا اسم صنف -> 400', r.status === 400 && r.json && r.json.success === false, r.json);

    // 4) آخر سعر بيع للعميل يغلب مستوى السعر
    r = await get(q('تاجر جملة', 'طماطم'));
    check('آخر سعر بيع يغلب سعر المستوى', r.json && r.json.price === 8.25 && r.json.source === 'last_sale', r.json);
    check('تاريخ آخر سعر راجع مع الرد', r.json && r.json.last_date === '2026-12-01 10:00', r.json);

    // 5) بلا تاريخ شراء: سعر مستوى العميل (جملة = 6 للبصل)
    r = await get(q('تاجر جملة', 'بصل'));
    check('مستوى العميل (جملة) يُستخدم لما ما فيش تاريخ', r.json && r.json.price === 6 && r.json.source === 'customer_level' && r.json.level === 'جملة', r.json);

    // 6) مستوى تجزئة له سعر مختلف لنفس الصنف
    r = await get(q('تاجر تجزئة', 'طماطم'));
    check('نفس الصنف بسعر مختلف حسب مستوى العميل (تجزئة)', r.json && r.json.price === 12 && r.json.source === 'customer_level' && r.json.level === 'تجزئة', r.json);

    // 7) آخر سعر صفر لا يُعتبر سعراً -> يرجع لمستوى السعر/الافتراضي
    r = await get(q('تاجر تجزئة', 'بصل'));
    check('آخر سعر صفر لا يُستخدم كسعر', r.json && r.json.price === 7 && r.json.source === 'item_default', r.json);

    // 8) عميل بلا مستوى -> المستوى الافتراضي (تجزئة)
    r = await get(q('تاجر بلا مستوى', 'طماطم'));
    check('عميل بلا مستوى يرجع للمستوى الافتراضي', r.json && r.json.price === 12 && r.json.level === 'تجزئة', r.json);

    // 9) عميل مجهول تماماً -> المستوى الافتراضي برضه
    r = await get(q('عميل جديد', 'طماطم'));
    check('عميل غير مسجَّل يرجع للمستوى الافتراضي', r.json && r.json.price === 12 && r.json.source === 'customer_level', r.json);

    // 10) صنف بلا أي سعر -> price = 0 و source = none
    r = await get(q('تاجر جملة', 'بطاطس'));
    check('صنف بلا سعر -> صفر ومصدر none', r.json && r.json.price === 0 && r.json.source === 'none', r.json);

    // 11) صنف غير موجود -> صفر ومصدر none مع item_found=false
    r = await get(q('تاجر جملة', 'صنف مش موجود'));
    check('صنف غير موجود -> item_found=false وصفر', r.json && r.json.item_found === false && r.json.price === 0, r.json);

    // 12) وكالة بلا بيانات مزامنة
    r = await get(q('تاجر جملة', 'طماطم', B_KEY));
    check('وكالة بلا بيانات -> 404 برسالة مفهومة', r.status === 404 && r.json && r.json.success === false, r.json);

    server.close();
    out.forEach(l => console.log(l));
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail === 0 ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });
