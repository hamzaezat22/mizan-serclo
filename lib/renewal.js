'use strict';
/*
 * طلبات تجديد الترخيص.
 *
 * العميل اللي الترخيص بتاعه خلص (أو اتوقف) بيبعت طلب من الشاشة المقفولة نفسها:
 * اسم الوكالة وكودها، كود الجهاز، المنصة (كمبيوتر/موبايل/ويب)، التاريخ، وملاحظة لو حب.
 * الطلب بيظهر في تبويب «طلبات الدفع» في لوحة المطوّر، وفيه زرار واتساب لصاحب البرنامج.
 *
 * قاعدتان من صاحب البرنامج:
 *  ١) ما يمنعش العميل من تصدير بياناته — الطلب مسار مستقل عن بوابة الترخيص.
 *  ٢) ما يتكررش مع كل فتح، وما يقفلش العميل برضه: طلب جديد ما بيتعملش غير لو فيه طلب
 *     لسه مفتوح لنفس الجهاز. الطلب المرفوض أو الملغي أو اللي عدّى عليه يوم بلا رد
 *     ما بيقفش قدام العميل — بيبعت تاني على طول (قرار ٢٠ ديسمبر: الانتظار ٢٤ ساعة كان بيضيّع عملاء).
 */
const crypto = require('crypto');

// رقم الدعم اللي بيظهر للعميل في كل الشاشات المقفولة (كمبيوتر/موبايل/ويب).
const SUPPORT_PHONE = '01553340404';
const SUPPORT_PHONE_INTL = '201553340404';
const SUPPORT_WHATSAPP_URL = 'https://wa.me/201553340404';

const PLATFORM_LABEL = { desktop: 'كمبيوتر', mobile: 'موبايل', web: 'ويب' };
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// دقيقتين بس: ضد الضغط مرتين على الزرار (دبل كليك). مش مدة انتظار للعميل.
const DOUBLE_SUBMIT_MS = 2 * 60 * 1000;

// طلب لسه معلّق (مستني قرار المطور) بيفضل قافل الجهاز لحد يوم واحد بس؛ بعده بيبقى ميت
// والعميل يبعت طلب جديد من غير ما يستنى حد.
const PENDING_TTL_MS = ONE_DAY_MS;

function platformLabel(p) {
    return PLATFORM_LABEL[String(p || '').toLowerCase()] || 'كمبيوتر';
}

function normalizePlatform(p) {
    const v = String(p || '').toLowerCase();
    return PLATFORM_LABEL[v] ? v : 'desktop';
}

