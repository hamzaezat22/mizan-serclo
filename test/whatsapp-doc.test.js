'use strict';
/*
 * اختبار إرسال مستند PDF على واتساب (WhatsApp Cloud API) من السيرفر.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... node test/whatsapp-doc.test.js
 *
 * اللي بيتقاس: مفتاح الوكالة مطلوب، الإعداد الناقص بيرجّع سبب واضح مش استثناء،
 * الملف بيترفع كـ media وبعدها بيتبعت كـ document، ونافذة الـ24 ساعة المقفولة
 * بترجع sent:false بسبب مفهوم للكمبيوتر يسلّم الملف للمستخدم.
 */
const http = require('http');
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';
const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const A_KEY = 'AGENCY-A-KEY';
__store.clear();
__store.set(`keyidx:${A_KEY}`, 'owner-a');
__store.set(`terms_accepted:${A_KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`agency:${A_KEY}`, { agency_name: 'وكالة أ', users: [] });

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').toString('base64');
let pass = 0, fail = 0; const out = [];
const check = (n, c, d) => { if (c) { pass++; out.push('PASS  ' + n); } else { fail++; out.push('FAIL  ' + n + (d !== undefined ? '  <- ' + JSON.stringify(d) : '')); } };

let server, base;
function call(path, body) {
    return new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const req = http.request(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
            let s = '';
            res.on('data', c => (s += c));
            res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { /* */ } resolve({ status: res.statusCode, json: j, text: s }); });
        });
        req.on('error', reject);
        req.write(data); req.end();
    });
}

async function main() {
    server = http.createServer((req, res) => handler(req, res));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = 'http://127.0.0.1:' + server.address().port;

    // 1) بلا كود وكالة
    let r = await call('/api/mobile/whatsapp-document', { phone: '201000000000', pdf: PDF, filename: 'a.pdf' });
    check('بلا كود وكالة -> 400 و sent=false', r.status === 400 && r.json && r.json.sent === false, r.json);

    // 2) كود غير معروف
    r = await call('/api/mobile/whatsapp-document', { key: 'WRONG', phone: '201000000000', pdf: PDF, filename: 'a.pdf' });
    check('كود وكالة غير معروف -> 401', r.status === 401 && r.json && r.json.sent === false, r.json);

    // 3) الإعداد ناقص على السيرفر
    delete process.env.WA_PHONE_ID; delete process.env.WA_TOKEN;
    r = await call('/api/mobile/whatsapp-document', { key: A_KEY, phone: '201000000000', pdf: PDF, filename: 'a.pdf' });
    check('إعداد واتساب ناقص -> sent=false بسبب واضح', r.status === 200 && r.json && r.json.sent === false && /WA_PHONE_ID/.test(r.json.reason || ''), r.json);

    // 4) ملف مش PDF
    process.env.WA_PHONE_ID = '111'; process.env.WA_TOKEN = 'tok';
    r = await call('/api/mobile/whatsapp-document', { key: A_KEY, phone: '201000000000', pdf: Buffer.from('hello').toString('base64'), filename: 'a.pdf' });
    check('محتوى مش PDF -> رفض', r.json && r.json.sent === false && /PDF/.test(r.json.reason || ''), r.json);

    // 5) نجاح: رفع media ثم إرسال document
    const calls = [];
    global.fetch = async (url, opts) => {
        calls.push({ url, opts });
        if (url.includes('/media')) return { ok: true, status: 200, json: async () => ({ id: 'MEDIA-1' }) };
        return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.X' }] }) };
    };
    r = await call('/api/mobile/whatsapp-document', { key: A_KEY, phone: '201000000000', pdf: PDF, filename: 'فاتورة_1024.pdf', caption: 'فاتورة #1024' });
    check('نجاح -> sent=true', r.json && r.json.sent === true && r.json.id === 'wamid.X', r.json);
    check('نجاح -> رفع media ثم رسالة document (نداءين)', calls.length === 2 && calls[0].url.includes('/media') && calls[1].url.includes('/messages'), calls.map(c => c.url));
    const sentBody = calls.length === 2 ? JSON.parse(calls[1].opts.body) : {};
    check('الرسالة نوعها document ومربوطة بمعرّف الملف', sentBody.type === 'document' && sentBody.document && sentBody.document.id === 'MEDIA-1', sentBody);
    check('اسم الملف والوصف وصلوا لواتساب', sentBody.document && sentBody.document.filename === 'فاتورة_1024.pdf' && sentBody.document.caption === 'فاتورة #1024', sentBody.document);

    // 6) نافذة 24 ساعة مقفولة (131047) -> سبب مفهوم
    global.fetch = async (url) => url.includes('/media')
        ? { ok: true, status: 200, json: async () => ({ id: 'MEDIA-2' }) }
        : { ok: false, status: 400, json: async () => ({ error: { code: 131047, message: 'Re-engagement message' } }) };
    r = await call('/api/mobile/whatsapp-document', { key: A_KEY, phone: '201000000000', pdf: PDF, filename: 'a.pdf' });
    check('نافذة مقفولة -> sent=false بسبب النافذة', r.json && r.json.sent === false && /نافذة/.test(r.json.reason || ''), r.json);

    // 7) فشل رفع الملف
    global.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: { message: 'boom' } }) });
    r = await call('/api/mobile/whatsapp-document', { key: A_KEY, phone: '201000000000', pdf: PDF, filename: 'a.pdf' });
    check('فشل الرفع -> sent=false برسالة الرفع', r.json && r.json.sent === false && /رفع الملف/.test(r.json.reason || ''), r.json);

    server.close();
    out.forEach(l => console.log(l));
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail === 0 ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });
