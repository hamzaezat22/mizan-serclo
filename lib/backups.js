// -----------------------------------------------------------------------------
// backups.js — النسخة الاحتياطية الكاملة المشفّرة على السحابة.
//
// الفكرة: الكمبيوتر بيعمل النسخة الكاملة (JSON مضغوط) ويشفّرها بمفتاح الوكالة
// (BackupCrypto — AES-256-GCM) قبل ما تخرج منه. السيرفر بيستقبل بايتات مشفّرة
// وبيخزّنها زي ما هي: مش بيفك تشفير ومش بيعرف يقرا جواها. المفتاح عند الوكالة بس.
//
// قرارات صاحب العمل (ديسمبر 2026):
// - نسخة تلقائية مرة كل يوم + زر نسخة يدوية من الإعدادات.
// - التشفير بمفتاح الوكالة نفسه، والسحابة مش بتقدر تفتح حاجة.
// - النسخة المحلية على الكمبيوتر تفضل زي ما هي: السحابة زيادة مش بديل.
// - احتفاظ 30 يوم على السحابة (الأقدم يخرج الأول)، وسقف 2 جيجا للوكالة.
// - أي مسح بيطلع معاه سبب صريح، وممنوع أي مسح صامت.
// - فشل الرفع بيتسجل (state.last_error) عشان يظهر تحذير مش فشل صامت.
// -----------------------------------------------------------------------------
'use strict';

const KEEP_DAYS = 30;
const CAP_BYTES = 2 * 1024 * 1024 * 1024;          // 2 جيجا للوكالة
const MAX_FILE_BYTES = 512 * 1024 * 1024;          // نسخة واحدة أكبر من كده مش نسخة، دي قاعدة بيانات ضخمة: نرفضها

