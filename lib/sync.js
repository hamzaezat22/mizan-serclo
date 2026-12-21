'use strict';
/*
 * المزامنة اللحظية: سجل أحداث لكل وكالة (Redis sorted set) + تعديل لقطة الوكالة في نفس اللحظة.
 *  POST /api/sync/events        الكمبيوتر يرفع أحداثه (مكرَّرة الأمان بمعرّف الحدث)
 *  GET  /api/sync/events        الهاتف يقرأ بعد مؤشر (since) بلا حذف
 *  GET  /api/sync/head          آخر مؤشر + معرّف الجيل (للهاتف ولصفحة السيرفر)
 *                               ?wait=1&since=N&epoch=E : استطلاع طويل، يرد عند التغيّر أو بعد 20 ثانية بـ changed
 *  POST /api/sync/reference     الكمبيوتر يرفع المرجعيات (أستاذ/مستخدمون/دفاتر/موازين/إعدادات) قسماً قسماً
 *  GET  /api/sync/reference     الهاتف يقرأ المرجعيات من السحابة لما يكون بعيد عن شبكة المحل
 *                               بلا section: قائمة الأقسام وعدد أجزاء كل قسم؛ ?section=X&part=N: جزء نصي خام
 *  GET  /api/sync/snapshot      لقطة بداية للهاتف خارج الشبكة المحلية (بدون المستخدمين)
 * (صندوق الطلبات /api/mobile/orders و /ack موجود أصلاً في index.js بتسليم/تأكيد، ولم يُلمس.)
 * بيتربط بـ api/index.js عن طريق create({...}).
 */
const crypto = require('crypto');

const LOG_TTL = 60 * 60 * 24 * 30;
const DEDUPE_TTL = 60 * 60 * 24 * 14;
// علامة "قيد الحفظ" (MZ-067): دقيقة واحدة كفاية، ولو الحفظ فشل أو العملية ماتت قبل ما الحدث يدخل
// السجل، العلامة بتختفي وحدها وإعادة المحاولة من الديسكتوب بتتقبل بدل ما الحدث يضيع 14 يوم.
const LOG_MAX = 5000;
const OVERLAP = 25;
// المرجعيات: تُخزَّن قسماً قسماً، والقسم الكبير يُقسَّم أجزاءً لأن قيمة Redis الواحدة محدودة الحجم.
// بلا مدة صلاحية عمداً: المرجعيات واللقطة مش بتخلص. لما كانت بتخلص بعد 30 يوم، محل قفل شهر كان
// الهاتف ياخد لقطة ومرجعيات فاضية ويوري محل من غير عملاء ولا فواتير، و«فاضي» رد سليم فمفيش أي رسالة (MZ-011).
const REF_PART = 600000;
// أسماء الأقسام كما يرسلها الكمبيوتر بالحرف (نفس مفاتيح /api/sync/reference على الشبكة المحلية)
const REF_SECTIONS = [
    'Users', 'ChartOfAccounts', 'JournalEntries', 'JournalEntryLines', 'ClosedFiscalYears',
    'CustomScreens', 'CustomScreenRecords', 'ScaleDevices', 'OpenShifts', 'Settings',
    'BankAccounts', 'Checks', 'CostCenters'
];

// أقسام تُقبل من الكمبيوتر ولا تُخدَم لأي عميل: بصمات مفاتيح الأجهزة. التحقق منها داخلي فقط،
// ولو دخلت REF_SECTIONS كانت ظهرت في قائمة الأقسام وصار أي حامل لكود الوكالة يقدر ينزّلها.
const REF_UPLOAD_ONLY = ['DeviceKeys'];

// الاستطلاع الطويل: أقصى انتظار 20 ثانية (maxDuration في vercel.json = 30) وفحص العداد كل 600ms
const LONGPOLL_MAX_MS = 20000;
const LONGPOLL_TICK_MS = 600;

