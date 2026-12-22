'use strict';
/*
 * سجل الأجهزة المقترنة بالوكالة على السحابة.
 *
 * المشكلة اللي بيحلها: شاشة «الأجهزة المقترنة» في نافذة الربط على الكمبيوتر كانت بتقرا جدول
 * registered_devices المحلي بس. الهاتف اللي بيقترن من برّه شبكة المحل (عن طريق السحابة) ما كانش
 * بيتسجّل في أي مكان على السحابة، فما كانش يقدر يظهر في القايمة أبداً.
 *
 * المسارات:
 *   POST /api/mobile/devices/announce   الهاتف يعلن نفسه (مرة كل فترة مع المزامنة)
 *   GET  /api/mobile/devices            الكمبيوتر يقرا قايمة أجهزة وكالته
 *
 * الأمان: كود الوكالة هو الحارس في الاتجاهين، زي بقية مسارات المزامنة. الرد ما فيهوش أي سر:
 * لا سر جهاز ولا بصمة مفتاح — معرّف الجهاز واسمه ومنصته وآخر ظهور بس.
 * السجل معلومة للعرض: الاعتماد والوقف وفك الاقتران مكانهم قاعدة الكمبيوتر (registered_devices)،
 * والقايمة في الشاشة بتدمج الاتنين.
 */
const MAX_DEVICES = 200;
const MAX_ID = 64;
const MAX_NAME = 120;
const MAX_PLATFORM = 40;
const MAX_USER = 120;
// حالات الجهاز: مقترن / المزامنة معطّلة (مقترن بس مش بيزامن) / مفصول (اتشال خلاص).
// الحالة بتتكتب على السحابة عشان تفضل بعد إعادة تشغيل الكمبيوتر، والسحابة بترفض أوامر
// الجهاز المفصول أو المعطّل قبل ما تتطابور.
const STATES = ['paired', 'disabled', 'revoked'];

const text = (v, max) => String(v === undefined || v === null ? '' : v).trim().slice(0, max);