function create(deps) {
    const { redis, sendJson, readJson, requireKnownAgencyKey, env } = deps;
    const blobClient = () => (typeof deps.blobClient === 'function' ? deps.blobClient() : require('@vercel/blob/client'));
    const blobLib = () => (typeof deps.blob === 'function' ? deps.blob() : require('@vercel/blob'));

    const indexKey = (key) => `backups:${key}`;
    const stateKey = (key) => `backup_state:${key}`;
    const prefixOf = (key) => `backups/${key}/`;

    async function readIndex(key) {
        const rows = (await redis.lrange(indexKey(key), 0, 5000)) || [];
        return rows.map((r) => { try { return typeof r === 'string' ? JSON.parse(r) : r; } catch { return null; } }).filter(Boolean);
    }

    async function writeIndex(key, entries) {
        await redis.del(indexKey(key));
        for (const e of entries) await redis.lpush(indexKey(key), JSON.stringify(e));
    }

    async function readState(key) {
        return (await redis.get(stateKey(key))) || {};
    }

    async function writeState(key, patch) {
        const cur = await readState(key);
        await redis.set(stateKey(key), Object.assign({}, cur, patch));
    }

    function bytesOf(e) {
        const n = Number(e && e.bytes);
        return Number.isFinite(n) && n > 0 ? n : 0;
    }

    function dayOf(e) {
        return String((e && (e.created_at || e.date)) || '').slice(0, 10);
    }

    function daysAgoIso(days) {
        const d = new Date();
        d.setDate(d.getDate() - days);
        return d.toISOString().slice(0, 10);
    }

    // بيرجّع اللي اتشال وليه، عشان التحذير يقول السبب مش مجرد «اتمسح».
    function planTrim(entries, cfg) {
        const keepDays = Number(cfg && cfg.keep_days) > 0 ? Number(cfg.keep_days) : KEEP_DAYS;
        const cap = Number(cfg && cfg.cap) > 0 ? Number(cfg.cap) : CAP_BYTES;
        const cutoff = daysAgoIso(keepDays);
        const sorted = entries.slice().sort((a, b) => String(a.created_at || a.date || '').localeCompare(String(b.created_at || b.date || '')));
        const drop = [];
        const fresh = [];
        for (const e of sorted) {
            if (dayOf(e) < cutoff) drop.push({ entry: e, reason: 'retention' });
            else fresh.push(e);
        }

        let total = fresh.reduce((s, e) => s + bytesOf(e), 0);
        const survivors = [];
        for (const e of fresh) {
            if (total > cap) { drop.push({ entry: e, reason: 'cap' }); total -= bytesOf(e); continue; }
            survivors.push(e);
        }

        return { drop, keep: survivors, total, keepDays, cap };
    }

    function warningText(trim) {
        if (!trim.drop.length) return '';
        const cap = trim.drop.filter((d) => d.reason === 'cap').length;
        const old = trim.drop.filter((d) => d.reason === 'retention').length;
        const parts = [];
        if (old) parts.push(`${old} نسخة أقدم من ${trim.keepDays} يوم`);
        if (cap) parts.push(`${cap} نسخة فوق سقف 2 جيجا`);
        return `اتشال ${trim.drop.length} نسخة من السحابة (${parts.join('، ')}) عشان مساحة الاحتفاظ. النسخ المحلية على الكمبيوتر زي ما هي.`;
    }

    function keyFrom(query, body) {
        return String((query && query.key) || (body && body.agency_key) || '').trim();
    }

    // المفتاح نفسه اللي بيحمي اللقطة السحابية هو اللي بيفتح مسارات النسخ:
    // النسخة دي كل بيانات الوكالة، فمفيش وصول من غير المفتاح.
    async function keyOk(req, query, body) {
        const key = keyFrom(query, body);
        if (!key) return { ok: false, key, res: [400, 'كود الوكالة مطلوب.'] };
        const given = String(req.headers['x-api-key'] || '').trim();
        if (given && given !== key) return { ok: false, key, res: [401, 'كود الوكالة غير معروف.'] };
        if (!(await requireKnownAgencyKey(key))) return { ok: false, key, res: [401, 'كود الوكالة غير معروف.'] };
        return { ok: true, key };
    }

    // ---------- (1) رابط رفع موقّت ----------
    async function postUploadToken(req, res, query) {
        const body = await readJson(req);
        const k = await keyOk(req, query, body);
        if (!k.ok) return sendJson(res, k.res[0], { success: false, message: k.res[1] });
        const key = k.key;
        if (!env.BLOB_READ_WRITE_TOKEN) {
            return sendJson(res, 501, { success: false, message: 'النسخ السحابي غير مفعّل: لازم BLOB_READ_WRITE_TOKEN في إعدادات Vercel (Storage → Blob).' });
        }

        let handleUpload;
        try { ({ handleUpload } = blobClient()); } catch (e) { return sendJson(res, 501, { success: false, message: 'مكتبة @vercel/blob غير مثبتة.' }); }

        const prefix = prefixOf(key);
        try {
            const out = await handleUpload({
                body,
                request: req,
                onBeforeGenerateToken: async (pathname) => {
                    const p = String(pathname || '');
                    if (!p.startsWith(prefix)) throw new Error('مسار النسخة لازم يبدأ بـ backups/<كود الوكالة>/');
                    if (!/\.mzbak$/i.test(p)) throw new Error('النسخة لازم تكون ملف .mzbak (مشفّر بمفتاح الوكالة).');
                    return { maximumSizeInBytes: MAX_FILE_BYTES, addRandomSuffix: true };
                }
            });
            return sendJson(res, 200, out);
        } catch (e) {
            return sendJson(res, 400, { success: false, message: e.message });
        }
    }

    // ---------- (2) تسجيل نسخة اترفعت ----------
    async function postCommit(req, res, query) {
        const body = await readJson(req);
        const k = await keyOk(req, query, body);
        if (!k.ok) return sendJson(res, k.res[0], { success: false, message: k.res[1] });
        const key = k.key;

        const entry = body && body.entry;
        if (!entry || typeof entry !== 'object') return sendJson(res, 400, { success: false, message: 'سطر النسخة مطلوب (entry).' });
        const file = String(entry.file || entry.url || '').trim();
        if (!file.startsWith(prefixOf(key))) return sendJson(res, 400, { success: false, message: 'ملف النسخة مش جوه مسار الوكالة.' });
        const bytes = bytesOf(entry);
        if (!bytes) return sendJson(res, 400, { success: false, message: 'حجم النسخة لازم يكون أكبر من صفر.' });
        if (bytes > MAX_FILE_BYTES) return sendJson(res, 413, { success: false, message: 'النسخة أكبر من الحد المسموح.' });

        const createdAt = String(entry.created_at || new Date().toISOString());
        const clean = {
            id: String(entry.id || file),
            created_at: createdAt,
            bytes,
            sha256: String(entry.sha256 || ''),
            tables: Number(entry.tables) > 0 ? Math.round(Number(entry.tables)) : 0,
            rows: Number(entry.rows) > 0 ? Math.round(Number(entry.rows)) : 0,
            file
        };

        const entries = (await readIndex(key)).filter((e) => String(e.id) !== clean.id);
        entries.push(clean);
        const trim = planTrim(entries, { keep_days: KEEP_DAYS, cap: CAP_BYTES });

        // المسح من التخزين الأول، وبعدين الفهرس: الفهرس هو الحقيقة اللي بتتعرض.
        let removedBytes = 0;
        for (const d of trim.drop) {
            try { await delBlob(d.entry.file); } catch (e) { /* الملف مش موجود: نكمل */ }
            removedBytes += bytesOf(d.entry);
        }

        await writeIndex(key, trim.keep);
        await writeState(key, { last_ok_at: createdAt, last_bytes: bytes, last_error: '', last_error_at: '' });

        return sendJson(res, 200, {
            success: true,
            count: trim.keep.length,
            bytes: trim.total,
            removed: trim.drop.length,
            removed_bytes: removedBytes,
            keep_days: trim.keepDays,
            cap_bytes: trim.cap,
            warning: warningText(trim)
        });
    }

    async function delBlob(pathname) {
        const mod = blobLib();
        if (typeof mod.del === 'function') return mod.del(pathname, { token: env.BLOB_READ_WRITE_TOKEN });
        return true;
    }

    // ---------- (3) تسجيل فشل رفع (تحذير ظاهر مش فشل صامت) ----------
    async function postFailure(req, res, query) {
        const body = await readJson(req);
        const k = await keyOk(req, query, body);
        if (!k.ok) return sendJson(res, k.res[0], { success: false, message: k.res[1] });
        const message = String((body && body.message) || 'فشل غير معروف').slice(0, 500);
        await writeState(k.key, { last_error: message, last_error_at: new Date().toISOString() });
        return sendJson(res, 200, { success: true });
    }

    // ---------- (4) قايمة النسخ ----------
    async function getList(req, res, query) {
        const k = await keyOk(req, query, null);
        if (!k.ok) return sendJson(res, k.res[0], { success: false, message: k.res[1] });
        const key = k.key;

        const entries = (await readIndex(key)).sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
        const state = await readState(key);
        const used = entries.reduce((s, e) => s + bytesOf(e), 0);
        return sendJson(res, 200, {
            success: true,
            enabled: !!env.BLOB_READ_WRITE_TOKEN,
            count: entries.length,
            bytes: used,
            cap_bytes: CAP_BYTES,
            keep_days: KEEP_DAYS,
            last_ok_at: state.last_ok_at || '',
            last_error: state.last_error || '',
            last_error_at: state.last_error_at || '',
            items: entries.slice(0, 200).map((e) => ({
                id: e.id, created_at: e.created_at, bytes: bytesOf(e), sha256: e.sha256 || '',
                tables: e.tables || 0, rows: e.rows || 0, file: e.file
            }))
        });
    }

    // ---------- (5) تنزيل نسخة (للاسترجاع) ----------
    async function getFile(req, res, query) {
        const k = await keyOk(req, query, null);
        if (!k.ok) return sendJson(res, k.res[0], { success: false, message: k.res[1] });
        const key = k.key;
        const id = String(query.id || '').trim();
        if (!id) return sendJson(res, 400, { success: false, message: 'معرّف النسخة مطلوب.' });

        const entry = (await readIndex(key)).find((e) => String(e.id) === id);
        if (!entry) return sendJson(res, 404, { success: false, message: 'النسخة مش موجودة في السحابة.' });

        try {
            const mod = blobLib();
            const got = await mod.get(entry.file, { token: env.BLOB_READ_WRITE_TOKEN, access: 'private' });
            if (!got || !got.stream) return sendJson(res, 404, { success: false, message: 'ملف النسخة مش موجود في التخزين.' });
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/octet-stream');
            res.setHeader('Content-Disposition', `attachment; filename="${String(entry.id).replace(/[^\w.\-]/g, '_')}"`);
            res.setHeader('Cache-Control', 'private, no-store');
            const chunks = [];
            for await (const c of got.stream) chunks.push(c);
            return res.end(Buffer.concat(chunks));
        } catch (e) {
            return sendJson(res, 500, { success: false, message: 'تعذّر قراءة النسخة: ' + e.message });
        }
    }

    return {
        postUploadToken, postCommit, postFailure, getList, getFile,
        KEEP_DAYS, CAP_BYTES, MAX_FILE_BYTES, _planTrim: planTrim, _daysAgoIso: daysAgoIso
    };
}

module.exports = { create, KEEP_DAYS, CAP_BYTES, MAX_FILE_BYTES };
