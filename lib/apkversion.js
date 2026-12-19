// -----------------------------------------------------------------------------
// apkversion.js — قراءة رقم نسخة الهاتف (versionName / versionCode) من ملف الـAPK نفسه.
//
// الهدف: النشر ما يعتمدش على رقم يكتبه الإنسان بيده. لوحة الإدارة بترفع الـAPK،
// والسيرفر بيقرا الرقم من AndroidManifest.xml اللي جوه الملف وينشره.
//
// الملف بيقرا:
//   1) دليل ZIP المركزي (آخر الملف) عشان يلاقي AndroidManifest.xml.
//   2) بيفكّ ضغطه (deflate) ويقرا الـAndroidManifest بصيغة الـbinary XML (AXML).
// كل حاجة بـNode القياسي (zlib) — مفيش أي مكتبة خارجية.
// -----------------------------------------------------------------------------
'use strict';

const zlib = require('zlib');

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

function findEocd(buf) {
    const min = Math.max(0, buf.length - 66000);
    for (let i = buf.length - 22; i >= min; i--) {
        if (buf.readUInt32LE(i) === EOCD_SIG) return i;
    }
    return -1;
}

// بيرجّع {offset, compSize, size, method} لملف جوه الـzip، أو null.
function centralEntry(buf, name) {
    const eocd = findEocd(buf);
    if (eocd < 0) return null;
    const count = buf.readUInt16LE(eocd + 10);
    let p = buf.readUInt32LE(eocd + 16);
    for (let i = 0; i < count; i++) {
        if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN_SIG) return null;
        const method = buf.readUInt16LE(p + 10);
        const compSize = buf.readUInt32LE(p + 20);
        const size = buf.readUInt32LE(p + 24);
        const nameLen = buf.readUInt16LE(p + 28);
        const extraLen = buf.readUInt16LE(p + 30);
        const commentLen = buf.readUInt16LE(p + 32);
        const localOffset = buf.readUInt32LE(p + 42);
        const entryName = buf.toString('utf8', p + 46, p + 46 + nameLen);
        if (entryName === name) return { offset: localOffset, compSize, size, method };
        p += 46 + nameLen + extraLen + commentLen;
    }
    return null;
}

function readEntry(buf, entry) {
    const p = entry.offset;
    if (buf.readUInt32LE(p) !== LOC_SIG) return null;
    const nameLen = buf.readUInt16LE(p + 26);
    const extraLen = buf.readUInt16LE(p + 28);
    const start = p + 30 + nameLen + extraLen;
    const raw = buf.subarray(start, start + entry.compSize);
    if (entry.method === 0) return Buffer.from(raw);
    if (entry.method === 8) return zlib.inflateRawSync(raw);
    return null;
}

// ---- قراءة AndroidManifest بصيغة AXML ----
function parseStringPool(buf, start) {
    const type = buf.readUInt16LE(start);
    const headerSize = buf.readUInt16LE(start + 2);
    const size = buf.readUInt32LE(start + 4);
    const count = buf.readUInt32LE(start + 8);
    const flags = buf.readUInt32LE(start + 16);
    const stringsStart = buf.readUInt32LE(start + 20);
    const utf8 = (flags & 0x100) !== 0;
    const offsets = [];
    for (let i = 0; i < count; i++) offsets.push(buf.readUInt32LE(start + headerSize + (i * 4)));
    const base = start + stringsStart;
    const out = [];
    for (const off of offsets) {
        let p = base + off;
        if (utf8) {
            // طول متغيّر: 1 أو 2 بايت
            let len = buf[p++];
            if (len & 0x80) { len = ((len & 0x7f) << 8) | buf[p++]; }
            let blen = buf[p++];
            if (blen & 0x80) { blen = ((blen & 0x7f) << 8) | buf[p++]; }
            out.push(buf.toString('utf8', p, p + blen));
        } else {
            let len = buf.readUInt16LE(p); p += 2;
            if (len & 0x8000) { len = ((len & 0x7fff) << 16) | buf.readUInt16LE(p); p += 2; }
            out.push(buf.toString('utf16le', p, p + (len * 2)));
        }
    }
    return { strings: out, end: start + size };
}

function readApkVersionFromBuffer(buf) {
    const entry = centralEntry(buf, 'AndroidManifest.xml');
    if (!entry) return { ok: false, error: 'مفيش AndroidManifest.xml جوه الملف — ده مش APK صالح.' };
    const xml = readEntry(buf, entry);
    if (!xml) return { ok: false, error: 'تعذّر فك ضغط AndroidManifest.xml.' };

    if (xml.readUInt16LE(0) !== 0x0003) return { ok: false, error: 'AndroidManifest.xml مش بصيغة AXML المعروفة.' };

    const headerSize = xml.readUInt16LE(2);
    let p = headerSize;
    let strings = null;
    const total = xml.length;
    while (p + 8 <= total) {
        const type = xml.readUInt16LE(p);
        const size = xml.readUInt32LE(p + 4);
        if (size <= 0 || p + size > total) break;
        if (type === 0x0001) {
            strings = parseStringPool(xml, p).strings;
        } else if (type === 0x0102 && strings) {
            // START_ELEMENT
            const ext = p + xml.readUInt16LE(p + 2);
            const nameIdx = xml.readUInt32LE(ext + 4);
            const attrStart = xml.readUInt16LE(ext + 8);
            const attrSize = xml.readUInt16LE(ext + 10);
            const attrCount = xml.readUInt16LE(ext + 12);
            const tag = strings[nameIdx] || '';
            if (tag === 'manifest') {
                let versionName = '';
                let versionCode = 0;
                let pkg = '';
                for (let i = 0; i < attrCount; i++) {
                    const a = ext + attrStart + (i * attrSize);
                    const aName = strings[xml.readUInt32LE(a + 4)] || '';
                    const rawVal = xml.readUInt32LE(a + 8);
                    const dataType = xml[a + 15];
                    const data = xml.readUInt32LE(a + 16);
                    if (aName === 'versionCode') versionCode = data;
                    else if (aName === 'versionName') versionName = rawVal !== 0xffffffff ? (strings[rawVal] || '') : String(data);
                    else if (aName === 'package') pkg = rawVal !== 0xffffffff ? (strings[rawVal] || '') : '';
                    void dataType;
                }
                return { ok: true, versionName, versionCode, packageName: pkg };
            }
        }
        p += size;
    }
    return { ok: false, error: 'مفيش عنصر <manifest> في الملف.' };
}

