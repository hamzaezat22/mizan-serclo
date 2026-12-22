'use strict';
/*
 * صلاحيات الترخيص على السيرفر.
 *
 * القاعدة: الواجهة عرض، والقرار هنا. صلاحيات التاجر بتوصل من مفتاح الترخيص الموقّع نفسه،
 * والسيرفر بيتحقق من التوقيع بالمفتاح العام قبل ما يحفظ القناع جنب كود الوكالة —
 * يعني الطلب ما يقدرش يقول «أنا مسموح» من نفسه.
 *
 * القناع بيشيل البنود المقفولة بس (بت واحد لكل بند). مفيش قناع = كله مفتوح،
 * والتراخيص القديمة مفيهاش حقل Perm = كله مفتوح كذلك. النسخ الاحتياطي السحابي مفتوح دايمًا.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// كتالوج البنود: نفس الملف اللي بيستخدمه الكمبيوتر والموبايل وأداة الترخيص.
const CATALOG = require('../license_catalog.json');
const CATALOG_INDEX = new Map(CATALOG.items.map(it => [String(it.key).toLowerCase(), it.i]));
const CATALOG_LABEL = new Map(CATALOG.items.map(it => [String(it.key).toLowerCase(), it.label]));

// نفس البصمة المثبتة في برنامج الكمبيوتر (LicenseManager.PinnedPublicKeySha256).
const PINNED_PUBLIC_KEY_SHA256 = '21222f5304cac991547d149f45d7d70514229ae0d4fc9d1b284dc9484645f425';

const UPGRADE_MESSAGE = 'يرجى التواصل مع المطور للترقية';

// إيقاف/تشغيل الترخيص من صفحة المطوّر: قرار صاحب البرنامج، مش من المفتاح الموقّع.
const DISABLED_MESSAGE = 'الترخيص موقوف من المطور. يرجى التواصل مع المطور لتشغيله تاني.';

function normalizeKeyXml(xml) {
    return String(xml || '').replace(/^\uFEFF/, '').replace(/\s+/g, '');
}

function publicKeyPath() {
    return process.env.MIZAN_LICENSE_PUBLIC_KEY_PATH || path.join(__dirname, '..', 'license_public.xml');
}

const keyCache = new Map();

/**
 * المفتاح العام كـKeyObject، أو null لو الملف غايب/معدّل (Fail-Closed).
 * overridePath للاختبارات بس: المسار الافتراضي (ومتغير البيئة) بيتحقق من البصمة المثبتة دايماً.
 */
function loadPublicKey(overridePath) {
    const override = typeof overridePath === 'string' && overridePath ? overridePath : '';
    const cacheKey = override || 'default';
    if (keyCache.has(cacheKey)) return keyCache.get(cacheKey) || null;

    try {
        const file = override || publicKeyPath();
        const xml = fs.readFileSync(file, 'utf8');
        if (!override) {
            const hash = crypto.createHash('sha256').update(normalizeKeyXml(xml), 'utf8').digest('hex');
            if (hash !== PINNED_PUBLIC_KEY_SHA256) {
                keyCache.set(cacheKey, false);
                return null;
            }
        }

        const modulus = /<Modulus>([^<]+)<\/Modulus>/.exec(xml);
        const exponent = /<Exponent>([^<]+)<\/Exponent>/.exec(xml);
        if (!modulus || !exponent) {
            keyCache.set(cacheKey, false);
            return null;
        }

        const n = Buffer.from(modulus[1], 'base64').toString('base64url');
        const e = Buffer.from(exponent[1], 'base64').toString('base64url');
        const key = crypto.createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' });
        keyCache.set(cacheKey, key);
        return key;
    } catch (err) {
        keyCache.set(cacheKey, false);
        return null;
    }
}

/** فك قناع الصلاحيات: نص base64url، كل بت = بند مقفول. فاضي أو غلط = مفيش قيود. */
function decodeMask(encoded) {
    const raw = String(encoded == null ? '' : encoded).trim();
    if (!raw) return null;
    try {
        const b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
        const buf = Buffer.from(b64, 'base64');
        return buf.length ? buf : null;
    } catch (err) {
        return null;
    }
}

/** هل البند مسموح لقناع معيّن؟ مفيش قناع = مسموح. مفتاح مش في الكتالوج = مسموح. */
function allows(mask, key) {
    if (!mask) return true;
    const index = CATALOG_INDEX.get(String(key || '').toLowerCase());
    if (index === undefined) return true;
    const byteIndex = Math.floor(index / 8);
    if (byteIndex >= mask.length) return true;
    return (mask[byteIndex] & (1 << (index % 8))) === 0;
}

function itemLabel(key) {
    return CATALOG_LABEL.get(String(key || '').toLowerCase()) || key;
}