function create(deps) {
    const { redis, sendJson, readJson, requireKnownAgencyKey, isDesktopDevice, log } = deps;

    const keyOf = (req, query, body) => String(
        (body && (body.agency_key || body.key)) || req.headers['x-api-key'] || req.headers['x-agency-key'] || (query && query.key) || ''
    ).trim();

    const hashKey = k => `paired_devices:${k}`;

    const parseOne = raw => {
        if (!raw) return null;
        try {
            const rec = JSON.parse(raw);
            return rec && typeof rec === 'object' ? rec : null;
        } catch (err) {
            return null;
        }
    };

    async function readAll(key) {
        let raw = null;
        try {
            raw = await redis.hgetall(hashKey(key));
        } catch (err) {
            raw = null;
        }

        if (!raw || typeof raw !== 'object') return [];

        const out = [];
        for (const id of Object.keys(raw)) {
            const rec = parseOne(raw[id]);
            if (rec && rec.id) out.push(rec);
        }

        // الأحدث ظهوراً الأول: الشاشة بتعرض المتصل دلوقتي في الأول.
        out.sort((a, b) => String(b.last_seen || '').localeCompare(String(a.last_seen || '')));
        return out;
    }

    // الاحتفاظ بالسجل محدود: الأجهزة اللي بقالها أطول وقت ما ظهرتش بتتشال الأول.
    async function prune(key) {
        const all = await readAll(key);
        if (all.length <= MAX_DEVICES) return;
        const drop = all.slice(MAX_DEVICES);
        for (const rec of drop) {
            try {
                await redis.hdel(hashKey(key), rec.id);
            } catch (err) {
                // التقليم مش حرج: الصف الزيادة يفضل لحد المحاولة الجاية
            }
        }
    }

    // ===== إعلان الهاتف عن نفسه =====
    async function announce(req, res, query) {
        const body = (await readJson(req)) || {};
        const key = keyOf(req, query, body);
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });

        const id = text(body.device_id || body.deviceId, MAX_ID);
        if (!id) return sendJson(res, 400, { success: false, message: 'معرّف الجهاز مطلوب.' });

        let previous = null;
        try {
            previous = parseOne(await redis.hget(hashKey(key), id));
        } catch (err) {
            previous = null;
        }

        const now = new Date().toISOString();
        const rec = {
            id,
            name: text(body.device_name || body.deviceName, MAX_NAME) || (previous && previous.name) || '',
            platform: text(body.platform, MAX_PLATFORM) || (previous && previous.platform) || '',
            user: text(body.user_name || body.userName, MAX_USER) || (previous && previous.user) || '',
            first_seen: (previous && previous.first_seen) || now,
            last_seen: now,
            source: 'cloud',
            // الإعلان ما بيرجّعش جهاز مفصول لحالة «مقترن»: الحالة بتتغير من الكمبيوتر بس.
            state: (previous && previous.state) || 'paired',
            state_at: (previous && previous.state_at) || ''
        };

        try {
            await redis.hset(hashKey(key), { [id]: JSON.stringify(rec) });
        } catch (err) {
            return sendJson(res, 503, { success: false, message: 'تعذر حفظ سجل الأجهزة الآن، حاول مع المزامنة الجاية.' });
        }

        await prune(key);
        return sendJson(res, 200, { success: true, device: rec });
    }

    // ===== تغيير حالة جهاز (فصل / تعطيل / إعادة اقتران) =====
    // الحارس هنا توكن جهاز الكمبيوتر، مش كود الوكالة: الهاتف معاه كود الوكالة، ولو كان هو اللي
    // بيغيّر حالته كان يقدر يشيل فصله بنفسه.
    async function setState(req, res, query) {
        const body = (await readJson(req)) || {};
        const key = keyOf(req, query, body);
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });

        const id = text(body.device_id || body.deviceId, MAX_ID);
        if (!id) return sendJson(res, 400, { success: false, message: 'معرّف الجهاز مطلوب.' });

        const state = text(body.state, 16).toLowerCase();
        if (STATES.indexOf(state) < 0) {
            return sendJson(res, 400, { success: false, message: 'حالة الجهاز غير معروفة.' });
        }

        const token = req.headers['x-ops-device-token'];
        const allowed = typeof isDesktopDevice === 'function' && isDesktopDevice(token, key);
        if (!allowed) {
            return sendJson(res, 401, {
                success: false,
                code: 'device_token_required',
                message: 'تغيير حالة الأجهزة بيتعمل من الكمبيوتر بعد ما يسجّل نفسه على السحابة. افتح شاشة الربط على الكمبيوتر وحاول تاني.'
            });
        }

        let previous = null;
        try {
            previous = parseOne(await redis.hget(hashKey(key), id));
        } catch (err) {
            previous = null;
        }

        const now = new Date().toISOString();
        const rec = {
            id,
            name: (previous && previous.name) || '',
            platform: (previous && previous.platform) || '',
            user: (previous && previous.user) || '',
            first_seen: (previous && previous.first_seen) || now,
            last_seen: (previous && previous.last_seen) || '',
            source: (previous && previous.source) || 'cloud',
            state,
            state_at: now
        };

        try {
            await redis.hset(hashKey(key), { [id]: JSON.stringify(rec) });
        } catch (err) {
            return sendJson(res, 503, { success: false, message: 'تعذر حفظ حالة الجهاز الآن، حاول تاني.' });
        }

        if (log) log(`devices: state ${state} for ${id.slice(0, 8)}…`);
        return sendJson(res, 200, { success: true, device: rec });
    }

    // حالة جهاز واحدة كما تعرفها السحابة ('' لو مش مسجّل عندنا).
    async function getState(key, deviceId) {
        try {
            const rec = parseOne(await redis.hget(hashKey(key), String(deviceId || '').trim()));
            return rec && rec.state ? String(rec.state) : '';
        } catch (err) {
            return '';
        }
    }

    // ===== قايمة الأجهزة للوكالة =====
    async function list(req, res, query) {
        const key = keyOf(req, query, {});
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });

        const devices = await readAll(key);
        return sendJson(res, 200, {
            success: true,
            count: devices.length,
            devices,
            // وقت السيرفر: الشاشة بتحسب «متصل الآن» عليه، فساعة الكمبيوتر ما تأثرش على الحالة.
            server_time: new Date().toISOString()
        });
    }

    async function handle(req, res, pathname, query) {
        if (pathname === '/api/mobile/devices/announce' && req.method === 'POST') {
            await announce(req, res, query);
            return true;
        }

        if (pathname === '/api/mobile/devices' && req.method === 'GET') {
            await list(req, res, query);
            return true;
        }

        if (pathname === '/api/mobile/devices/state' && req.method === 'POST') {
            await setState(req, res, query);
            return true;
        }

        return false;
    }

    return { handle, announce, list, setState, getState };
}

module.exports = { create };