// كيان الأحداث -> مصفوفة لقطة الوكالة (null = ليس في اللقطة، يبقى في السجل فقط)
const SNAPSHOT_ARRAY = {
    transactions: { name: 'recent_sales', recent: true },
    collections: { name: 'collections', recent: true },
    expenses: { name: 'expenses', recent: true },
    purchases: { name: 'purchases', recent: true },
    crates: { name: 'crates', recent: true },
    weighbridge_tickets: { name: 'weighbridge_tickets', recent: true },
    customers: { name: 'customers', recent: false },
    suppliers: { name: 'suppliers', recent: false },
    items: { name: 'items', recent: false },
    loads: { name: 'loads', recent: false },
    crate_types: { name: 'crate_types', recent: false }
};

const idOf = x => {
    const v = x && (x.Id !== undefined ? x.Id : x.id);
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
};
const asObj = m => (typeof m === 'string' ? JSON.parse(m) : m);
const keyFrom = (req, query, body) => String(
    (body && (body.agency_key || body.key)) || req.headers['x-api-key'] || req.headers['x-agency-key'] || (query && query.key) || ''
).trim();

// دمج مصفوفة لقطة جزئية في المصفوفة الموجودة: الصف بنفس المعرّف يُستبدل، والجديد يُضاف، وما فيش صف قديم بيتشال.
// السبب: الكمبيوتر بيرفع الجداول الكبيرة بمؤشر Id (اللي معرّفه أكبر من آخر معرّف وصل السيرفر). لو السيرفر
// استبدل المصفوفة بالجزء الجديد، كل الفواتير القديمة تختفي من السحابة والهاتف البعيد ياخد لقطة ناقصة.
// الحذف مش شغل الدالة دي: الحذف بيوصل كأحداث مزامنة (patchSnapshot) وبيشيل الصف بمعرّفه.
function mergeSnapshotArrays(previous, incoming, recent) {
    const prev = Array.isArray(previous) ? previous : [];
    const next = Array.isArray(incoming) ? incoming : [];
    const byId = new Map();
    const withoutId = [];
    for (const row of prev) {
        const id = idOf(row);
        if (Number.isFinite(id)) byId.set(id, row); else withoutId.push(row);
    }
    for (const row of next) {
        const id = idOf(row);
        if (Number.isFinite(id)) byId.set(id, row); else withoutId.push(row);
    }
    const merged = [...byId.values(), ...withoutId];
    if (recent && merged.length > 1) merged.sort((a, b) => idOf(b) - idOf(a));
    return merged;
}