function create(d) {
    const { redis } = d;

    const listKey = 'renewal_requests';
    const priceKey = agencyKey => `license_price:${agencyKey}`;
    const receiptKey = id => `renewal_receipt:${id}`;

    /**
     * سعر الوكالة السنوي (قرار ١٩ ديسمبر: لكل وكالة سعرها، والمبلغ بيتحسب على المدة).
     * من السيرفر، وإلا السعر الافتراضي، وإلا صفر.
     */
    async function yearlyFor(agencyKey) {
        try {
            const own = Number(await redis.get(priceKey(agencyKey)) || 0);
            if (own > 0) return own;
            const cfg = (await redis.get('config:settings')) || {};
            const fallback = Number(cfg.renewal_price || 0);
            return fallback > 0 ? fallback : 0;
        } catch (err) {
            return 0;
        }
    }

    /** المبلغ بالقرش لعدد شهور: السعر السنوي × (الشهور ÷ ١٢). مثال: ١٥ سنة → ٣٠ لسنتين. */
    function centsFor(yearly, months) {
        const y = Math.max(0, Number(yearly) || 0);
        const m = Math.max(1, Math.min(60, Number(months) || 12));
        return Math.round(y * 100 * m / 12);
    }

    /** المبلغ بالجنيه (منقّط لقرشين) — للعرض في الشاشات. */
    function amountFor(yearly, months) {
        return Math.round(centsFor(yearly, months)) / 100;
    }

    /** مبلغ التجديد للوكالة (١٢ شهر افتراضيًا). */
    async function priceFor(agencyKey, months) {
        return amountFor(await yearlyFor(agencyKey), months || 12);
    }

    async function setPrice(agencyKey, amount) {
        const v = Math.max(0, Number(amount) || 0);
        await redis.set(priceKey(agencyKey), v);
        return v;
    }

    /** حفظ صورة التحويل (base64) على الطلب. الحد ٢ ميجا بعد فك الترميز. */
    async function attachReceipt(id, dataUrl, note) {
        const raw = String(dataUrl || '');
        const m = /^data:(image\/(png|jpe?g|webp));base64,([A-Za-z0-9+/=]+)$/.exec(raw);
        if (!m) return { ok: false, message: 'الملف لازم يكون صورة (PNG أو JPG).' };
        const bytes = Buffer.from(m[3], 'base64');
        if (!bytes.length) return { ok: false, message: 'الصورة فاضية.' };
        if (bytes.length > 2 * 1024 * 1024) return { ok: false, message: 'الصورة أكبر من ٢ ميجا — صوّرها أصغر.' };

        await redis.set(receiptKey(id), { mime: m[1], data: m[3], at: new Date().toISOString(), note: String(note || '').slice(0, 200) });
        return { ok: true, size: bytes.length, mime: m[1] };
    }

    async function receiptOf(id) {
        try {
            return (await redis.get(receiptKey(id))) || null;
        } catch (err) {
            return null;
        }
    }

    /** تفعيل أو رفض طلب: بيحدّث الطلب في القائمة ويرجّع نسخته الجديدة. */
    async function decide(id, action, by, reason) {
        const items = (await redis.lrange(listKey, 0, 499)) || [];
        const index = items.findIndex(x => x && x.id === id);
        if (index < 0) return { ok: false, message: 'الطلب مش موجود.' };

        const rec = items[index];
        rec.status = action === 'approve' ? 'approved' : 'rejected';
        rec.decided_at = new Date().toISOString();
        rec.decided_by = String(by || 'admin');
        if (reason) rec.reason = String(reason).slice(0, 200);

        // إعادة كتابة القائمة بالترتيب نفسه (lpush من الآخر = نفس الترتيب).
        try {
            await redis.del(listKey);
            for (let i = items.length - 1; i >= 0; i--) {
                await redis.lpush(listKey, items[i]);
            }
        } catch (err) {
            return { ok: false, message: 'تعذّر حفظ القرار.' };
        }

        return { ok: true, request: rec };
    }

    const lastKey = (agencyKey, machineId) => `renewal_last:${agencyKey}:${String(machineId || 'any').trim()}`;

    function newId() {
        return 'R' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
    }

    /** الطلب نفسه من قايمة الطلبات — عشان نعرف حالته الحقيقية (معلّق/معتمد/مرفوض). */
    async function recordById(id) {
        const wanted = String(id || '').trim();
        if (!wanted) return null;
        try {
            const items = (await redis.lrange(listKey, 0, 499)) || [];
            return items.find(x => x && x.id === wanted) || null;
        } catch (err) {
            return null;
        }
    }

    /** آخر طلب لنفس الجهاز (أو null). */
    async function lastFor(agencyKey, machineId) {
        try {
            return (await redis.get(lastKey(agencyKey, machineId))) || null;
        } catch (err) {
            return null;
        }
    }

    /**
     * تسجيل طلب تجديد.
     * بيرجع {ok:true, request} لطلب جديد، أو {ok:true, reused:true, request} لو الجهاز عنده
     * طلب لسه مفتوح/معتمد (نفس الطلب، مش طلب جديد)، أو {ok:false, code:'renewal_duplicate'}
     * لو دي ضغطة تانية على الزرار في أقل من دقيقتين.
     */
    async function submit(input) {
        const agencyKey = String(input.agency_key || '').trim();
        const machineId = String(input.machine_id || '').trim();
        const platform = normalizePlatform(input.platform);
        const note = String(input.note || '').trim().slice(0, 500);

        const previous = await lastFor(agencyKey, machineId);
        if (previous && previous.at) {
            const previousMs = Date.parse(previous.at) || 0;

            // ١) ضغطتين ورا بعض: نفس الطلب مش طلب جديد — استنى دقيقتين.
            if (previousMs && Date.now() - previousMs < DOUBLE_SUBMIT_MS) {
                return {
                    ok: false,
                    code: 'renewal_duplicate',
                    at: String(previous.at),
                    message: 'الطلب اتبعت حالاً — استنى دقيقتين وجرّب تاني، أو كلّم المطور على ' + SUPPORT_PHONE + '.'
                };
            }

            // ٢) فيه طلب لسه مفتوح (مستني قرار) أو معتمد/مدفوع: بنرجّعله نفس الطلب بدل ما
            //    نعمل واحد جديد — مفيش طلبات مكررة في لوحة المطور، والعميل ما بيتقفلش.
            const prev = await recordById(previous.id);
            const status = String((prev && prev.status) || 'pending');
            const ageMs = previousMs ? Date.now() - previousMs : Number.MAX_SAFE_INTEGER;
            // القفل بعمر محدود: طلب معتمد من شهر ما يقعدش يمنع العميل من طلب جديد لما الترخيص يخلص تاني.
            const fresh = ageMs < PENDING_TTL_MS;
            const stillOpen = status === 'pending' && fresh;
            const alreadyDone = (status === 'approved' || status === 'paid') && fresh;
            if (prev && (stillOpen || alreadyDone)) {
                return {
                    ok: true,
                    reused: true,
                    request: prev,
                    message: stillOpen
                        ? 'طلبك لسه مفتوح ومستني رد المطور — رقمه ' + prev.id + '. كلّم المطور على ' + SUPPORT_PHONE + ' لو مستعجل.'
                        : 'طلبك ' + prev.id + ' معتمد بالفعل. لو الترخيص لسه مقفول كلّم المطور على ' + SUPPORT_PHONE + '.'
                };
            }

            // ٣) مرفوض أو ملغي أو معلّق عدّى عليه يوم بلا رد: طلب جديد على طول، بلا أي انتظار.
        }

        const yearly = await yearlyFor(agencyKey);
        const amount = amountFor(yearly, 12);
        const record = {
            id: newId(),
            amount,
            yearly,
            at: new Date().toISOString(),
            agency_key: agencyKey,
            agency_name: String(input.agency_name || '').trim(),
            machine_id: machineId,
            platform,
            platform_label: platformLabel(platform),
            expiry: String(input.expiry || ''),
            state: String(input.state || ''),
            note
        };

        try {
            await redis.set(lastKey(agencyKey, machineId), { id: record.id, at: record.at });
            await redis.lpush(listKey, record);
            await redis.ltrim(listKey, 0, 499);
        } catch (err) {
            return { ok: false, code: 'renewal_store_failed', message: 'تعذّر تسجيل الطلب على السيرفر. كلّم المطور على ' + SUPPORT_PHONE + '.' };
        }

        return { ok: true, request: record };
    }

    /** كل الطلبات (الأحدث الأول) — للوحة المطوّر. */
    async function list(limit) {
        try {
            const items = (await redis.lrange(listKey, 0, Math.max(0, (Number(limit) || 200) - 1))) || [];
            return items;
        } catch (err) {
            return [];
        }
    }

    return { submit, list, lastFor, recordById, priceFor, yearlyFor, amountFor, centsFor, setPrice, attachReceipt, receiptOf, decide, SUPPORT_PHONE, SUPPORT_WHATSAPP_URL, platformLabel, normalizePlatform };
}

module.exports = { create, SUPPORT_PHONE, SUPPORT_PHONE_INTL, SUPPORT_WHATSAPP_URL, PLATFORM_LABEL, platformLabel, normalizePlatform, ONE_DAY_MS, DOUBLE_SUBMIT_MS, PENDING_TTL_MS };
