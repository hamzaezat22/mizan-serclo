'use strict';
/*
 * سيرفر اختبار محلي للنسخة السحابية: نفس api/index.js الحقيقي، والتخزين بس مستبدل
 * بمجلد على القرص عشان الاختبار يشتغل من غير إنترنت ومن غير توكن Vercel.
 * التشغيل: NODE_PATH=test/stubs node test/backup-e2e-server.js 47811 /tmp/blobstore
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const PORT = Number(process.argv[2] || 47811);
const STORE = process.argv[3] || '/tmp/blobstore';
fs.mkdirSync(STORE, { recursive: true });

process.env.BLOB_READ_WRITE_TOKEN = process.env.BLOB_READ_WRITE_TOKEN || 'local-blob-token';
const BASE = `http://127.0.0.1:${PORT}`;
const fileOf = (pathname) => path.join(STORE, String(pathname).replace(/[^A-Za-z0-9._/-]/g, '_'));

const fakeBlob = {
    put: async (pathname, body) => { fs.mkdirSync(path.dirname(fileOf(pathname)), { recursive: true }); fs.writeFileSync(fileOf(pathname), body); return { url: `${BASE}/blob/${pathname}` }; },
    del: async (pathname) => { try { fs.unlinkSync(fileOf(pathname)); } catch (e) { } return true; },
    get: async (pathname) => {
        const p = fileOf(pathname);
        if (!fs.existsSync(p)) { return null; }
        return { stream: fs.createReadStream(p) };
    },
    list: async () => ({ blobs: [] }),
    head: async () => null,
};
const fakeClient = {
    handleUpload: async (opts) => {
        const body = opts.body || {};
        const pathname = (body.payload && body.payload.pathname) || '';
        await opts.onBeforeGenerateToken(pathname); // بيرمي زي المكتبة الحقيقية لو المسار/النوع مرفوض
        return { clientToken: 'local-token', url: `${BASE}/_put?pathname=${encodeURIComponent(pathname)}`, pathname };
    },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === '@vercel/blob') { return fakeBlob; }
    if (request === '@vercel/blob/client') { return fakeClient; }
    return origLoad.apply(this, arguments);
};

// مفتاح وكالة معروف في مخزن الاختبار، وإلا السيرفر هيرفض الطلبات.
const { __store } = require('@upstash/redis');
const KEY = process.env.E2E_KEY || 'AGENCY-E2E-KEY';
__store.set(`keyidx:${KEY}`, 'owner-e2e');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`agency:${KEY}`, { agency_name: 'وكالة اختبار النسخ', users: [] });

const handler = require('../api/index.js');

const server = http.createServer((req, res) => {
    const url = new URL(req.url, BASE);
    if (url.pathname === '/_put' && req.method === 'PUT') {
        const pathname = url.searchParams.get('pathname') || '';
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const data = Buffer.concat(chunks);
            fs.mkdirSync(path.dirname(fileOf(pathname)), { recursive: true });
            fs.writeFileSync(fileOf(pathname), data);
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ url: `${BASE}/blob/${pathname}`, pathname, size: data.length }));
        });
        return;
    }

    if (url.pathname.startsWith('/blob/')) {
        const p = fileOf(decodeURIComponent(url.pathname.slice('/blob/'.length)));
        if (!fs.existsSync(p)) { res.statusCode = 404; return res.end('not found'); }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/octet-stream');
        return fs.createReadStream(p).pipe(res);
    }

    return handler(req, res);
});

server.listen(PORT, '127.0.0.1', () => console.log('READY ' + PORT));
