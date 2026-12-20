'use strict';
/*
 * سيرفر اختبار: يشغّل api/index.js الحقيقي على منفذ محلي، مع Redis في الذاكرة (test/stubs).
 * مسارات إضافية للاختبار فقط (ما بتوصلش للإنتاج): /__seed و /__reset.
 * التشغيل: NODE_PATH=test/stubs SESSION_SECRET=... OPS_INFLIGHT_MS=1000 node test/server.js 4319
 */
const http = require('http');
const crypto = require('crypto');

const port = Number(process.argv[2]) || 4319;
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789-0123456789-abcdef';

const handler = require('../api/index.js');
const { __store } = require('@upstash/redis');

const pbkdf2 = (password, iterations = 100000) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    return `PBKDF2-SHA256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
};

function readBody(req) {
    return new Promise(resolve => {
        let s = '';
        req.on('data', c => (s += c));
        req.on('end', () => resolve(s));
    });
}

const tlsKey = process.env.E2E_TLS_KEY || '';
const tlsCert = process.env.E2E_TLS_CERT || '';

const handlerFn = async (req, res) => {
    if (req.url.startsWith('/__reset')) {
        __store.clear();
        res.statusCode = 200;
        return res.end('{"ok":true}');
    }
    // للاختبار فقط: الكمبيوتر «بيرد» على أمر — بتحط النتيجة في نفس مكان نتائج قناة الأوامر
    if (req.url.startsWith('/__ops_result')) {
        const u = new URL(req.url, 'http://x');
        const key = u.searchParams.get('key') || '';
        const opId = u.searchParams.get('opId') || '';
        const status = u.searchParams.get('status') || 'done';
        const data = u.searchParams.get('data');
        let m = __store.get(`opsq:res:${key}`);
        if (!(m instanceof Map)) { m = new Map(); __store.set(`opsq:res:${key}`, m); }
        m.set(opId, JSON.stringify({ opId, status, message: u.searchParams.get('message') || '', data: data ? JSON.parse(data) : null, at: new Date().toISOString() }));
        res.statusCode = 200;
        return res.end('{"ok":true}');
    }
    if (req.url.startsWith('/__seed')) {
        const body = JSON.parse((await readBody(req)) || '{}');
        for (const a of body.agencies || []) {
            __store.set(`keyidx:${a.key}`, a.owner || 'owner');
            __store.set(`agency:${a.key}`, {
                agency_name: a.name || 'وكالة',
                users: (a.users || []).map(u => ({
                    Id: u.id, Username: u.username, FullName: u.fullName || u.username,
                    Role: u.role || 'accountant', IsActive: u.active !== false,
                    PasswordHash: pbkdf2(u.password)
                }))
            });
        }
        res.statusCode = 200;
        return res.end('{"ok":true}');
    }
    return handler(req, res);
};

// نفس السيرفر على TLS لما الاختبار محتاج https حقيقي (الكمبيوتر بيرفض رفع اللقطة على http).
if (tlsKey && tlsCert) {
    const https = require('https');
    const fs = require('fs');
    https.createServer({ key: fs.readFileSync(tlsKey), cert: fs.readFileSync(tlsCert) }, handlerFn)
        .listen(port, '127.0.0.1', () => console.log('test server on https ' + port));
} else {
    http.createServer(handlerFn).listen(port, '127.0.0.1', () => console.log('test server on http ' + port));
}
