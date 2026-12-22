'use strict';
/*
 * قناة أوامر الهاتف عبر السحابة (Parity3 cloud relay).
 *
 * الفكرة: الهاتف ما بينفّذش فلوس بنفسه. بيبعت الأمر للسحابة، والسحابة بتوصّله للكمبيوتر،
 * والكمبيوتر بينفّذه بنفس دوال DbManager وقواعده وصلاحياته، والنتيجة بترجع للهاتف.
 * يبقى محرك واحد بس هو اللي بيرحّل القيود — نفس قاعدة الشبكة المحلية، بس من أي مكان.
 *
 * المسارات:
 *   POST /api/mobile/ops/login    الهاتف: تسجيل دخول مرة واحدة -> توكن أوامر موقّع (يربط الأمر بالمستخدم)
 *   POST /api/mobile/ops          الهاتف: دفع الأوامر (لا يُرجع "تم" أبداً قبل تنفيذ الكمبيوتر)
 *   GET  /api/mobile/ops/pull     الكمبيوتر: سحب الأوامر المستحقة
 *   POST /api/mobile/ops/ack      الكمبيوتر: تأكيد النتيجة (done / rejected / pending)
 *   GET  /api/mobile/ops/results  الهاتف: قراءة نتائج أوامر بعينها
 *   GET  /api/mobile/ops/status   الهاتف: هل الكمبيوتر متصل؟ وكام أمر مستني؟
 *
 * ضمانات لا تُكسر:
 *  - OpId هو مفتاح منع التكرار من أوله لآخره: في السحابة (hsetnx) وفي الكمبيوتر (جدول parity3_ops).
 *  - الأمر ما بيتشالش من الطابور غير لما تيجي نتيجته. التسليم بلا حذف، والتأكيد هو اللي بيقفل.
 *  - الأمر المسلّم اللي ما اتأكدش خلال مهلة بيرجع للطابور ويتسلّم تاني — والكمبيوتر بيرد بنتيجته المخزنة
 *    من غير ما ينفّذه تاني.
 *  - «pending» مش نتيجة نهائية: معناها جهاز تاني بينفّذ نفس الأمر دلوقتي. بتتخزن كعلامة مؤقتة (الهاتف يشوفها)،
 *    والأمر بيفضل في الطابور ليتسلّم تاني بعد مهلة التسليم. أول نتيجة نهائية (done/rejected) هي اللي تثبت.
 *  - أي وكالة بتشوف طابورها هي بس (المفاتيح كلها مربوطة بكود الوكالة)، والأمر مربوط بمستخدم موقّع.
 * بيتربط بـ api/index.js عن طريق create({...}).
 */
const crypto = require('crypto');

const MAX_OPS_PER_PUSH = 50;
const MAX_BODY_OPS = 200;
const MAX_OP_ID = 80;
const MAX_OP_TYPE = 80;
const MAX_PAYLOAD_CHARS = 256 * 1024;
const MAX_PENDING = 1000;
// مهلة التأكيد: أمر اتسلّم للكمبيوتر وما جاش تأكيده خلالها يرجع للطابور تاني (قابل للضبط للاختبار)
const INFLIGHT_MS = Number(process.env.OPS_INFLIGHT_MS) || 120 * 1000;
const RESULT_TTL = 60 * 60 * 24 * 30;
const OPS_TTL = 60 * 60 * 24 * 30;
const TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 30;

const b64u = v => Buffer.from(v).toString('base64url');

