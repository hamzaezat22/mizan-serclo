// -----------------------------------------------------------------------------
// archive.js — أرشيف الطباعة على السحابة.
//
// الفكرة: الكمبيوتر بيرفع صور صفحات المطبوعات (JPEG زي ما هي محفوظة في أرشيفه المحلي)
// مباشرة للتخزين برابط رفع موقّت، وبيسجّل سطر فهرس لكل مستند في Redis. الموبايل والويب
// بيقروا الفهرس من غير ما يلمسوا التخزين، والصور بتتحمّل عند فتح المستند بس.
//
// قرارات صاحب العمل (ديسمبر 2026):
// - احتفاظ 12 شهر افتراضي، والوكالة تغيّره من الإعدادات (3/6/12).
// - سقف 5 جيجا للوكالة، والأقدم يخرج الأول **مع تحذير ظاهر** — ممنوع أي مسح صامت.
// - الأرشيف الأصلي على كمبيوتر المحل ما بيتمسحش أبدًا: السحابة نسخة للعرض مش السجل.
// - مخزن خاص: الأرشيف فيه أسماء عملاء ومبالغ، والعرض بجلسة مستخدم.
// -----------------------------------------------------------------------------
'use strict';

const CAP_BYTES = 5 * 1024 * 1024 * 1024; // 5 جيجا للوكالة
const RETENTION_CHOICES = [3, 6, 12];
const DEFAULT_RETENTION = 12;
const MAX_ENTRY_PAGES = 60;        // مستند أطول من كده مش مستند، ده تقرير: نرفضه بدل ما ناكل السقف
const MAX_PAGE_BYTES = 2 * 1024 * 1024; // الصفحة ~110 كيلو، والحد ده أمان مش تقدير