/** بيتحقق من التوقيع ويرجّع الحمولة. أي فشل = مش صالح. */
function parseLicense(token, overridePath) {
    const raw = String(token == null ? '' : token).trim();
    if (!raw.startsWith('MIZAN-')) return { ok: false, reason: 'bad_format' };

    const body = raw.slice('MIZAN-'.length);
    const dot = body.lastIndexOf('.');
    if (dot <= 0) return { ok: false, reason: 'bad_format' };

    let payloadBytes;
    let signature;
    try {
        payloadBytes = Buffer.from(body.slice(0, dot), 'base64');
        signature = Buffer.from(body.slice(dot + 1), 'base64');
    } catch (err) {
        return { ok: false, reason: 'bad_format' };
    }

    const key = loadPublicKey(overridePath);
    if (!key) return { ok: false, reason: 'no_public_key' };

    let signatureOk = false;
    try {
        signatureOk = crypto.verify('sha256', payloadBytes, { key, padding: crypto.constants.RSA_PKCS1_PADDING }, signature);
    } catch (err) {
        signatureOk = false;
    }

    if (!signatureOk) return { ok: false, reason: 'bad_signature' };

    let payload = {};
    try {
        payload = JSON.parse(payloadBytes.toString('utf8'));
    } catch (err) {
        return { ok: false, reason: 'bad_payload' };
    }

    return {
        ok: true,
        machineId: String(payload.MachineId || ''),
        clientName: String(payload.ClientName || ''),
        type: String(payload.Type || ''),
        expiry: String(payload.Expiry || ''),
        // مفتاح بالمدة (قرار ١٩ ديسمبر): التاريخ بيتحسب من أول تفعيل للوكالة + المدة.
        // المفاتيح القديمة مفيهاش Months وبتفضل بتاريخها الثابت زي ما هي.
        months: Math.max(0, Number(payload.Months || 0) || 0),
        perm: String(payload.Perm || ''),
        // تاريخ إصدار المفتاح: بترتيبه بيتقرر مين الأحدث لما أكتر من جهاز يسجّل بنفس الوكالة.
        issued: String(payload.Issued || ''),
        devices: Number(payload.Devices || 0)
    };
}

/** تاريخ (yyyy-MM-dd) لوقت بالملي ثانية. */
function dateOnly(ms) {
    return new Date(ms).toISOString().slice(0, 10);
}

/** يضيف شهور على وقت، مع ضبط آخر الشهر (٣١ يناير + شهر = آخر فبراير). */
function addMonthsMs(baseMs, months) {
    const d = new Date(baseMs);
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + months);
    const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, lastDay));
    return d.getTime();
}

/** نهاية يوم تاريخ الانتهاء (yyyy-MM-dd) بالتوقيت العالمي، أو 0 لو التاريخ مش صالح. */
function expiryEndMs(text) {
    const s = String(text == null ? '' : text).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return 0;
    const ms = Date.parse(s + 'T23:59:59.999Z');
    return Number.isFinite(ms) ? ms : 0;
}