function create(deps) {
    const { redis, sendJson, readJson, requireKnownAgencyKey, secret, verifyPassword, log, deviceState } = deps;
    if (!secret) throw new Error('opsrelay: SESSION_SECRET required');
    // بوابة بند الترخيص للأوامر (نفس قاعدة الويب). اختيارية عشان الاختبارات القديمة تشتغل زي ما هي:
    // من غيرها ما فيهاش فحص بند، ومعاها كل أمر بيتفحص قبل ما يتطابور.
    const licenceGuard = typeof deps.licenceGuard === 'function' ? deps.licenceGuard : null;

    const K = {
        ops: k => `opsq:${k}`,
        order: k => `opsq:order:${k}`,
        inflight: k => `opsq:inflight:${k}`,
        attempts: k => `opsq:attempts:${k}`,
        res: k => `opsq:res:${k}`,
        pending: k => `opsq:pending:${k}`,
        lastPull: k => `opsq:lastpull:${k}`
    };

    const keyFrom = (req, query, body) => String(
        (body && (body.agency_key || body.key)) || req.headers['x-api-key'] || req.headers['x-agency-key'] || (query && query.key) || ''
    ).trim();

    // ===== توكن أوامر موقّع: كود الوكالة + رقم المستخدم + صلاحية =====
    const signToken = payload => {
        const body = b64u(JSON.stringify(payload));
        const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
        return `${body}.${sig}`;
    };

    const verifyToken = (token, agencyKey) => {
        try {
            const [body, sig] = String(token || '').split('.');
            if (!body || !sig) return null;
            const good = crypto.createHmac('sha256', secret).update(body).digest('base64url');
            const a = Buffer.from(sig);
            const b = Buffer.from(good);
            if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
            const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
            // توكن الأوامر مش توكن جلسة ويب: لازم يكون معلَّم بنوعه، عشان ما ينفعش يستخدم كجلسة دخول.
            if (!p || p.t !== 'ops' || p.k !== agencyKey || !p.exp || p.exp < Date.now()) return null;
            return p;
        } catch {
            return null;
        }
    };

    // ===== توكن الجهاز (الكمبيوتر): النوع الثالث، منفصل عن توكن الأوامر بالكامل =====
    // السحب والتأكيد كانوا بكود الوكالة وحده، فأي حد معاه الكود يقدر يأكّد أمر «تم» بلا تنفيذ.
    // التوكن ده مربوط بجهاز واحد (d) ومُوقّع بنفس المفتاح بس بنوع مختلف، فتوكن الهاتف ما يقدرش
    // يسحب أو يأكّد، وتوكن الجهاز ما يقدرش يدفع أوامر باسم مستخدم.
    const DEVICE_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
    const MIN_DEVICE_SECRET = 32;

    // الوضع الصارم: كود الوكالة لوحده ما يكفيش للسحب/التأكيد. مقفول افتراضياً لحد ما الأجهزة
    // المتركّبة تتحدّث، وكل سحب بالكود وحده بيتسجل عشان نعرف امتى نقفله.
    const deviceStrict = () => process.env.OPS_DEVICE_STRICT === '1' || process.env.OPS_DEVICE_STRICT === 'true';

    // السر ما بيتخزنش خام: هاش مربوط بمعرّف الجهاز. القيمة نفسها ما بتظهرش في لوج ولا في توكن.
    const deviceHash = (deviceId, deviceSecret) =>
        crypto.createHash('sha256').update(`mizan-device\n${deviceId}\n${deviceSecret}`).digest('hex');

    const keyFingerprint = key => crypto.createHash('sha256').update(String(key || '')).digest('hex').slice(0, 8);

    const verifyDeviceToken = (token, agencyKey) => {
        try {
            const [body, sig] = String(token || '').split('.');
            if (!body || !sig) return null;
            const good = crypto.createHmac('sha256', secret).update(body).digest('base64url');
            const a = Buffer.from(sig);
            const b = Buffer.from(good);
            if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
            const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
            // نوع مختلف (dev) ومربوط بجهاز: توكن الهاتف مرفوض هنا حتى لو توقيعه سليم.
            if (!p || p.t !== 'dev' || p.k !== agencyKey || !p.d || !p.exp || p.exp < Date.now()) return null;
            return p;
        } catch {
            return null;
        }
    };

    // حارس السحب والتأكيد: توكن جهاز صالح، أو وضع توافق مسجَّل لحد ما الوضع الصارم يتفتح.
    const deviceGuard = req => {
        const tok = verifyDeviceToken(req.headers['x-ops-device-token'], req.__opsKey);
        if (tok) return null;
        if (deviceStrict()) {
            return {
                success: false,
                code: 'device_token_required',
                message: 'توثيق الجهاز مطلوب لهذه العملية. سجّل الجهاز من جديد.'
            };
        }
        try {
            // بلا أي قيمة سرية: بصمة الكود فقط، والسر لا يُسجَّل أبداً.
            if (log) log(`opsrelay: key-only ${req.method} ${req.url || ''} keyFp=${keyFingerprint(req.__opsKey)}`);
        } catch { }
        return null;
    };

    const usersOf = agency => (agency && Array.isArray(agency.users) ? agency.users : []);

    const findUser = (agency, username) => {
        const u = String(username || '').trim().toLowerCase();
        if (!u) return null;
        return usersOf(agency).find(x => String((x && (x.Username || x.username)) || '').trim().toLowerCase() === u) || null;
    };

    const userIdOf = u => Number(u && (u.Id !== undefined ? u.Id : u.id)) || 0;

    const isActive = u => {
        const v = u && (u.IsActive !== undefined ? u.IsActive : u.is_active);
        return v === undefined || v === null ? true : !(v === false || v === 0 || v === 'false' || v === '0');
    };

    const sanitizeOp = raw => {
        if (!raw || typeof raw !== 'object') return null;
        const opId = String(raw.opId || '').trim();
        const opType = String(raw.opType || '').trim();
        if (!opId || opId.length > MAX_OP_ID) return null;
        if (!opType || opType.length > MAX_OP_TYPE) return null;
        const payload = raw.payload === undefined || raw.payload === null ? {} : raw.payload;
        const payloadJson = JSON.stringify(payload);
        if (payloadJson.length > MAX_PAYLOAD_CHARS) return null;
        return {
            opId,
            opType,
            userId: Number(raw.userId) || 0,
            createdBy: String(raw.createdBy || '').slice(0, 120),
            payload,
            at: new Date().toISOString()
        };
    };

    // علامة «قيد التنفيذ على جهاز»: مش نتيجة نهائية، وعمرها محدود، وما بتمنعش إعادة التسليم.
    const pendingJson = r => JSON.stringify({
        opId: r.opId,
        status: 'pending',
        message: r.message || '',
        data: null,
        pending: true,
        at: r.at || ''
    });

    const resultJson = r => JSON.stringify({
        opId: r.opId,
        status: r.status,
        message: r.message || '',
        data: r.data === undefined ? null : r.data,
        at: r.at || ''
    });

    // ===== تسجيل دخول الهاتف: يربط التوكن بمستخدم حقيقي من مستخدمي الوكالة =====
    // الكتابة من الموبايل مقفولة افتراضياً (قرار صاحب العمل). الاختبارات الداخلية للـrelay بتفتحها
    // بـ MOBILE_WRITES_ENABLED=1، والإنتاج بيسيبها مقفولة.
    const MOBILE_WRITES_ENABLED = String(process.env.MOBILE_WRITES_ENABLED || '') === '1';
    const zeroInvoice = require('./zero-invoice');

    // بوابة «الفواتير الصفرية بس»: بتراجع كل أمر في الدفعة. أي أمر مش فاتورة، أو فاتورة فيها رقم،
    // بيرجع مرفوض برسالته. الفحص على السيرفر، مش على الواجهة.
    async function zeroInvoiceGate(key, body) {
        const list = Array.isArray(body && body.ops) ? body.ops : [];
        if (!list.length) return { allow: false, code: 'mobile_read_only', message: zeroInvoice.BLOCKED_MESSAGE };
        let agency = null;
        try { agency = (await redis.get(`agency:${key}`)) || null; } catch { agency = null; }
        for (const op of list) {
            const action = String((op && (op.opType || op.action)) || '').trim();
            const payload = (op && (op.payload || op.data)) || {};
            const d = zeroInvoice.decide({ action, payload }, agency);
            if (!d.allow) return d;
        }
        return { allow: true, code: 'zero_invoice_ok', message: '' };
    }

    async function handleLogin(req, res, query) {
        const body = await readJson(req);
        const key = keyFrom(req, query, body);
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف.' });

        const agency = (await redis.get(`agency:${key}`)) || {};
        const user = findUser(agency, body.username);
        const password = String(body.password || '');
        if (!user || !isActive(user)) return sendJson(res, 401, { success: false, message: 'بيانات الدخول غير صحيحة.' });

        const stored = String(user.PasswordHash || user.password_hash || '');
        if (!verifyPassword || !verifyPassword(password, stored)) {
            return sendJson(res, 401, { success: false, message: 'بيانات الدخول غير صحيحة.' });
        }

        const id = userIdOf(user);
        if (!id) return sendJson(res, 409, { success: false, message: 'مستخدم الوكالة غير مُزامَن بعد. اعمل مزامنة من الكمبيوتر أولاً.' });

        const exp = Date.now() + TOKEN_TTL_MS;
        return sendJson(res, 200, {
            success: true,
            token: signToken({ t: 'ops', k: key, u: id, n: String(user.Username || user.username || ''), exp }),
            expires_at: new Date(exp).toISOString(),
            user: {
                id,
                username: String(user.Username || user.username || ''),
                full_name: String(user.FullName || user.full_name || ''),
                role: String(user.Role || user.role || '')
            }
        });
    }

    // ===== حفظ أوامر في الطابور =====
    // المسار الوحيد اللي بيكتب أمر جديد، سواء جه من الهاتف أو من بوابة الويب.
    // منع التكرار هنا (hsetnx على OpId) وفي الكمبيوتر (جدول parity3_ops): نفس الأمر مرتين = تنفيذ مرة واحدة.
    async function enqueueOps(key, list, userId) {
        const pending = Number(await redis.llen(K.order(key))) || 0;
        if (pending >= MAX_PENDING) return { overflow: true, accepted: [], duplicates: [], results: [] };

        const accepted = [];
        const duplicates = [];
        const results = [];

        for (const raw of list.slice(0, MAX_OPS_PER_PUSH)) {
            const op = sanitizeOp(raw);
            if (!op) continue;
            op.userId = Number(userId) || 0;

            const existing = await redis.hget(K.res(key), op.opId);
            if (existing) {
                // الأمر اتنفّذ قبل كده والنتيجة محفوظة: اللي ما شافش الرد بياخدها الآن بلا تنفيذ تاني.
                try { results.push(JSON.parse(existing)); } catch { /* تجاهل */ }
                continue;
            }

            // الأمر بينفّذه جهاز دلوقتي: نرجّع «قيد التنفيذ» بدل ما نسيبه يبعت نسخة تانية بلا داعي.
            const pendingMark = await redis.hget(K.pending(key), op.opId);
            if (pendingMark) {
                try { results.push(JSON.parse(pendingMark)); } catch { /* تجاهل */ }
                continue;
            }

            const isNew = await redis.hsetnx(K.ops(key), op.opId, JSON.stringify(op));
            if (isNew) {
                await redis.rpush(K.order(key), op.opId);
                accepted.push(op.opId);
            } else {
                duplicates.push(op.opId);
            }
        }

        await redis.expire(K.ops(key), OPS_TTL);
        await redis.expire(K.order(key), OPS_TTL);
        return { accepted, duplicates, results };
    }

    // ===== تسجيل جهاز الكمبيوتر: يبدّل كود الوكالة + سر الجهاز بتوكن جهاز =====
    // أول مرة للجهاز بيسجّل نفسه (TOFU) لأن السحابة ما تعرفهوش قبل كده؛ بعدها السر لازم يطابق
    // الهاش المخزَّن. ده ما بيقفلش تسريب الكود لوحده — ده شغل السجل المعتمد للأجهزة (B).
    async function handleDeviceLogin(req, res, query) {
        const body = await readJson(req);
        const key = keyFrom(req, query, body);
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });

        const deviceId = String(body.device_id || body.deviceId || '').trim();
        const deviceSecret = String(body.device_secret || body.deviceSecret || '');
        if (!deviceId || deviceId.length > 64) return sendJson(res, 400, { success: false, message: 'معرّف الجهاز مطلوب.' });
        if (deviceSecret.length < MIN_DEVICE_SECRET || deviceSecret.length > 200) {
            return sendJson(res, 400, { success: false, message: 'سر الجهاز مطلوب.' });
        }

        const agency = (await redis.get(`agency:${key}`)) || {};
        const devices = Array.isArray(agency.devices) ? agency.devices.slice() : [];
        const hash = deviceHash(deviceId, deviceSecret);
        const found = devices.find(d => d && String(d.id) === deviceId);
        const seen = new Date().toISOString();
        if (found) {
            if (String(found.hash || '') !== hash) {
                return sendJson(res, 401, { success: false, message: 'سر الجهاز غير صحيح.' });
            }
            found.last_seen = seen;
        } else {
            devices.push({ id: deviceId, hash, created: seen, last_seen: seen });
        }
        agency.devices = devices;
        await redis.set(`agency:${key}`, agency);

        const exp = Date.now() + DEVICE_TOKEN_TTL_MS;
        return sendJson(res, 200, {
            success: true,
            // السر ما بيرجعش أبداً، ولا بيتحط في التوكن: التوكن فيه معرّف الجهاز بس.
            device_token: signToken({ t: 'dev', k: key, d: deviceId, exp }),
            expires_at: new Date(exp).toISOString()
        });
    }

    // ===== دفع أوامر من الهاتف =====
    async function handlePush(req, res, query, preBody) {
        const body = preBody || await readJson(req);
        const key = keyFrom(req, query, body);
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });

        const token = verifyToken(req.headers['x-ops-token'], key);
        if (!token) {
            return sendJson(res, 401, {
                success: false,
                code: 'ops_token_required',
                message: 'جلسة الأوامر غير صالحة أو منتهية. سجّل الدخول من جديد لتنفيذ عمليات من خارج المحل.'
            });
        }

        // حالة الجهاز من سجل الأجهزة المقترنة على السحابة: المفصول مرفوض صريحاً، والمزامنة المعطّلة
        // مرفوضة لحد ما صاحب الوكالة يشغّلها تاني. جهاز بلا معرّف (APK قديم) يعدّي زي الأول.
        const pushDeviceId = String(req.headers['x-device-id'] || '').trim().slice(0, 64);
        if (pushDeviceId && typeof deviceState === 'function') {
            const state = await deviceState(key, pushDeviceId);
            if (state === 'revoked') {
                return sendJson(res, 403, {
                    success: false,
                    code: 'device_revoked',
                    message: 'الجهاز ده اتفصل من الكمبيوتر، مش هيبعت عمليات للوكالة لحد ما يُعاد اقترانه.'
                });
            }

            if (state === 'disabled') {
                return sendJson(res, 403, {
                    success: false,
                    code: 'device_sync_disabled',
                    message: 'المزامنة مع الجهاز ده معطّلة من الكمبيوتر. شغّلها من شاشة «الأجهزة المقترنة» الأول.'
                });
            }
        }

        const list = Array.isArray(body.ops) ? body.ops : [];
        if (!list.length) return sendJson(res, 400, { success: false, message: 'ops مطلوبة.' });
        if (list.length > MAX_BODY_OPS) return sendJson(res, 413, { success: false, message: 'عدد الأوامر كبير.' });

        // المستخدم صاحب الأمر من التوكن نفسه، مش من جسم الطلب: هاتف ما يقدرش يبعت باسم مستخدم تاني.
        const queued = await enqueueOps(key, list, Number(token.u) || 0);
        if (queued.overflow) return sendJson(res, 429, { success: false, message: 'طابور الأوامر ممتلئ، حاول بعد قليل.' });

        const { accepted, duplicates, results } = queued;
        const lastPull = Number(await redis.get(K.lastPull(key))) || 0;
        return sendJson(res, 200, {
            success: true,
            accepted,
            duplicates,
            results,
            // الهاتف بيقول للمستخدم الحقيقة: الكمبيوتر متابع دلوقتي، ولا الأمر مستني ما يفتح.
            desktop_online: lastPull > 0 && Date.now() - lastPull < 3 * 60 * 1000,
            last_pull_at: lastPull ? new Date(lastPull).toISOString() : '',
            message: accepted.length ? 'الأمر محفوظ في السحابة، هيتنفّذ على الكمبيوتر.' : 'الأمر موجود بالفعل.'
        });
    }

    // ===== سحب الكمبيوتر =====
    async function handlePull(req, res, query) {
        const key = keyFrom(req, query, {});
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });


        // السحب كان بكود الوكالة وحده: أي حد معاه الكود كان يقدر يسحب أوامر الكمبيوتر.
        req.__opsKey = key;
        const denied = deviceGuard(req);
        if (denied) return sendJson(res, 401, denied);

        const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 50);
        const scan = Math.min(limit * 4, 200);
        const ids = (await redis.lrange(K.order(key), 0, scan - 1)) || [];
        const now = Date.now();
        let inflight = {};
        try { inflight = (await redis.hgetall(K.inflight(key))) || {}; } catch { inflight = {}; }

        const out = [];
        const stale = [];
        for (const id of ids) {
            const at = Number(inflight[id] || 0);
            if (at && now - at < INFLIGHT_MS) continue; // مسلّم ولسه في مهلة التأكيد
            if (at) stale.push(id);
        }

        // الأوامر اللي عدّت المهلة من غير تأكيد ترجع للطابور (تُعاد تسليمها) — بلا حذف.
        for (const id of stale) await redis.hdel(K.inflight(key), id);

        const candidates = ids.filter(id => {
            const at = Number(inflight[id] || 0);
            return !at || now - at >= INFLIGHT_MS;
        }).slice(0, limit);

        const raws = await Promise.all(candidates.map(id => redis.hget(K.ops(key), id)));
        for (let i = 0; i < candidates.length; i++) {
            const id = candidates[i];
            const raw = raws[i];
            if (!raw) { await redis.lrem(K.order(key), 1, id); continue; }
            const already = await redis.hget(K.res(key), id);
            if (already) { await redis.lrem(K.order(key), 1, id); continue; }
            let op;
            try { op = JSON.parse(raw); } catch { await redis.lrem(K.order(key), 1, id); continue; }
            await redis.hset(K.inflight(key), { [id]: now });
            const attempts = Number(await redis.hget(K.attempts(key), id)) || 0;
            await redis.hset(K.attempts(key), { [id]: attempts + 1 });
            out.push(op);
        }

        await redis.set(K.lastPull(key), String(now), { ex: 60 * 60 * 24 * 7 });
        return sendJson(res, 200, { success: true, ops: out, now });
    }

    // ===== تأكيد الكمبيوتر =====
    async function handleAck(req, res, query) {
        const body = await readJson(req);
        const key = keyFrom(req, query, body);
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });

        // التأكيد كان بكود الوكالة وحده: أي حد معاه الكود كان يقدر يأكّد «تم» على أمر ما اتنفّذش.
        req.__opsKey = key;
        const denied = deviceGuard(req);
        if (denied) return sendJson(res, 401, denied);

        const list = Array.isArray(body.results) ? body.results : [];
        let stored = 0;
        let unknown = 0;
        let pendingMarked = 0;

        for (const raw of list) {
            const opId = String((raw && raw.opId) || '').trim();
            if (!opId) continue;
            const status = String(raw.status || '').trim().toLowerCase();
            if (status !== 'done' && status !== 'rejected' && status !== 'pending') continue;

            const known = await redis.hget(K.ops(key), opId);
            if (!known) { unknown++; continue; }

            // «قيد التنفيذ على جهاز آخر»: الأمر بينفّذه جهاز تاني دلوقتي. ما يتنفّذش هنا،
            // وما يتشالش من الطابور، وما بيتسجلش كأنه انتهى — بس الهاتف يعرف الحقيقة بدل ما يفضل مستني بصمت.
            if (status === 'pending') {
                await redis.hset(K.pending(key), { [opId]: pendingJson({ opId, message: raw.message, at: new Date().toISOString() }) });
                await redis.expire(K.pending(key), RESULT_TTL);
                pendingMarked++;
                continue;
            }

            // أول نتيجة هي اللي تثبت: إعادة إرسال نفس النتيجة ما بتغيّرش حاجة.
            const isNew = await redis.hsetnx(K.res(key), opId, resultJson({
                opId, status, message: raw.message, data: raw.data, at: new Date().toISOString()
            }));
            if (isNew) stored++;

            await redis.lrem(K.order(key), 1, opId);
            await redis.hdel(K.ops(key), opId);
            await redis.hdel(K.inflight(key), opId);
            await redis.hdel(K.attempts(key), opId);
            await redis.hdel(K.pending(key), opId);
        }

        await redis.expire(K.res(key), RESULT_TTL);
        return sendJson(res, 200, { success: true, stored, unknown, pending: pendingMarked });
    }

    // ===== قراءة النتائج وحالة الكمبيوتر =====
    // مشتركة بين الهاتف وبوابة الويب: نفس المصدر ونفس شكل الرد.
    async function readResults(key, ids) {
        const results = [];
        for (const id of ids) {
            const raw = await redis.hget(K.res(key), id);
            if (raw) {
                try { results.push(JSON.parse(raw)); } catch { /* تجاهل */ }
                continue;
            }

            // مفيش نتيجة نهائية: لو جهاز قال إنه بينفّذه، يرجع «قيد التنفيذ» بدل ما يفضل مستني بصمت.
            const pendingRaw = await redis.hget(K.pending(key), id);
            if (pendingRaw) {
                try { results.push(JSON.parse(pendingRaw)); } catch { /* تجاهل */ }
            }
        }
        return results;
    }

    async function statusOf(key) {
        const lastPull = Number(await redis.get(K.lastPull(key))) || 0;
        return {
            last_pull_at: lastPull ? new Date(lastPull).toISOString() : '',
            // الكمبيوتر متابع دلوقتي؟ (آخر سحب خلال 3 دقايق)
            desktop_online: lastPull > 0 && Date.now() - lastPull < 3 * 60 * 1000
        };
    }

    // ===== نتائج الهاتف =====
    async function handleResults(req, res, query) {
        const key = keyFrom(req, query, {});
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });

        const ids = String(query.ids || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 50);
        const results = ids.length ? await readResults(key, ids) : [];

        const lastPull = Number(await redis.get(K.lastPull(key))) || 0;
        return sendJson(res, 200, {
            success: true,
            results,
            desktop_online: lastPull > 0 && Date.now() - lastPull < 3 * 60 * 1000,
            last_pull_at: lastPull ? new Date(lastPull).toISOString() : ''
        });
    }

    async function handleStatus(req, res, query) {
        const key = keyFrom(req, query, {});
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف أو غير مصرح.' });

        const lastPull = Number(await redis.get(K.lastPull(key))) || 0;
        const queued = Number(await redis.llen(K.order(key))) || 0;
        // «قيد التنفيذ» = أمر مسلّم لجهاز داخل مهلة التسليم، أو علامة pending من جهاز بينفّذه.
        // الاتنين مش نتيجة نهائية، والهاتف لازم يشوفهم كحالة شغل جارية لا كفشل.
        let inFlight = 0;
        try {
            const marks = (await redis.hgetall(K.pending(key))) || {};
            const leases = (await redis.hgetall(K.inflight(key))) || {};
            inFlight = new Set([...Object.keys(marks), ...Object.keys(leases)]).size;
        } catch { inFlight = 0; }
        return sendJson(res, 200, {
            success: true,
            desktop_online: lastPull > 0 && Date.now() - lastPull < 3 * 60 * 1000,
            last_pull_at: lastPull ? new Date(lastPull).toISOString() : '',
            pending: queued,
            in_progress: inFlight
        });
    }

    async function handle(req, res, pathname, query) {
        try {
            if (pathname === '/api/mobile/ops/login' && req.method === 'POST') { await handleLogin(req, res, query); return true; }
            if (pathname === '/api/mobile/ops/device-login' && req.method === 'POST') { await handleDeviceLogin(req, res, query); return true; }
            if (pathname === '/api/mobile/ops' && req.method === 'POST') {
                // بند الترخيص أول حاجة: البند المقفول يترفض برسالة الترقية، مش برسالة
                // «هتبقى متاحة في التحديثات القادمة» (نفس ترتيب بوابة الويب).
                const key = keyFrom(req, query, {});
                let body = {};
                try { body = await readJson(req); } catch (e) { body = {}; }
                if (licenceGuard) {
                    const blocked = await licenceGuard(key, body && body.ops);
                    if (blocked) return sendJson(res, blocked.status || 403, blocked.body);
                }

                // قرار صاحب العمل: الموبايل عرض فقط. أي أمر كتابة جاي من الهاتف يترفض هنا في السيرفر،
                // فحتى APK معدّل ما يقدرش يكتب. القراءة (pull/results/status) بتفضل شغالة.
                if (!MOBILE_WRITES_ENABLED) {
                    // قرار صاحب العمل (ديسمبر 2026): الكتابة تتقبل في الفواتير الصفرية بس.
                    // أي أمر تاني، أو فاتورة فيها أرقام، بيترفض هنا في السيرفر قبل ما يتطابور.
                    const gate = await zeroInvoiceGate(key, body);
                    if (!gate.allow) {
                        console.warn('[mobile-zero-only] rejected write op', { key: key ? key.slice(0, 8) + '…' : '', code: gate.code, at: new Date().toISOString() });
                        return sendJson(res, 403, { success: false, code: gate.code, message: gate.message });
                    }
                }
                await handlePush(req, res, query, body);
                return true;
            }
            if (pathname === '/api/mobile/ops/pull' && req.method === 'GET') { await handlePull(req, res, query); return true; }
            if (pathname === '/api/mobile/ops/ack' && req.method === 'POST') { await handleAck(req, res, query); return true; }
            if (pathname === '/api/mobile/ops/results' && req.method === 'GET') { await handleResults(req, res, query); return true; }
            if (pathname === '/api/mobile/ops/status' && req.method === 'GET') { await handleStatus(req, res, query); return true; }
            return false;
        } catch (e) {
            if (log) log(e);
            sendJson(res, 500, { success: false, message: 'تعذر تنفيذ طلب الأوامر.' });
            return true;
        }
    }

    return { handle, signToken, verifyToken, verifyDeviceToken, enqueueOps, readResults, statusOf };
}

module.exports = { create };
