'use strict';
// بديل Redis في الذاكرة لاختبار السيرفر الحقيقي محلياً (لا يُستخدم في الإنتاج).
const store = new Map();
// مدة الصلاحية: العميل الحقيقي بيحترم ex/expire، والـstub لازم يعمل زيه وإلا الاختبار ما يقدرش
// يفرّق بين علامة تكرار بتدوم 14 يوم وعلامة مؤقتة بتختفي لوحدها (MZ-067).
const ttl = new Map();
function alive(k) {
    const at = ttl.get(k);
    if (at !== undefined && at <= Date.now()) { store.delete(k); ttl.delete(k); return false; }
    return store.has(k);
}
const h = () => new Map();
const list = () => [];

function getMap(k) { let v = store.get(k); if (!(v instanceof Map)) { v = h(); store.set(k, v); } return v; }
function getList(k) { let v = store.get(k); if (!Array.isArray(v)) { v = list(); store.set(k, v); } return v; }

class Redis {
    constructor(cfg) { this.cfg = cfg; }
    async get(k) { if (!alive(k)) return null; const v = store.get(k); if (v === undefined) return null; if (v instanceof Map) return null; if (Array.isArray(v)) return null; return v; }
    async set(k, v, opts) {
        const o = opts || {};
        const has = alive(k);
        if (o.nx && has) return null;
        if (o.xx && !has) return null;
        store.set(k, v);
        if (o.ex !== undefined) ttl.set(k, Date.now() + Number(o.ex) * 1000);
        else ttl.delete(k);
        return 'OK';
    }
    async del(k) { ttl.delete(k); return store.delete(k) ? 1 : 0; }
    async exists(k) { return alive(k) ? 1 : 0; }
    async incr(k) { const n = (Number(await this.get(k)) || 0) + 1; store.set(k, String(n)); return n; }
    async incrby(k, n) { const v = (Number(await this.get(k)) || 0) + Number(n); store.set(k, String(v)); return v; }
    async expire(k, s) { if (!alive(k)) return 0; ttl.set(k, Date.now() + Number(s) * 1000); return 1; }
    async keys(pattern) {
        const rx = new RegExp('^' + String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
        return [...store.keys()].filter(k => rx.test(k));
    }
    // مجموعات (Sets): تستخدمها منع التكرار المجمّع في المزامنة.
    async sadd(k, ...members) { const m = getMap(k); let n = 0; for (const x of members.flat()) { if (!m.has(String(x))) { m.set(String(x), 1); n++; } } return n; }
    async srem(k, ...members) { const m = getMap(k); let n = 0; for (const x of members.flat()) { if (m.delete(String(x))) n++; } return n; }
    async smismember(k, ...members) { const m = getMap(k); return members.flat().map(x => (m.has(String(x)) ? 1 : 0)); }

    async hset(k, obj) { const m = getMap(k); let n = 0; for (const f of Object.keys(obj)) { if (!m.has(f)) n++; m.set(f, String(obj[f])); } return n; }
    async hget(k, f) { const m = store.get(k); if (!(m instanceof Map)) return null; const v = m.get(f); return v === undefined ? null : v; }
    async hgetall(k) { const m = store.get(k); if (!(m instanceof Map)) return null; const o = {}; for (const [f, v] of m) o[f] = v; return Object.keys(o).length ? o : null; }
    async hdel(k, ...fields) { const m = store.get(k); if (!(m instanceof Map)) return 0; let n = 0; for (const f of fields.flat()) if (m.delete(f)) n++; return n; }
    async hsetnx(k, f, v) { const m = getMap(k); if (m.has(f)) return 0; m.set(f, String(v)); return 1; }
    async hincrby(k, f, n) { const m = getMap(k); const v = (Number(m.get(f)) || 0) + Number(n); m.set(f, String(v)); return v; }
    async rpush(k, ...vals) { const l = getList(k); l.push(...vals.flat()); return l.length; }
    async lpush(k, ...vals) { const l = getList(k); l.unshift(...vals.flat()); return l.length; }
    async lrange(k, start, stop) {
        const l = store.get(k); if (!Array.isArray(l)) return [];
        const n = l.length; let a = start < 0 ? Math.max(n + start, 0) : start;
        let b = stop < 0 ? n + stop : Math.min(stop, n - 1);
        return a > b ? [] : l.slice(a, b + 1);
    }
    async llen(k) { const l = store.get(k); return Array.isArray(l) ? l.length : 0; }
    async lrem(k, count, val) {
        const l = store.get(k); if (!Array.isArray(l)) return 0;
        let removed = 0;
        for (let i = l.length - 1; i >= 0 && (count === 0 || removed < Math.abs(count)); i--) {
            if (l[i] === val) { l.splice(i, 1); removed++; }
        }
        return removed;
    }
    async ltrim(k, start, stop) { const l = store.get(k); if (!Array.isArray(l)) return 'OK'; store.set(k, l.slice(start, stop + 1)); return 'OK'; }
    async sadd(k, ...vals) { const m = getMap(k); let n = 0; for (const v of vals.flat()) { if (!m.has(v)) { m.set(v, '1'); n++; } } return n; }
    async scard(k) { const m = store.get(k); return m instanceof Map ? m.size : 0; }
    async sismember(k, v) { const m = store.get(k); return m instanceof Map && m.has(v) ? 1 : 0; }
    // zadd زي العميل الحقيقي: كائنات { score, member } أو أزواج (score, member) بالترتيب.
    async zadd(k, ...args) {
        const m = getMap(k); let added = 0;
        const add = (score, member) => {
            const key = typeof member === 'string' ? member : JSON.stringify(member);
            if (!m.has(key)) added++;
            m.set(key, String(score));
        };
        for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (a && typeof a === 'object' && a.member !== undefined) { add(a.score, a.member); continue; }
            if (i + 1 < args.length) { add(a, args[i + 1]); i++; }
        }
        return added;
    }
    // zrange بالمؤشر (rank) زي العميل الحقيقي، وبالمجالات الرقمية (byScore) اللي بيستخدمها سجل المزامنة.
    async zrange(k, start, stop, opts) {
        const m = store.get(k); if (!(m instanceof Map)) return [];
        let entries = [...m.entries()].map(([member, score]) => [member, Number(score)]);
        entries.sort((a, b) => a[1] - b[1]);
        if (opts && opts.byScore) {
            const bound = (v, lo) => {
                const t = String(v);
                if (t === '-inf') return { v: -Infinity, open: false };
                if (t === '+inf') return { v: Infinity, open: false };
                return t.startsWith('(') ? { v: Number(t.slice(1)), open: true } : { v: Number(t), open: false };
            };
            const lo = bound(start, true), hi = bound(stop, false);
            entries = entries.filter(([, s]) => (lo.open ? s > lo.v : s >= lo.v) && (hi.open ? s < hi.v : s <= hi.v));
            let arr = entries.map(x => x[0]);
            const offset = Number(opts.offset) || 0;
            const count = Number(opts.count) || 0;
            if (offset) arr = arr.slice(offset);
            if (count) arr = arr.slice(0, count);
            return arr;
        }
        const arr = entries.map(x => x[0]);
        return arr.slice(start, stop === -1 ? undefined : stop + 1);
    }
    async zremrangebyrank(k, start, stop) { return 0; }
    async mget(...keys) { const out = []; for (const k of keys.flat()) out.push(await this.get(k)); return out; }
    // pipeline() متزامن زي العميل الحقيقي: الكود بينده redis.pipeline() من غير await.
    pipeline() { const ops = []; const self = this; const p = { exec: async () => { const r = []; for (const [m, a] of ops) r.push(await self[m](...a)); return r; } }; for (const m of ['get', 'set', 'hset', 'hdel', 'hsetnx', 'rpush', 'lrem', 'del', 'expire', 'incr', 'hget']) { p[m] = (...a) => { ops.push([m, a]); return p; }; } return p; }
}

// عدّاد أوامر Redis للاختبار فقط: بيعد كل نداء على عميل Redis (بما فيه أوامر الـpipeline).
// بيستخدمه test/redis-cost-harness.js لقياس تكلفة الاستطلاع والدفع، مش بيأثر على أي سلوك.
let cmdCount = 0;
for (const name of Object.getOwnPropertyNames(Redis.prototype)) {
    if (name === 'constructor' || name === 'pipeline') continue;
    const orig = Redis.prototype[name];
    if (typeof orig !== 'function') continue;
    Redis.prototype[name] = function (...args) { cmdCount++; return orig.apply(this, args); };
}
module.exports = { Redis, __store: store, __ttl: ttl,
    __resetCommands: () => { cmdCount = 0; }, __commands: () => cmdCount };