function create(deps) {
    const { redis, sendJson, readJson, requireKnownAgencyKey, verifySession, sessionTokenFromRequest, env } = deps;
    // التخزين نفسه قابل للاستبدال: الاختبارات بتحقن بديل، والسيرفر بياخد المكتبة الحقيقية.
    const blobClient = () => (typeof deps.blobClient === 'function' ? deps.blobClient() : require('@vercel/blob/client'));
    const blobLib = () => (typeof deps.blob === 'function' ? deps.blob() : require('@vercel/blob'));

    const indexKey = (key) => `archive:${key}`;
    const settingKey = (key) => `archive_cfg:${key}`;

    function retentionMonths(cfg) {
        const n = Number(cfg && cfg.months);
        return RETENTION_CHOICES.includes(n) ? n : DEFAULT_RETENTION;
    }

    async function readConfig(key) {
        const cfg = (await redis.get(settingKey(key))) || {};
        return { months: retentionMonths(cfg), cap: CAP_BYTES, cap_reported: !!cfg.cap_reported };
    }

    async function readIndex(key) {
        const rows = (await redis.lrange(indexKey(key), 0, 20000)) || [];
        return rows.map((r) => { try { return typeof r === 'string' ? JSON.parse(r) : r; } catch { return null; } }).filter(Boolean);
    }

    function monthsAgoIso(months) {
        const d = new Date();
        d.setMonth(d.getMonth() - months);
        return d.toISOString().slice(0, 10);
    }

    function entryBytes(e) {
        const n = Number(e && e.bytes);
        return Number.isFinite(n) && n > 0 ? n : 0;
    }

    function entryPages(e) {
        if (Array.isArray(e && e.files)) return e.files.length;
        const n = Number(e && e.pages);
        return Number.isFinite(n) && n > 0 ? n : 0;
    }

    // بيرجّع اللي اتشال وليه، عشان المستخدم يشوف سبب المسح مش يستغرب نقص.
    function planTrim(entries, cfg) {
        const cutoff = monthsAgoIso(cfg.months);
        const sorted = entries.slice().sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
        const drop = [];
        const keep = [];
        for (const e of sorted) {
            if (String(e.date || '') < cutoff) drop.push({ entry: e, reason: 'retention' });
            else keep.push(e);
        }
        let total = keep.reduce((s, e) => s + entryBytes(e), 0);
        const survivors = [];
        for (const e of keep) {
            if (total > cfg.cap) { drop.push({ entry: e, reason: 'cap' }); total -= entryBytes(e); continue; }
            survivors.push(e);
        }
        return { drop, keep: survivors, total };
    }

    async function writeIndex(key, entries) {
        await redis.del(indexKey(key));
        for (const e of entries) await redis.lpush(indexKey(key), JSON.stringify(e));
    }

    function roleOf(session) {
        const raw = String((session && (session.r || session.role)) || '').trim();
        if (/admin|مدير/i.test(raw)) return 'admin';
        if (/manager|مشرف/i.test(raw)) return 'manager';
        if (/account|محاسب/i.test(raw)) return 'accountant';
        return 'viewer';
    }

    const canSeeArchive = (session) => ['admin', 'manager', 'accountant'].includes(roleOf(session));

    // الموبايل بيثبت نفسه بمفتاح الوكالة (نفس اللي بيحمي اللقطة السحابية اللي فيها الأسماء والمبالغ)،
    // وماعندوش جلسة ويب. القراءة بس (list/file) بتقبل المفتاح؛ الكتابة (upload-url/index/config) جلسة فقط.
    function phoneKeyOk(req, key) {
        const given = String(req.headers['x-api-key'] || '').trim();
        return given.length > 0 && given === key;
    }

    // ---------- (1) رابط رفع موقّت للكمبيوتر ----------
    // الرفع بيعدي على @vercel/blob/client: الملف بيروح من الكمبيوتر للتخزين مباشرة،
    // فمش بيعدي على الدالة (حد الدالة 4.5 ميجا) ومفيش نقل بيانات على حسابنا.
    async function postUploadToken(req, res, query) {
        const key = String(query.key || '').trim();
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف.' });
        if (!env.BLOB_READ_WRITE_TOKEN) {
            return sendJson(res, 501, { success: false, message: 'أرشيف السحابة غير مفعّل: لازم BLOB_READ_WRITE_TOKEN في إعدادات Vercel (Storage → Blob).' });
        }
        let handleUpload;
        try { ({ handleUpload } = blobClient()); } catch (e) { return sendJson(res, 501, { success: false, message: 'مكتبة @vercel/blob غير مثبتة.' }); }
        const prefix = `archive/${key}/`;
        try {
            const out = await handleUpload({
                body: await readJson(req),
                request: req,
                onBeforeGenerateToken: async (pathname) => {
                    if (!String(pathname).startsWith(prefix)) throw new Error('مسار الأرشيف لازم يبدأ بـ archive/<كود الوكالة>/');
                    if (!/\.jpe?g$/i.test(String(pathname))) throw new Error('الأرشيف بيقبل صور JPEG بس.');
                    return { maximumSizeInBytes: MAX_PAGE_BYTES, addRandomSuffix: true };
                }
            });
            return sendJson(res, 200, out);
        } catch (e) {
            return sendJson(res, 400, { success: false, message: e.message });
        }
    }

    // ---------- (2) تسجيل فهرس مستند ----------
    // بينادي من الكمبيوتر بعد رفع صفحات مستند واحد. بيرجّع عدد الصفحات والحجم الإجمالي
    // بعد التسجيل، وأي حاجة اتشالت (بسبب) عشان يظهر تحذير صريح.
    async function postIndex(req, res, query) {
        const body = await readJson(req);
        const key = String((query.key || (body && body.agency_key) || '')).trim();
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف.' });

        const entry = body && body.entry;
        if (!entry || typeof entry !== 'object') return sendJson(res, 400, { success: false, message: 'سطر الفهرس مطلوب (entry).' });
        const files = Array.isArray(entry.files) ? entry.files.filter((u) => typeof u === 'string' && u.startsWith(`archive/${key}/`)) : [];
        if (!files.length) return sendJson(res, 400, { success: false, message: 'مفيش صفحات للأرشيف في السطر ده.' });
        if (files.length > MAX_ENTRY_PAGES) return sendJson(res, 400, { success: false, message: `المستند أطول من ${MAX_ENTRY_PAGES} صفحة — مش هيتأرشف.` });

        const clean = {
            id: String(entry.id || files[0]),
            date: String(entry.date || new Date().toISOString().slice(0, 10)).slice(0, 10),
            kind: String(entry.kind || ''),
            title: String(entry.title || ''),
            party: String(entry.party || ''),
            doc_no: String(entry.doc_no || ''),
            pages: files.length,
            bytes: Number(entry.bytes) > 0 ? Math.round(Number(entry.bytes)) : 0,
            files
        };

        const cfg = await readConfig(key);
        const entries = await readIndex(key);
        const without = entries.filter((e) => String(e.id) !== clean.id);
        without.push(clean);
        const trim = planTrim(without, cfg);

        // المسح من التخزين الأول: لو فشل، ما نسجّلش الفهرس كانه اتمسح (الفهرس هو الحقيقة المعروضة).
        let removedBytes = 0;
        for (const d of trim.drop) {
            for (const u of (d.entry.files || [])) {
                try { await delBlob(u); } catch (e) { /* الملف مش موجود أصلاً: نكمل */ }
            }
            removedBytes += entryBytes(d.entry);
        }

        await writeIndex(key, trim.keep);
        return sendJson(res, 200, {
            success: true,
            pages: trim.keep.reduce((s, e) => s + entryPages(e), 0),
            bytes: trim.total,
            documents: trim.keep.length,
            removed_documents: trim.drop.length,
            removed_bytes: removedBytes,
            retention_months: cfg.months,
            cap_bytes: cfg.cap,
            warning: trim.drop.length
                ? `اتشال ${trim.drop.length} مستند من الأرشيف السحابي (${trim.drop.filter((d) => d.reason === 'cap').length} فوق سقف 5 جيجا، ${trim.drop.filter((d) => d.reason === 'retention').length} أقدم من ${cfg.months} شهر). الأرشيف على الكمبيوتر زي ما هو.`
                : ''
        });
    }

    async function delBlob(pathname) {
        const mod = blobLib();
        if (typeof mod.del === 'function') return mod.del(pathname, { token: env.BLOB_READ_WRITE_TOKEN });
        return true;
    }

    // ---------- (3) قايمة الأرشيف (موبايل/ويب) ----------
    async function getList(req, res, query) {
        const key = String(query.key || '').trim();
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        const session = verifySession(sessionTokenFromRequest(req) || req.headers['x-session-token'], key);
        if (!session && !phoneKeyOk(req, key)) return sendJson(res, 401, { success: false, message: 'سجّل الدخول الأول.' });
        if (session && !canSeeArchive(session)) return sendJson(res, 403, { success: false, message: 'الأرشيف مش متاح لدورك.' });

        const cfg = await readConfig(key);
        const entries = (await readIndex(key)).sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
        const q = String(query.q || '').trim();
        const from = String(query.from || '').trim();
        const to = String(query.to || '').trim();
        const rows = entries.filter((e) => {
            if (from && String(e.date) < from) return false;
            if (to && String(e.date) > to) return false;
            if (q && !(`${e.party} ${e.doc_no} ${e.title} ${e.kind}`).includes(q)) return false;
            return true;
        });
        return sendJson(res, 200, {
            success: true,
            documents: rows.length,
            pages: rows.reduce((s, e) => s + entryPages(e), 0),
            bytes: entries.reduce((s, e) => s + entryBytes(e), 0),
            retention_months: cfg.months,
            cap_bytes: cfg.cap,
            items: rows.slice(0, 500).map((e) => ({
                id: e.id, date: e.date, kind: e.kind, title: e.title, party: e.party, doc_no: e.doc_no,
                pages: entryPages(e), bytes: entryBytes(e), files: e.files
            }))
        });
    }

    // ---------- (4) فتح مستند (صفحة بصفحة) ----------
    // المخزن خاص، فالمسار ده بيعمل جلسة صحيحة ويقرأ الملف بالتوكن ويرجّعه.
    async function getFile(req, res, query) {
        const key = String(query.key || '').trim();
        const id = String(query.id || '').trim();
        const page = Number(query.page || 0);
        if (!key || !id) return sendJson(res, 400, { success: false, message: 'كود الوكالة ومعرّف المستند مطلوبين.' });
        const session = verifySession(sessionTokenFromRequest(req) || req.headers['x-session-token'], key);
        if (!session && !phoneKeyOk(req, key)) return sendJson(res, 401, { success: false, message: 'سجّل الدخول الأول.' });
        if (session && !canSeeArchive(session)) return sendJson(res, 403, { success: false, message: 'الأرشيف مش متاح لدورك.' });

        const entries = await readIndex(key);
        const entry = entries.find((e) => String(e.id) === id);
        if (!entry) return sendJson(res, 404, { success: false, message: 'المستند مش في الأرشيف.' });
        const files = Array.isArray(entry.files) ? entry.files : [];
        if (!files.length || page < 0 || page >= files.length) return sendJson(res, 404, { success: false, message: 'الصفحة مش موجودة.' });

        try {
            const mod = blobLib();
            const got = await mod.get(files[page], { token: env.BLOB_READ_WRITE_TOKEN, access: 'private' });
            if (!got || !got.stream) return sendJson(res, 404, { success: false, message: 'ملف الصفحة مش موجود في التخزين.' });
            res.statusCode = 200;
            res.setHeader('Content-Type', 'image/jpeg');
            res.setHeader('Cache-Control', 'private, max-age=600');
            const chunks = [];
            for await (const c of got.stream) chunks.push(c);
            return res.end(Buffer.concat(chunks));
        } catch (e) {
            return sendJson(res, 500, { success: false, message: 'تعذّر قراءة الصفحة: ' + e.message });
        }
    }

    // ---------- (5) إعدادات الاحتفاظ ----------
    async function postConfig(req, res, query) {
        const body = await readJson(req);
        const key = String((query.key || (body && body.agency_key) || '')).trim();
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف.' });
        const months = Number(body && body.months);
        if (!RETENTION_CHOICES.includes(months)) {
            return sendJson(res, 400, { success: false, message: `مدة الاحتفاظ لازم تكون ${RETENTION_CHOICES.join(' أو ')} شهر.` });
        }
        const cur = (await redis.get(settingKey(key))) || {};
        await redis.set(settingKey(key), Object.assign({}, cur, { months, updated_at: new Date().toISOString() }));
        return sendJson(res, 200, { success: true, months });
    }

    return { postUploadToken, postIndex, getList, getFile, postConfig, CAP_BYTES, RETENTION_CHOICES, DEFAULT_RETENTION, _planTrim: planTrim, _monthsAgoIso: monthsAgoIso };
}

module.exports = { create, CAP_BYTES, RETENTION_CHOICES, DEFAULT_RETENTION };