/**
 * بيقرا رقم النسخة من رابط ملف (Blob عام). بيستخدم Range عشان ينزّل آخر جزء من الملف
 * ودليل الـzip وبعدها الـmanifest بس — مش الملف كله (الـAPK بيبقى 40+ ميجا).
 */
async function readApkVersionFromUrl(url, options = {}) {
    const doFetch = options.fetchImpl || fetch;
    const head = await doFetch(url, { method: 'HEAD' });
    if (!head.ok) return { ok: false, error: 'تعذّر الوصول للملف المرفوع (HTTP ' + head.status + ').' };
    const total = Number(head.headers.get('content-length') || 0);
    if (!total) return { ok: false, error: 'حجم الملف غير معروف على التخزين.' };

    const tailLen = Math.min(total, 66000);
    const tail = await doFetch(url, { headers: { Range: 'bytes=' + (total - tailLen) + '-' + (total - 1) } });
    if (!tail.ok) return { ok: false, error: 'تعذّر قراءة آخر الملف (HTTP ' + tail.status + ').' };
    const tailBuf = Buffer.from(await tail.arrayBuffer());
    const eocd = findEocd(tailBuf);
    if (eocd < 0) return { ok: false, error: 'الملف مش ZIP صالح (مفيش فهرس).' };
    const cdOffset = tailBuf.readUInt32LE(eocd + 16);
    const cdSize = tailBuf.readUInt32LE(eocd + 12);

    // دليل ZIP ممكن يكون أطول من الجزء اللي نزّلناه: نطلبه لوحده.
    const cdRes = await doFetch(url, { headers: { Range: 'bytes=' + cdOffset + '-' + (cdOffset + cdSize - 1) } });
    if (!cdRes.ok) return { ok: false, error: 'تعذّر قراءة فهرس الملف.' };
    const cdBuf = Buffer.from(await cdRes.arrayBuffer());

    // نبني نسخة مصغّرة بنفس شكل الملف الأصلي: فهرس + نهاية، عشان نعيد استخدام centralEntry.
    const headBuf = Buffer.alloc(cdOffset);
    const merged = Buffer.concat([headBuf, cdBuf, tailBuf.subarray(eocd)]);
    // نصلّح إزاحة الفهرس في EOCD لأنها بقت في مكان جديد
    const newEocd = merged.length - tailBuf.subarray(eocd).length;
    merged.writeUInt32LE(cdOffset, newEocd + 16);

    const entry = centralEntry(merged, 'AndroidManifest.xml');
    if (!entry) return { ok: false, error: 'مفيش AndroidManifest.xml جوه الملف.' };

    const start = entry.offset;
    const len = 30 + 512 + entry.compSize; // هامش للاسم والـextra
    const manRes = await doFetch(url, { headers: { Range: 'bytes=' + start + '-' + Math.min(total - 1, start + len) } });
    if (!manRes.ok) return { ok: false, error: 'تعذّر قراءة AndroidManifest.xml.' };
    const manBuf = Buffer.from(await manRes.arrayBuffer());
    const local = { offset: 0, compSize: entry.compSize, size: entry.size, method: entry.method };
    const xml = readEntry(manBuf, local);
    if (!xml) return { ok: false, error: 'تعذّر فك ضغط AndroidManifest.xml.' };

    // نعيد استخدام نفس محلّل الـAXML على المحتوى المفكوك
    const fakeZip = buildFakeApk(xml);
    return readApkVersionFromBuffer(fakeZip);
}

// نسخة مصغّرة جدًا: ZIP فيه AndroidManifest.xml مخزّن بدون ضغط (method=0)
function buildFakeApk(xml) {
    const name = Buffer.from('AndroidManifest.xml', 'utf8');
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(LOC_SIG, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);          // method = stored
    local.writeUInt32LE(0, 10);
    local.writeUInt32LE(0, 14);         // crc
    local.writeUInt32LE(xml.length, 18);
    local.writeUInt32LE(xml.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);

    const cen = Buffer.alloc(46 + name.length);
    cen.writeUInt32LE(CEN_SIG, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0, 8);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt32LE(0, 12);
    cen.writeUInt32LE(0, 16);
    cen.writeUInt32LE(xml.length, 20);
    cen.writeUInt32LE(xml.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(0, 42);
    name.copy(cen, 46);

    const body = Buffer.concat([local, xml]);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(EOCD_SIG, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cen.length, 12);
    eocd.writeUInt32LE(body.length, 16);
    return Buffer.concat([body, cen, eocd]);
}

module.exports = { readApkVersionFromBuffer, readApkVersionFromUrl };