function create(d) {
    const { redis } = d;
    const sendHtml = d.sendHtml;
    const agencyKeyOf = d.agencyKeyOf || (() => '');
    const testKeyPath = d.publicKeyPath || ''; // اختبارات بس

    const permKey = agencyKey => `license_perm:${agencyKey}`;

    const stateKey = agencyKey => `license_state:${agencyKey}`;
    // سجل التفعيل: أول جهاز بيفعّل بيبدأ العدّاد، وكل أجهزة الوكالة بتنتهي معاه.
    const activationKey = agencyKey => `license_activation:${agencyKey}`;

    /** سجل التفعيل للوكالة، أو null لو لسه ما اتفعّلتش. */
    async function getActivation(agencyKey) {
        if (!agencyKey) return null;
        try {
            const rec = await redis.get(activationKey(agencyKey));
            if (!rec) return null;
            return {
                activated_at: String(rec.activated_at || ''),
                months: Number(rec.months || 0),
                expiry: String(rec.expiry || ''),
                extended_at: String(rec.extended_at || '')
            };
        } catch (err) {
            return null;
        }
    }

    /**
     * يضمن وجود سجل تفعيل للوكالة: أول مرة بيتكتب التاريخ والمدة، وأي مرة بعدها بيرجّع
     * نفس السجل من غير أي إعادة حساب (جهاز تاني اتفعّل بعد شهور ما بياخدش مدة جديدة).
     */
    async function ensureActivation(agencyKey, months, nowMs) {
        const existing = await getActivation(agencyKey);
        if (existing && existing.expiry) return existing;
        const m = Math.max(1, Number(months) || 0);
        const at = Number(nowMs) || Date.now();
        const rec = {
            activated_at: new Date(at).toISOString(),
            months: m,
            expiry: dateOnly(addMonthsMs(at, m)),
            extended_at: ''
        };
        try { await redis.set(activationKey(agencyKey), rec); } catch (err) { /* التخزين مش بوابة */ }
        return rec;
    }

    /**
     * تجديد: المدة الجديدة بتتضاف على المتبقي (قرار ١٩ ديسمبر) — الأساس هو الأبعد بين
     * النهارده وتاريخ الانتهاء الحالي، وبعدها بنزود الشهور اللي اتحددت في التجديد.
     */
    async function extendActivation(agencyKey, months, nowMs) {
        const act = await getActivation(agencyKey);
        const m = Math.max(1, Number(months) || 0);
        const now = Number(nowMs) || Date.now();
        const currentEnd = act && act.expiry ? expiryEndMs(act.expiry) : 0;
        const base = Math.max(now, currentEnd);
        const rec = {
            activated_at: (act && act.activated_at) || new Date(now).toISOString(),
            months: m,
            expiry: dateOnly(addMonthsMs(base, m)),
            extended_at: new Date(now).toISOString()
        };
        try { await redis.set(activationKey(agencyKey), rec); } catch (err) { /* ... */ }

        // كل الأجهزة بتنتهي مع الوكالة: بنحدّث سجلاتها و license_info عشان الصفحة والهاتف يشوفوا نفس التاريخ.
        try {
            const keys = (await redis.keys(`license_device:${agencyKey}:*`)) || [];
            for (const k of keys) {
                const dev = await redis.get(k);
                if (!dev) continue;
                dev.expiry = rec.expiry;
                await redis.set(k, dev);
            }
            const info = await redis.get(`license_info:${agencyKey}`);
            if (info) {
                info.expiry = rec.expiry;
                await redis.set(`license_info:${agencyKey}`, info);
            }
        } catch (err) {
            // تحديث السجلات للعرض؛ الحكم من سجل التفعيل.
        }

        return rec;
    }
    // إيقاف جهاز بعينه: السجل ده على مستوى الجهاز، والوكالة ليها سجلها المستقل.
    const deviceStateKey = (agencyKey, machineId) => `license_device_state:${agencyKey}:${String(machineId || '').trim()}`;

    /** حالة إيقاف جهاز: {disabled, by, at}. مفيش سجل = شغال. */
    async function getDeviceState(agencyKey, machineId) {
        try {
            const rec = await redis.get(deviceStateKey(agencyKey, machineId));
            return {
                disabled: !!(rec && rec.disabled),
                by: String((rec && rec.by) || ''),
                at: String((rec && rec.at) || '')
            };
        } catch (err) {
            return { disabled: false, by: '', at: '' };
        }
    }

    /** بيوقف أو يشغّل جهاز بعينه، ويسجّل مين وامتى. */
    async function setDeviceDisabled(agencyKey, machineId, disabled, by) {
        const rec = {
            disabled: !!disabled,
            by: String(by || 'admin'),
            at: new Date().toISOString()
        };
        await redis.set(deviceStateKey(agencyKey, machineId), rec);
        return rec;
    }
    const tamperKey = agencyKey => `license_tamper:${agencyKey}`;

    /** حالة الإيقاف: {disabled, by, at}. مفيش سجل = شغال. */
    async function getState(agencyKey) {
        if (!agencyKey) return { disabled: false, by: '', at: '' };
        try {
            const rec = await redis.get(stateKey(agencyKey));
            return {
                disabled: !!(rec && rec.disabled),
                by: String((rec && rec.by) || ''),
                at: String((rec && rec.at) || '')
            };
        } catch (err) {
            return { disabled: false, by: '', at: '' };
        }
    }

    /** بيوقف أو يشغّل ترخيص وكالة، ويسجّل مين وامتى. */
    async function setDisabled(agencyKey, disabled, by) {
        const rec = {
            disabled: !!disabled,
            by: String(by || 'admin'),
            at: new Date().toISOString()
        };
        await redis.set(stateKey(agencyKey), rec);
        return rec;
    }

    function disabledPayload(state) {
        const st = state || {};
        return {
            success: false,
            code: 'license_disabled',
            by: String(st.by || ''),
            at: String(st.at || ''),
            message: DISABLED_MESSAGE
        };
    }

    /**
     * سجل تلاعب الساعة: كل حدث بيتحفظ بقائمته، والصفحة بتعرض العدد وآخر مرة.
     * الحدث بييجي من الجهاز نفسه (كمبيوتر أو هاتف) بعد ما يكتشف إرجاع الساعة.
     */
    async function recordTamper(agencyKey, event) {
        const ev = {
            at: String((event && event.at) || new Date().toISOString()),
            machine_id: String((event && event.machine_id) || ''),
            kind: String((event && event.kind) || 'clock_rollback'),
            detail: String((event && event.detail) || '').slice(0, 400)
        };
        await redis.lpush(tamperKey(agencyKey), ev);
        await redis.ltrim(tamperKey(agencyKey), 0, 199);
        return ev;
    }

    /** ملخص التلاعب: العدد وآخر حدث. */
    async function getTamper(agencyKey) {
        if (!agencyKey) return { count: 0, last_at: '', last_machine: '', last_kind: '' };
        try {
            const items = (await redis.lrange(tamperKey(agencyKey), 0, 199)) || [];
            const last = items[0] || null;
            return {
                count: items.length,
                last_at: String((last && last.at) || ''),
                last_machine: String((last && last.machine_id) || ''),
                last_kind: String((last && last.kind) || '')
            };
        } catch (err) {
            return { count: 0, last_at: '', last_machine: '', last_kind: '' };
        }
    }


    /** قناع الوكالة كما هو محفوظ (نص base64url) أو ''. */
    async function getPerm(agencyKey) {
        if (!agencyKey) return '';
        try {
            const saved = await redis.get(permKey(agencyKey));
            return saved ? String(saved) : '';
        } catch (err) {
            return '';
        }
    }

    async function setPerm(agencyKey, perm) {
        const value = String(perm || '');
        await redis.set(permKey(agencyKey), value);
        return value;
    }

    const permIssuedKey = agencyKey => `license_perm_issued:${agencyKey}`;

    /** قناع الوكالة مع تاريخ المفتاح اللي كتبه ('' يعني مفيش تاريخ محفوظ). */
    async function getPermRecord(agencyKey) {
        if (!agencyKey) return { perm: '', issued: '' };
        try {
            const perm = await redis.get(permKey(agencyKey));
            const issued = await redis.get(permIssuedKey(agencyKey));
            return {
                perm: perm ? String(perm) : '',
                issued: issued ? String(issued) : ''
            };
        } catch (err) {
            return { perm: '', issued: '' };
        }
    }

    /**
     * كتابة القناع للأمام بس.
     *
     * السبب: كل جهاز بيسجّل مفتاحه عند كل تشغيل. قبل كده أي جهاز لسه على مفتاح قديم كان
     * بيرجّع صلاحيات الوكالة (الويب والسيرفر) لورا لمجرد إنه فتح. دلوقتي المفتاح الأقدم من
     * المحفوظ بيترفض كتابةً، والأحدث (أو نفس اليوم) هو اللي بيكتب.
     */
    async function setPermForward(agencyKey, perm, issued, by) {
        const incoming = String(issued || '').trim();
        const current = await getPermRecord(agencyKey);
        const isNewer = !current.issued || (!!incoming && incoming >= current.issued);
        if (!isNewer) {
            return { changed: false, perm: current.perm, issued: current.issued, reason: 'older_key' };
        }

        const value = String(perm || '');
        await redis.set(permKey(agencyKey), value);
        await redis.set(permIssuedKey(agencyKey), incoming);
        return { changed: true, perm: value, issued: incoming, by: String(by || '') };
    }

    /** هل الوكالة مسموح لها بالبند ده؟ (الوكالة اللي ما سجّلتش ترخيص = كله مفتوح). */
    async function hasPermission(agencyKey, itemKey) {
        const perm = await getPerm(agencyKey);
        return allows(decodeMask(perm), itemKey);
    }

    /**
     * بيحفظ مفتاح الترخيص للوكالة بعد التحقق من توقيعه.
     * meta.platform (desktop/mobile/web) و meta.device_name اختياريين: بيتحفظوا على سجل الجهاز
     * عشان صفحة العميل تعرض نوع كل جهاز. العميل القديم ما بيبعتهمش، فبنحافظ على اللي متسجل.
     */
    async function register(agencyKey, token, meta) {
        const lic = parseLicense(token, testKeyPath);
        if (!lic.ok) {
            return { ok: false, reason: lic.reason, message: 'مفتاح الترخيص غير صالح أو توقيعه مش مطابق.' };
        }

        const devState = await getDeviceState(agencyKey, lic.machineId);
        if (devState.disabled) {
            return { ok: false, reason: 'device_disabled', message: 'الجهاز ده موقوف من المطور. يرجى التواصل مع المطور لتشغيله تاني.' };
        }

        // الصلاحيات وتاريخ الوكالة بيتكتبوا للأمام بس: جهاز لسه على مفتاح قديم ما بيرجّعش
        // صلاحيات الوكالة لورا، وما بيغيّرش تاريخ انتهائها.
        const forward = await setPermForward(agencyKey, lic.perm, lic.issued, 'register');

        // مفتاح بالمدة (مفيش تاريخ ثابت): التاريخ بيتحسب من أول تفعيل للوكالة + المدة.
        let effectiveExpiry = lic.expiry;
        if (!effectiveExpiry && lic.months > 0) {
            if (forward.changed) {
                const act = await ensureActivation(agencyKey, lic.months);
                effectiveExpiry = act.expiry;
            } else {
                const act = await getActivation(agencyKey);
                effectiveExpiry = act ? act.expiry : '';
            }
        }

        let previousInfo = null;
        try {
            previousInfo = await redis.get(`license_info:${agencyKey}`);
        } catch (err) {
            previousInfo = null;
        }

        try {
            const nowIso = new Date().toISOString();
            if (forward.changed || !previousInfo) {
                await redis.set(`license_info:${agencyKey}`, {
                    perm: forward.changed ? lic.perm : String((previousInfo && previousInfo.perm) || ''),
                    machine_id: lic.machineId,
                    client_name: lic.clientName,
                    type: lic.type,
                    expiry: effectiveExpiry,
                    months: lic.months,
                    devices_allowed: Number(lic.devices || 0),
                    registered_at: nowIso
                });
            }

            // سجل كل جهاز على حدة: صفحة المطوّر بتعرض كود كل جهاز وآخر اتصال بيه.
            // أول تسجيل بيحفظ تاريخ التفعيل، وكل تسجيل بعده بيحدّث آخر اتصال بس.
            const deviceKey = `license_device:${agencyKey}:${lic.machineId}`;
            const previous = await redis.get(deviceKey);
            const wantPlatform = String((meta && meta.platform) || '').toLowerCase();
            const platform = ['desktop', 'mobile', 'web'].indexOf(wantPlatform) > -1
                ? wantPlatform
                : String((previous && previous.platform) || 'desktop');
            const deviceName = String((meta && meta.device_name) || (previous && previous.device_name) || lic.clientName || '');
            await redis.set(deviceKey, {
                machine_id: lic.machineId,
                client_name: lic.clientName,
                device_name: deviceName,
                platform,
                type: lic.type,
                expiry: effectiveExpiry,
                months: lic.months,
                perm: lic.perm,
                devices_allowed: Number(lic.devices || 0),
                registered_at: (previous && previous.registered_at) || nowIso,
                last_seen: nowIso
            });
        } catch (err) {
            // المعلومة الإضافية للعرض بس.
        }

        const mask = decodeMask(lic.perm);
        let granted = 0;
        for (const it of CATALOG.items) {
            if (allows(mask, it.key)) granted++;
        }

        return { ok: true, perm: lic.perm, granted, total: CATALOG.items.length, license: lic };
    }

    /**
     * أجهزة الوكالة المسجّلة على السيرفر (كمبيوتر/موبايل) بحالة كل واحد.
     * الحالة من تاريخ انتهاء الجهاز نفسه، والإيقاف من سجل الوكالة (الإيقاف لكل الوكالة مش لكل جهاز).
     * @param {string} agencyKey
     * @param {{expiring_days?:number}} [opts] عدد الأيام اللي يعتبر فيها الترخيص «قرب ينتهي»
     */
    async function devicesOf(agencyKey, opts) {
        const key = String(agencyKey || '').trim();
        if (!key) return [];
        const soonDays = Math.max(1, Number((opts && opts.expiring_days) || 14));
        let keys = [];
        try { keys = (await redis.keys(`license_device:${key}:*`)) || []; } catch (err) { keys = []; }
        const state = await getState(key);
        const out = [];
        for (const k of keys) {
            let rec = null;
            try { rec = await redis.get(k); } catch (err) { rec = null; }
            if (!rec) continue;
            const expiry = String(rec.expiry || '').trim();
            const endMs = expiryEndMs(expiry);
            const nowMs = Date.now();
            const daysLeft = endMs ? Math.ceil((endMs - nowMs) / 86400000) : null;
            const devState = await getDeviceState(key, rec.machine_id);
            let st = 'active';
            if (state.disabled || devState.disabled) st = 'disabled';
            else if (endMs && nowMs > endMs) st = 'expired';
            else if (endMs && daysLeft <= soonDays) st = 'expiring';
            out.push({
                machine_id: String(rec.machine_id || ''),
                device_name: String(rec.device_name || rec.client_name || ''),
                platform: String(rec.platform || 'desktop'),
                type: String(rec.type || ''),
                expiry,
                days_left: daysLeft,
                state: st,
                registered_at: String(rec.registered_at || ''),
                last_seen: String(rec.last_seen || ''),
                devices_allowed: Number(rec.devices_allowed || 0),
                device_disabled: !!devState.disabled,
                agency_key: key
            });
        }
        out.sort((a, b) => String(b.last_seen || b.registered_at).localeCompare(String(a.last_seen || a.registered_at)));
        return out;
    }

    /** البنود المطلوبة لكل مسار: مصفوفة مفاتيح، أو null لو المسار مفتوح في كل التراخيص. */
    function requirement(pathname) {
        const p = String(pathname || '');

        if (p.startsWith('/api/mobile/')) return ['Feature_Mobile'];
        if (p === '/api/sync/push' || p === '/api/sync') return ['Settings_CloudSync'];
        if (p.startsWith('/api/archive/')) return ['Feature_CloudArchive'];
        if (p.startsWith('/api/web/')) return ['Feature_Web'];
        if (p === '/app' || p === '/screens' || p === '/screens.print' || p === '/reports') return ['Feature_Web'];

        // النسخ الاحتياطي السحابي مفتوح في كل التراخيص (حماية بيانات العميل، مش ميزة).
        return null;
    }

    /**
     * الانتهاء بيتحسب من تاريخ السيرفر نفسه، مش من الكمبيوتر ومش من ساعة أي جهاز.
     * علامة الماء (`license_seen:<key>`) بتحفظ أقصى تاريخ شافه السيرفر للوكالة، فإرجاع
     * ساعة السيرفر لورا ما بيمدّدش الترخيص.
     */
    async function licenseClock(agencyKey) {
        if (!agencyKey) return { known: false, expired: false, expiry: '' };

        let info = null;
        try {
            info = await redis.get(`license_info:${agencyKey}`);
        } catch (err) {
            info = null;
        }

        const expiry = String((info && info.expiry) || '').trim();
        const endMs = expiryEndMs(expiry);
        if (!endMs) {
            // مفيش تاريخ موقّع (مفتاح دائم أو وكالة ما سجّلتش) = مفيش انتهاء.
            return { known: false, expired: false, expiry: expiry };
        }

        const seenKey = `license_seen:${agencyKey}`;
        let seenMs = 0;
        try {
            seenMs = Date.parse(String((await redis.get(seenKey)) || '')) || 0;
        } catch (err) {
            seenMs = 0;
        }

        const nowMs = Date.now();
        const effectiveMs = Math.max(nowMs, seenMs);
        if (effectiveMs > seenMs) {
            try {
                await redis.set(seenKey, new Date(effectiveMs).toISOString());
            } catch (err) {
                // العلامة للتقوية بس؛ فشل حفظها مش بيمنع الرفض.
            }
        }

        return { known: true, expired: effectiveMs > endMs, expiry: expiry, seenMs: effectiveMs };
    }

    function expiredPayload(expiry) {
        return {
            success: false,
            code: 'license_expired',
            expiry: String(expiry || ''),
            message: `انتهت فترة الترخيص في (${expiry}). الويب والموبايل بيقفلوا مع الكمبيوتر في نفس اللحظة. `
                + 'جدّد المفتاح من شاشة الترخيص على الكمبيوتر، وبعدها افتح تاني.'
        };
    }

    function lockedPayload(deniedKeys) {
        const first = deniedKeys[0];
        return {
            success: false,
            code: 'permission_locked',
            item: first,
            message: `«${itemLabel(first)}» مش ضمن اتفاق الترخيص الحالي. ${UPGRADE_MESSAGE}`
        };
    }

    /** بيرجع مصفوفة البنود المرفوضة (فاضية = مسموح). */
    async function deniedFor(agencyKey, keys) {
        const perm = await getPerm(agencyKey);
        const mask = decodeMask(perm);
        return keys.filter(k => !allows(mask, k));
    }

    function isHtmlRoute(pathname) {
        return pathname === '/app' || pathname === '/screens' || pathname === '/screens.print' || pathname === '/reports';
    }

    /**
     * بند طلب التجديد جوه صفحة القفل: المبلغ، فودافون كاش/إنستاباي، رفع صورة التحويل،
     * ورقم المطور لو النت مقطوع. الكارت مكانه جاهز وبيقول «لسه مش مفعّل» لحد ما يبقى فيه حساب تاجر.
     */
    function renewalHtml(agencyKey, expiry, platform) {
        const key = String(agencyKey || '').replace(/[<>&"']/g, '');
        const exp = String(expiry || '').replace(/[<>&"']/g, '');
        return `<div style="margin-top:18px;border-top:1px solid #243040;padding-top:16px;text-align:right">
<div id="mzAmount" style="font-size:15px;font-weight:700;color:#F4EDEA;margin-bottom:6px">${exp ? 'تاريخ الانتهاء: ' + exp : ''}</div>
<div id="mzPay" style="font-size:13px;color:#9FB0C0;line-height:2;margin-bottom:8px">بيتم تحميل بيانات الدفع…</div>
<textarea id="mzNote" rows="2" placeholder="ملاحظة (اختياري): اسم الوكالة أو أي تفاصيل تحب تضيفها" style="width:100%;box-sizing:border-box;background:#0B0F14;color:#F4EDEA;border:1px solid #243040;border-radius:8px;padding:8px;font-family:inherit"></textarea>
<button id="mzRenew" style="margin-top:10px;width:100%;padding:11px;border:0;border-radius:9px;background:#1D4ED8;color:#fff;font-weight:700;cursor:pointer">طلب تجديد</button>
<div id="mzMsg" style="margin-top:10px;font-size:13px;color:#C8B8B5;min-height:20px"></div>
<div id="mzUploadBox" style="display:none;margin-top:10px;border:1px dashed #243040;border-radius:10px;padding:10px">
  <div style="font-size:13px;color:#F4EDEA;font-weight:700;margin-bottom:6px">حوّلت؟ ارفع صورة التحويل</div>
  <input id="mzFile" type="file" accept="image/*" style="font-size:12px;color:#C8B8B5">
  <button id="mzUpload" style="margin-top:8px;width:100%;padding:9px;border:0;border-radius:8px;background:#0D7857;color:#fff;font-weight:700;cursor:pointer">ارفع الصورة</button>
  <div id="mzUpMsg" style="margin-top:8px;font-size:12px;color:#C8B8B5"></div>
</div>
<div style="margin-top:8px;font-size:13px;color:#9FB0C0">أو كلّم المطور مباشرة: <b style="color:#F4EDEA">01553340404</b> — <a href="https://wa.me/201553340404" style="color:#38bdf8">واتساب</a></div>
</div>
<script>
(function(){
  var KEY = '${key}', PLATFORM = '${platform || 'web'}';
  var b = document.getElementById('mzRenew'), m = document.getElementById('mzMsg'), n = document.getElementById('mzNote');
  var pay = document.getElementById('mzPay'), amountEl = document.getElementById('mzAmount');
  var upBox = document.getElementById('mzUploadBox'), upBtn = document.getElementById('mzUpload'), fileEl = document.getElementById('mzFile'), upMsg = document.getElementById('mzUpMsg');
  var requestId = '', money = 0;

  fetch('/api/renewal/info?key=' + encodeURIComponent(KEY), { headers: { 'x-api-key': KEY } })
    .then(function(r){ return r.json(); })
    .then(function(j){
      money = Number(j.amount || 0);
      var lines = [];
      lines.push(money > 0 ? 'المبلغ المطلوب للتجديد: <b style="color:#F4EDEA">' + money + ' ج</b>' : 'المبلغ بيتحدد مع المطور.');
      if (j.pay && j.pay.vodafone) lines.push('فودافون كاش: <b style="color:#F4EDEA">' + j.pay.vodafone + '</b>');
      if (j.pay && j.pay.instapay) lines.push('إنستاباي: <b style="color:#F4EDEA">' + j.pay.instapay + '</b>');
      lines.push('الكارت: ' + (j.pay && j.pay.card_enabled ? 'متاح' : 'لسه مش مفعّل — استخدم فودافون كاش أو إنستاباي.'));
      pay.innerHTML = lines.join('<br>');
    })
    .catch(function(){ pay.textContent = 'بيتم تحميل بيانات الدفع… لو ما ظهرتش، حوّل على رقم المطور تحت.'; });

  if (b) b.onclick = function(){
    b.disabled = true; m.style.color = '#C8B8B5'; m.textContent = 'بيبعت الطلب…';
    fetch('/api/renewal/request', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ agency_key: KEY, platform: PLATFORM, note: n.value }) })
      .then(function(r){ return r.json().then(function(j){ return { ok: r.ok, j: j }; }); })
      .then(function(x){
        b.disabled = false;
        if (x.ok && x.j && x.j.success) {
          requestId = x.j.request.id;
          m.style.color = '#22c55e';
          m.textContent = (x.j && x.j.message) || ('تم إرسال طلب التجديد ✔ رقمه ' + requestId + '. حوّلت المبلغ؟ ارفع صورة التحويل تحت.');
          upBox.style.display = 'block';
          return;
        }
        m.style.color = x.j && x.j.code === 'renewal_duplicate' ? '#f59e0b' : '#ef4444';
        m.textContent = (x.j && x.j.message) || 'تعذّر إرسال الطلب. كلّم المطور على 01553340404.';
      })
      .catch(function(){ b.disabled = false; m.style.color = '#ef4444'; m.textContent = 'النت مقطوع — ابعت واتساب أو كلّم المطور على 01553340404.'; });
  };

  if (upBtn) upBtn.onclick = function(){
    var f = fileEl.files && fileEl.files[0];
    if (!f) { upMsg.style.color = '#ef4444'; upMsg.textContent = 'اختار صورة التحويل الأول.'; return; }
    if (!requestId) { upMsg.style.color = '#ef4444'; upMsg.textContent = 'ابعت طلب التجديد الأول، وبعدها ارفع الصورة.'; return; }
    upBtn.disabled = true; upMsg.style.color = '#C8B8B5'; upMsg.textContent = 'بيرفع…';
    var fr = new FileReader();
    fr.onload = function(){
      fetch('/api/renewal/receipt', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ agency_key: KEY, request_id: requestId, image: fr.result }) })
        .then(function(r){ return r.json().then(function(j){ return { ok: r.ok, j: j }; }); })
        .then(function(x){
          upBtn.disabled = false;
          if (x.ok && x.j && x.j.success) { upMsg.style.color = '#22c55e'; upMsg.textContent = 'الصورة وصلت ✔ المطور هيراجعها.'; return; }
          upMsg.style.color = '#ef4444'; upMsg.textContent = (x.j && x.j.message) || 'تعذّر رفع الصورة. ابعت الصورة واتساب على 01553340404.';
        })
        .catch(function(){ upBtn.disabled = false; upMsg.style.color = '#ef4444'; upMsg.textContent = 'النت مقطوع — ابعت الصورة واتساب على 01553340404.'; });
    };
    fr.readAsDataURL(f);
  };
})();
</script>`;
    }

    function lockedPageHtml(title, message, extra) {
        return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>
<body style="margin:0;background:#0B0F14;color:#F4EDEA;font-family:system-ui,Segoe UI,Tahoma,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh">
<div style="max-width:520px;padding:28px;text-align:center">
<div style="font-size:44px;margin-bottom:14px">🔒</div>
<h2 style="margin:0 0 12px;font-size:20px">${title}</h2>
<p style="margin:0;line-height:1.9;color:#C8B8B5">${message}</p>
${extra || ''}
</div></body></html>`;
    }

    /** بوابة واحدة على مستوى السيرفر: true = اترفض واترد عليه. */
    async function gate(req, res, pathname, query, sendJson) {
        const need = requirement(pathname);
        if (!need) return false;

        const agencyKey = String(agencyKeyOf(req, query) || '').trim();
        if (!agencyKey) return false; // المسار نفسه هيرفض طلب بلا كود وكالة

        // الإيقاف من صفحة المطوّر أول حاجة: قرار صاحب البرنامج بيقفل كل حاجة فوراً برسالته.
        const state = await getState(agencyKey);
        if (state.disabled) {
            const blocked = disabledPayload(state);
            if (typeof sendHtml === 'function' && isHtmlRoute(pathname)) {
                sendHtml(res, 403, lockedPageHtml('الترخيص موقوف', blocked.message, renewalHtml(agencyKey, '', 'web')));
                return true;
            }

            sendJson(res, 403, blocked);
            return true;
        }

        // الانتهاء بعده: ترخيص خلص = الويب والموبايل مقفولين، حتى لو البنود مفتوحة.
        const clock = await licenseClock(agencyKey);
        if (clock.expired) {
            const expired = expiredPayload(clock.expiry);
            if (typeof sendHtml === 'function' && isHtmlRoute(pathname)) {
                sendHtml(res, 403, lockedPageHtml('انتهى الترخيص', expired.message, renewalHtml(agencyKey, clock.expiry, 'web')));
                return true;
            }

            sendJson(res, 403, expired);
            return true;
        }

        const denied = await deniedFor(agencyKey, need);
        if (denied.length === 0) return false;

        const payload = lockedPayload(denied);

        if (typeof sendHtml === 'function' && isHtmlRoute(pathname)) {
            sendHtml(res, 403, lockedPageHtml('البوابة مش ضمن ترخيصك', payload.message));
            return true;
        }

        sendJson(res, 403, payload);
        return true;
    }

    return {
        CATALOG,
        getPerm,
        setPerm,
        getPermRecord,
        setPermForward,
        getState,
        setDisabled,
        getDeviceState,
        setDeviceDisabled,
        getActivation,
        ensureActivation,
        extendActivation,
        disabledPayload,
        recordTamper,
        getTamper,
        hasPermission,
        register,
        devicesOf,
        parseLicense,
        requirement,
        gate,
        deniedFor,
        lockedPayload,
        expiredPayload,
        licenseClock,
        decodeMask,
        allows,
        loadPublicKey,
        UPGRADE_MESSAGE,
        DISABLED_MESSAGE,
        PINNED_PUBLIC_KEY_SHA256
    };
}

module.exports = { create, parseLicense, decodeMask, allows, loadPublicKey, UPGRADE_MESSAGE, DISABLED_MESSAGE, PINNED_PUBLIC_KEY_SHA256, CATALOG };