function create(deps) {
    const { redis, sendJson, readJson, requireKnownAgencyKey } = deps;
    const K = {
        log: k => `sync:log:${k}`,
        seq: k => `sync:seq:${k}`,
        epoch: k => `sync:epoch:${k}`,
        refPart: (k, sec, i) => `ref:${k}:${sec}:${i}`,
        refSec: (k, sec) => `ref:${k}:sec:${sec}`,
        refMeta: k => `ref:${k}:meta`,
        // مفتاح حالة واحد صغير: "<seq>|<epoch>|<فيه لقطة 1/0>". ده كل اللي استطلاع الهاتف بيقراه،
        // فسعر الاستطلاع أمر Redis واحد بدل 41.
        state: k => `sync:state:${k}`,
        // مجموعة معرّفات الأحداث اللي اتقبلت: منع تكرار بأمر واحد للدفعة كلها بدل أمر لكل حدث.
        ids: k => `sync:ids:${k}`
    };

    // تنسيق وقراءة مفتاح الحالة. أي تغيّر في العدد أو الجيل معناه "فيه جديد، تعالى اقرأ".
    const fmtState = (seq, epoch, snap) => `${Number(seq) || 0}|${epoch || ''}|${snap ? '1' : '0'}`;
    function parseState(raw) {
        const parts = String(raw || '').split('|');
        return { seq: Number(parts[0]) || 0, epoch: parts[1] || '', snap: parts[2] === '1' };
    }

    async function head(key) {
        const [seq, epoch, agency] = await Promise.all([
            redis.get(K.seq(key)), redis.get(K.epoch(key)), redis.exists(`agency:${key}`)
        ]);
        // snapshotMissing: مفيش لقطة للوكالة أصلاً. العميل لازم يفرّق بين «مفيش بيانات» و«البيانات اختفت».
        return { head: Number(seq) || 0, epoch: epoch ? String(epoch) : '', snapshotMissing: !agency };
    }

    // مؤشر لصفحة السيرفر: تقارن به لتعرف لو وصل جديد
    async function getCursor(key) {
        return (await head(key)).head;
    }

    // تطبيق الأحداث على لقطة الوكالة: upsert يستبدل الصف بنفس المعرّف، وdelete يشيله.
    //
    // لا يوجد أي قص للمصفوفة هنا. كان فيه سقف 600 صف على المصفوفات «الحديثة»، وكان منطقياً وقت ما
    // اللقطة كانت «اليوم فقط». بعد ما الكمبيوتر بقى يرفع الجدول كله (ReadAllPaged في CloudSyncManager)،
    // أول حدث يجي بعد الرفع كان بيقص recent_sales من آلاف الصفوف لـ600: كل الفواتير الأقدم من آخر 600
    // حركة تختفي من السحابة، والهاتف البعيد ياخد لقطة ناقصة ويوري محل ناقص بلا أي رسالة.
    // السقف مابيمنعش نمواً حقيقياً: الرفع الكامل أصلاً بيكتب نفس المصفوفة كاملة.
    // الترتيب (الأحدث أولاً) بيتعمل مرة واحدة لكل مصفوفة بعد كل الأحداث بدل مرة لكل حدث.
    function patchSnapshot(agency, events) {
        let changed = false;
        const touchedRecent = new Set();
        for (const e of events) {
            const map = SNAPSHOT_ARRAY[e.entity];
            if (!map) continue;
            if (!Array.isArray(agency[map.name])) agency[map.name] = [];
            const arr = agency[map.name];
            const rid = Number(e.rowId);
            const at = arr.findIndex(x => idOf(x) === rid);
            if (e.op === 'delete') {
                if (at >= 0) { arr.splice(at, 1); changed = true; }
            } else if (e.data) {
                if (at >= 0) arr[at] = e.data; else arr.push(e.data);
                changed = true;
            }
            if (map.recent) touchedRecent.add(map.name);
        }
        for (const name of touchedRecent) {
            const arr = agency[name];
            if (Array.isArray(arr) && arr.length > 1) arr.sort((a, b) => idOf(b) - idOf(a));
        }
        return changed;
    }

    async function postEvents(req, res, query) {
        const body = await readJson(req);
        const key = keyFrom(req, query, body);
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف.' });

        const epoch = String(body.epoch || '').slice(0, 64);
        const incoming = Array.isArray(body.events) ? body.events : [];
        if (!epoch) return sendJson(res, 400, { success: false, message: 'معرّف الجيل (epoch) مطلوب.' });

        // قاعدة جديدة أو استرجاع نسخة احتياطية: سجل الجيل القديم لا يصلح لأي جهاز
        const cur = await redis.get(K.epoch(key));
        if (String(cur || '') !== epoch) {
            await Promise.all([redis.del(K.log(key)), redis.del(K.seq(key))]);
            // بلا مدة صلاحية: انتهاء الجيل كان بيمسح السجل ويصوّر للهاتف إن مفيش أحداث (MZ-011).
            await redis.set(K.epoch(key), epoch);
            // الجيل الجديد لازم يبان في مفتاح الحالة فوراً، وإلا الاستطلاع الرخيص ما يعرفش إن فيه إعادة تحميل.
            const snapExists = await redis.exists(`agency:${key}`);
            await redis.set(K.state(key), fmtState(0, epoch, Number(snapExists) === 1));
        }

        const valid = incoming.filter(e => e && e.eventId && e.entity && (e.op === 'upsert' || e.op === 'delete'));

        // منع التكرار بأمرين للدفعة كلها بدل أمرين لكل حدث:
        //   SMISMEMBER يقول أي معرّفات اتشافت قبل كده، و SADD يسجّل الجديدة.
        // المجموعة بتاخد عمر كامل عند التسجيل، ولو الكتابة فشلت بنشيل الجديدة بـSREM فإعادة المحاولة
        // ما تترفضش كتكرار (نفس ضمان MZ-067 اللي كان بيتحقق بالعلامة القصيرة + التثبيت).
        const ids = valid.map(e => String(e.eventId).slice(0, 64));
        let fresh = valid;
        if (ids.length) {
            const seen = await redis.smismember(K.ids(key), ids);
            fresh = valid.filter((e, i) => !(Array.isArray(seen) ? seen[i] : 0));
            if (fresh.length) {
                await redis.sadd(K.ids(key), fresh.map(e => String(e.eventId).slice(0, 64)));
                await redis.expire(K.ids(key), DEDUPE_TTL);
            }
        }

        let cursor = (await head(key)).head;
        if (fresh.length) {
            // فشل نص الحفظ بعد ما العلامة اتكتبت كان بيحبس الحدث: العلامة القصيرة (دقيقة) تفضل قايمة
            // فإعادة المحاولة من الديسكتوب تترفض كتكرار والحدث يضيع. الفشل يشيل العلامات ويرمي الخطأ (MZ-067).
            try {
                const top = Number(await redis.incrby(K.seq(key), fresh.length));
                const base = top - fresh.length;
                const stamped = fresh.map((e, i) => ({
                    seq: base + i + 1,
                    eventId: String(e.eventId),
                    entity: String(e.entity),
                    op: e.op,
                    rowId: Number(e.rowId),
                    at: e.at || new Date().toISOString(),
                    data: e.op === 'delete' ? null : (e.data || null)
                }));
                const [first, ...rest] = stamped.map(s => ({ score: s.seq, member: JSON.stringify(s) }));
                await redis.zadd(K.log(key), first, ...rest);
                await redis.zremrangebyrank(K.log(key), 0, -(LOG_MAX + 1));
                await redis.expire(K.log(key), LOG_TTL);
                await redis.expire(K.seq(key), LOG_TTL);
                cursor = top;
                // أمر واحد إضافي على مسار الكتابة (مش على مسار الاستطلاع): مفتاح الحالة يتحدّث مع كل دفعة،
                // فالهاتف يعرف إن فيه جديد بأمر واحد.
                await redis.set(K.state(key), fmtState(top, epoch, true));

                // لقطة الوكالة تتحدث في نفس اللحظة (صفحة السيرفر تقرأ منها)
                const agency = await redis.get(`agency:${key}`);
                if (agency && typeof agency === 'object' && patchSnapshot(agency, stamped)) {
                    agency.last_sync = new Date().toISOString();
                    // بلا مدة صلاحية: اللقطة هي نسخة السحابة الوحيدة للهاتف البعيد (MZ-011).
                    await redis.set(`agency:${key}`, agency);
                }
            } catch (err) {
                // الكتابة فشلت: نشيل المعرّفات الجديدة من المجموعة حتى تقدر إعادة المحاولة تدخل
                // (لو الإزالة نفسها فشلت، الخطأ الأصلي هو اللي يطلع زي الأول).
                try { if (fresh.length) await redis.srem(K.ids(key), fresh.map(e => String(e.eventId).slice(0, 64))); } catch (undoErr) { /* المخزن واقع */ }
                throw err;
            }
        }
        return sendJson(res, 200, { success: true, cursor, accepted: fresh.length, duplicates: valid.length - fresh.length });
    }

    async function getEvents(req, res, query) {
        const key = keyFrom(req, query);
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف.' });

        const { head: h, epoch } = await head(key);
        const clientEpoch = String(query.epoch || '');
        const since = Math.max(0, Number(query.since) || 0);
        const limit = Math.max(1, Math.min(Number(query.limit) || 200, 500));
        if ((clientEpoch && epoch && clientEpoch !== epoch) || since > h) {
            return sendJson(res, 200, { epoch, head: h, reset: true, events: [], lastSeq: 0, more: false });
        }
        // أقدم حدث لسه في السجل: لو المؤشر قبله يبقى فيه أحداث اتقصّت من غير ما الجهاز يشوفها،
        // فلازم تحميل جديد كامل بدل ما يكمّل ناقص للأبد (MZ-024). الأحداث مرقّمة بلا فراغ، فاللي
        // معاه لحد oldestSeq-1 معاه كل اللي اتقصّ فعلاً؛ ولو السجل فاضي والعداد مش صفر يبقى اتقصّ كله.
        const oldest = await redis.zrange(K.log(key), 0, 0);
        const oldestSeq = oldest.length ? Number(asObj(oldest[0]).seq) || 0 : 0;
        const trimmed = oldestSeq > 1 ? since < oldestSeq - 1 : (since > 0 && since < h);
        if (trimmed) {
            return sendJson(res, 200, { epoch, head: h, reset: true, events: [], lastSeq: 0, more: false });
        }
        const members = await redis.zrange(K.log(key), `(${Math.max(0, since - OVERLAP)}`, '+inf', { byScore: true, offset: 0, count: limit });
        const events = (members || []).map(asObj);
        const lastSeq = events.length ? events[events.length - 1].seq : since;
        return sendJson(res, 200, { epoch, head: h, reset: false, events, lastSeq, more: events.length >= limit });
    }

    /// استطلاع رخيص: أمر Redis واحد في الحالة العادية.
    /// يقرأ مفتاح الحالة فقط ويقارنه بمؤشر العميل. changed=true معناها "فيه جديد أو الجيل اتغيّر".
    /// الأمان: مفتاح الحالة مالوش أي بيانات، وغيابه معناه وكالة غير معروفة أو وكالة قديمة قبل هذا المفتاح؛
    /// في الحالتين بنرجع للمسار الم authenticated (requireKnownAgencyKey + head) مرة واحدة ونكتب المفتاح،
    /// وبعدها الاستطلاع أمر واحد. مفيش حدث ممكن يضيع: العدد بيزيد مع كل دفعة، فأي زيادة بتظهر كـ changed.
    async function getCheapHead(req, res, query) {
        const key = keyFrom(req, query);
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        const since = Math.max(0, Number(query.since) || 0);
        const clientEpoch = String(query.epoch || '');

        const raw = await redis.get(K.state(key));
        if (raw === null || raw === undefined) {
            if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف.' });
            const h = await head(key);
            await redis.set(K.state(key), fmtState(h.head, h.epoch, !h.snapshotMissing));
            const changed = h.head !== since || (clientEpoch !== '' && h.epoch !== '' && clientEpoch !== h.epoch);
            return sendJson(res, 200, { changed, head: h.head, epoch: h.epoch, snapshotMissing: h.snapshotMissing, bootstrapped: true });
        }

        const st = parseState(raw);
        const changed = st.seq !== since || (clientEpoch !== '' && st.epoch !== '' && clientEpoch !== st.epoch);
        return sendJson(res, 200, { changed, head: st.seq, epoch: st.epoch, snapshotMissing: !st.snap, cheap: true });
    }

    // wait=1 يحوّله لاستطلاع طويل: يمسك الطلب حتى يتغيّر المؤشر عن since أو تنتهي المهلة (LONGPOLL_MAX_MS).
    // بدون wait يرد فوراً كما كان (الصفحة والإصدارات القديمة من الهاتف).
    async function getHead(req, res, query) {
        const key = keyFrom(req, query);
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف.' });
        let h = await head(key);
        if (String(query.wait || '') !== '1' || query.since === undefined || query.since === '') {
            // snapshotMerge: السيرفر ده بيفهم الرفع التفاضلي (body.partial). الكمبيوتر ما يبعتش رفع جزئي
            // إلا بعد ما يتأكد من العلامة دي، عشان نسخة سحابة أقدم ما تستبدلش اللقطة بجزء ناقص.
            return sendJson(res, 200, { epoch: h.epoch, head: h.head, cursor: h.head, snapshotMissing: h.snapshotMissing, snapshotMerge: true });
        }
        const since = Math.max(0, Number(query.since) || 0);
        const clientEpoch = String(query.epoch || '');
        const waitMs = Math.max(1000, Math.min(Number(query.timeout) || LONGPOLL_MAX_MS, LONGPOLL_MAX_MS));
        let closed = false;
        req.on('close', () => { closed = true; });
        const changedNow = () => h.head !== since || (clientEpoch !== '' && h.epoch !== '' && clientEpoch !== h.epoch);
        const deadline = Date.now() + waitMs;
        let changed = changedNow();
        while (!changed && !closed && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, LONGPOLL_TICK_MS));
            // قراءة واحدة رخيصة للعداد فقط؛ حذف السجل (جيل جديد) يصفّر العداد فيظهر كتغيّر
            const seq = Number(await redis.get(K.seq(key))) || 0;
            if (seq !== h.head) {
                h = await head(key);
                changed = changedNow() || h.head !== since;
            }
        }
        if (closed) return;
        h = await head(key);
        changed = changedNow();
        return sendJson(res, 200, { epoch: h.epoch, head: h.head, cursor: h.head, changed, snapshotMissing: h.snapshotMissing, snapshotMerge: true });
    }

    async function getSnapshot(req, res, query) {
        const key = keyFrom(req, query);
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف.' });
        const [agency, h] = await Promise.all([redis.get(`agency:${key}`), head(key)]);
        if (!agency) return sendJson(res, 404, { success: false, snapshotMissing: true, message: 'لا توجد لقطة بعد.' });
        const a = (n) => (Array.isArray(agency[n]) ? agency[n] : []);
        // بدون المستخدمين عمداً: لا يخرج هاش كلمات المرور لهذا المسار
        return sendJson(res, 200, {
            epoch: h.epoch, head: h.head, LogicalDate: agency.logical_date || '', AgencyName: agency.agency_name || '',
            Customers: a('customers'), Suppliers: a('suppliers'), Items: a('items'), Loads: a('loads'),
            CrateTypes: a('crate_types'), FloorStock: a('floor_stock'),
            Transactions: a('recent_sales'), Collections: a('collections'), Expenses: a('expenses'),
            Purchases: a('purchases'), Crates: a('crates'), WeighbridgeTickets: a('weighbridge_tickets'),
            // المصفوفات دي الكمبيوتر بيبعتها من زمان والهاتف مستنيها، وكانت مابتترجّعش في اللقطة
            // فالصفحات تطلع فاضية على طريق السحابة (كانت بتمشي على الـLAN بس).
            CashInjections: a('cash_injections'), SupplierPayments: a('supplier_payments'),
            BankAccounts: a('bank_accounts'), Checks: a('checks'),
            PriceLevels: a('price_levels'), ItemLevelPrices: a('item_level_prices'),
            LastPrices: a('last_prices'), Grades: a('grades'),
            Settings: agency.settings && typeof agency.settings === 'object' ? agency.settings : {}
        });
    }

    // ---------- المرجعيات: الأستاذ والمستخدمون والدفاتر والموازين ----------

    // الأجزاء تُخزَّن ببادئة 'J' حتى لا يعيد عميل Redis تحليلها كـ JSON: الجزء الأول من مصفوفة ليس JSON صالحاً،
    // ولو كان القسم كله في جزء واحد (JSON صالح) لرجّعه العميل كائناً بدل نص فتفشل إعادة التركيب.
    async function postReference(req, res, query) {
        const body = await readJson(req);
        const key = keyFrom(req, query, body);
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف.' });

        const section = String(body.section || '');
        if (!REF_SECTIONS.includes(section) && !REF_UPLOAD_ONLY.includes(section)) return sendJson(res, 400, { success: false, message: 'قسم مرجعي غير معروف.' });

        // نص القسم: الكمبيوتر يبعته جاهزاً في body.text فتتطابق بصمته عند الهاتف بالحرف،
        // والحمولة القديمة (body.data) ما زالت مقبولة.
        const text = 'J' + (typeof body.text === 'string' ? body.text : JSON.stringify(body.data === undefined ? null : body.data));
        const version = String(body.version || '').slice(0, 32);
        const current = await redis.get(K.refSec(key, section));
        if (version && current && current.version === version) {
            // نفس المحتوى بالضبط: لا إعادة كتابة أجزاء ولا استهلاك تخزين.
            return sendJson(res, 200, { success: true, section, parts: current.parts, unchanged: true });
        }

        const parts = Math.max(1, Math.ceil(text.length / REF_PART));
        const pipe = redis.pipeline();
        for (let i = 0; i < parts; i++) {
            pipe.set(K.refPart(key, section, i), text.slice(i * REF_PART, (i + 1) * REF_PART));
        }
        // أجزاء زائدة من نسخة أطول سابقة تُمسح حتى لا تبقى بيانات قديمة بعد قسم صغر
        if (current && current.parts > parts) {
            for (let i = parts; i < current.parts; i++) pipe.del(K.refPart(key, section, i));
        }
        pipe.set(K.refSec(key, section), { parts, len: text.length, version, at: new Date().toISOString() });
        // بصمات مفاتيح الأجهزة تُنسخ لمفتاح مستقل: قسم Users يُتحقق منه بها قبل التسليم،
        // وما تُعاد أبداً في أي رد (لا قسم ولا لقطة)، فالسحابة تحمل بصمات فقط بلا أسرار.
        if (section === 'DeviceKeys') {
            pipe.set('refdevkeys:' + key, text.slice(1));
        }
        pipe.set(K.refMeta(key), {
            epoch: String(body.epoch || '').slice(0, 64),
            head: Number(body.head) || 0,
            logicalDate: String(body.logicalDate || ''),
            agencyName: String(body.agencyName || ''),
            at: new Date().toISOString()
        });
        await pipe.exec();
        return sendJson(res, 200, { success: true, section, parts });
    }

    // تحقق جهاز معتمد على قسم Users وحده: بصمة SHA-256 للسر المنشور من الكمبيوتر مقابل بصمة ما يبعته الهاتف.
    // مقارنة ثابتة الزمن، وكل أسباب الرفض (ترويسة ناقصة/جهاز غير معروف/جهاز موقوف) رد واحد بنفس الشكل.
    async function isApprovedDevice(req, key) {
        const deviceId = String(req.headers['x-device-id'] || '').trim();
        const deviceSecret = String(req.headers['x-device-secret'] || '').trim();
        if (!deviceId || !deviceSecret) return false;
        let map = null;
        try {
            const raw = await redis.get('refdevkeys:' + key);
            map = raw ? JSON.parse(raw) : null;
        } catch {
            map = null;
        }
        if (!map || typeof map !== 'object' || !Object.prototype.hasOwnProperty.call(map, deviceId)) return false;
        const expected = String(map[deviceId] || '').toLowerCase();
        const given = crypto.createHash('sha256').update(deviceSecret, 'utf8').digest('hex');
        if (!expected || expected.length !== given.length) return false;
        try {
            return crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(given, 'utf8'));
        } catch {
            return false;
        }
    }

    async function getReference(req, res, query) {
        const key = keyFrom(req, query);
        if (!key) return sendJson(res, 400, { success: false, message: 'كود الوكالة مطلوب.' });
        if (!(await requireKnownAgencyKey(key))) return sendJson(res, 401, { success: false, message: 'كود الوكالة غير معروف.' });

        const meta = await redis.get(K.refMeta(key));
        if (!meta) return sendJson(res, 404, { success: false, message: 'لا توجد مرجعيات مرفوعة بعد.' });

        const section = String(query.section || '');
        if (!section) {
            const sections = {};
            for (const name of REF_SECTIONS) {
                const m = await redis.get(K.refSec(key, name));
                if (m) sections[name] = m;
            }
            return sendJson(res, 200, {
                success: true, epoch: meta.epoch, head: meta.head, at: meta.at,
                logicalDate: meta.logicalDate || '', agencyName: meta.agencyName || '', sections
            });
        }

        if (!REF_SECTIONS.includes(section)) return sendJson(res, 400, { success: false, message: 'قسم مرجعي غير معروف.' });

        // قسم المستخدمين فيه هاش كلمات مرور كل الموظفين: بكود الوكالة وحده كان يتسلّم لأي حامله.
        // الآن هاتف معتمد فقط (مفتاح الجهاز المسجّل على الكمبيوتر)، والرد واحد لأي سبب رفض.
        if (section === 'Users' && !(await isApprovedDevice(req, key))) {
            return sendJson(res, 403, { success: false, message: 'قسم المستخدمين متاح لهاتف معتمد فقط. اعتمد الهاتف من شاشة الأجهزة على الكمبيوتر.' });
        }
        const sec = await redis.get(K.refSec(key, section));
        if (!sec) return sendJson(res, 404, { success: false, message: 'القسم غير مرفوع.' });
        const part = Math.max(0, Number(query.part) || 0);
        if (part >= sec.parts) return sendJson(res, 400, { success: false, message: 'جزء غير موجود.' });

        let chunk = await redis.get(K.refPart(key, section, part));
        if (typeof chunk !== 'string') chunk = JSON.stringify(chunk);
        if (chunk.startsWith('J')) chunk = chunk.slice(1);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Ref-Parts', String(sec.parts));
        res.end(chunk);
        return true;
    }

    async function handle(req, res, pathname, query) {
        try {
            if (pathname === '/api/sync/reference' && req.method === 'POST') return (await postReference(req, res, query), true);
            if (pathname === '/api/sync/reference' && req.method === 'GET') return (await getReference(req, res, query), true);
            if (pathname === '/api/sync/events' && req.method === 'POST') return (await postEvents(req, res, query), true);
            if (pathname === '/api/sync/events' && req.method === 'GET') return (await getEvents(req, res, query), true);
            if (pathname === '/api/sync/head/cheap' && req.method === 'GET') return (await getCheapHead(req, res, query), true);
            if (pathname === '/api/sync/head' && req.method === 'GET') return (await getHead(req, res, query), true);
            if (pathname === '/api/sync/snapshot' && req.method === 'GET') return (await getSnapshot(req, res, query), true);
        } catch (e) {
            if (!res.headersSent) sendJson(res, 500, { success: false, message: 'خطأ في المزامنة.' });
            return true;
        }
        return false;
    }

    /* سكربت يوضع في صفحة /app: يفحص المؤشر كل 5 ثوانٍ والصفحة ظاهرة، ويحدّث الصفحة لو وصل جديد
       (أو يعرض شريطاً لو المستخدم يكتب في نموذج مفتوح). */
    function liveScript(key, cursor) {
        return `(function(){var K=${JSON.stringify(key)},C=${Number(cursor) || 0},busy=false;
function typing(){var a=document.activeElement;return a&&(a.tagName==='INPUT'||a.tagName==='TEXTAREA'||a.tagName==='SELECT')&&a.value!=='';}
function bar(){if(document.getElementById('mzLiveBar'))return;var d=document.createElement('div');d.id='mzLiveBar';d.style.cssText='position:fixed;bottom:10px;left:10px;right:10px;background:#5A0817;color:#fff;border:1px solid #D4AF37;border-radius:8px;padding:10px;text-align:center;z-index:99999;cursor:pointer';d.textContent='وصلت بيانات جديدة، اضغط للتحديث';d.onclick=function(){location.reload();};document.body.appendChild(d);}
async function tick(){if(busy||document.hidden)return;busy=true;try{var r=await fetch('/api/sync/head?key='+encodeURIComponent(K),{cache:'no-store'});var j=await r.json();if(j&&typeof j.head==='number'&&j.head!==C){if(typing()||document.querySelector('.modal.show,.overlay.show,[data-open="1"]'))bar();else location.reload();}}catch(e){}busy=false;}
setInterval(tick,5000);document.addEventListener('visibilitychange',tick);})();`;
    }

    return { handle, getCursor, liveScript, patchSnapshot, REF_SECTIONS };
}

module.exports = { create, mergeSnapshotArrays };
