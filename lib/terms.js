'use strict';
/*
 * شروط الاستخدام على السيرفر: نفس ملف terms_ar.txt اللي الكمبيوتر بيقراه (نص واحد لكل المنصات).
 * القبول مرة واحدة لكل وكالة (تغطي كل مستخدمي الويب للوكالة)، ورقم النسخة هو اللي بيحدد
 * هل نسأل تاني ولا لأ. ملف ناقص أو نسخة صفر = مفيش بوابة (مايتقفلش المحل على صاحبه).
 */
const fs = require('fs');
const path = require('path');

function create(deps) {
    const redis = deps.redis;
    const filePath = deps.filePath || process.env.MIZAN_TERMS_FILE || path.join(__dirname, '..', 'terms_ar.txt');
    let cached = null;

    function load() {
        if (cached) return cached;

        try {
            const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
            let version = 0;
            const body = [];
            for (const line of raw.split(/\r?\n/)) {
                const text = line.replace(/\s+$/, '');
                const m = /^#version:\s*(\d+)/i.exec(text.trim());
                if (m) {
                    const n = parseInt(m[1], 10);
                    if (n > 0) version = n;
                    continue;
                }
                if (text.trim().startsWith('#')) continue;
                body.push(text);
            }
            cached = { version: version, text: body.join('\n').trim() };
        } catch (err) {
            cached = { version: 0, text: '' };
        }

        return cached;
    }

    const version = () => load().version;
    const text = () => load().text;
    const configured = () => load().version > 0 && load().text.length > 0;

    async function acceptedVersion(agencyKey) {
        const key = String(agencyKey || '').trim();
        if (!key) return 0;
        try {
            const saved = await redis.get(`terms_accepted:${key}`);
            const n = parseInt(String(saved || '0'), 10);
            return isFinite(n) && n > 0 ? n : 0;
        } catch (err) {
            return 0;
        }
    }

    function shouldAsk(accepted) {
        return configured() && Number(accepted || 0) < load().version;
    }

    async function record(agencyKey) {
        const key = String(agencyKey || '').trim();
        const v = load().version;
        if (!key || v <= 0) return 0;
        await redis.set(`terms_accepted:${key}`, String(v));
        return v;
    }

    return { load, version, text, configured, acceptedVersion, shouldAsk, record, filePath };
}

module.exports = { create };
