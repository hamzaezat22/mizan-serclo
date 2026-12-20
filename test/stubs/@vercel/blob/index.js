'use strict';
// بديل @vercel/blob في الاختبارات: بنسجّل اللي بيتكتب وبيتمسح عشان الاختبار يقيسه.
const __blobs = { puts: [], dels: [] };
module.exports = {
    __blobs,
    put: async (pathname, body, opts) => { __blobs.puts.push({ pathname, size: body && body.length }); return { url: 'https://example.invalid/' + pathname }; },
    del: async (pathname) => { __blobs.dels.push(pathname); return true; },
    list: async () => ({ blobs: [] }),
    get: async (pathname) => ({ stream: (async function* () { yield Buffer.from('jpegdata'); })() })
};
