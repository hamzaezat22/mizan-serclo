'use strict';
/*
 * اختبار التغطية — أهم اختبار في خطة الويب (قرار صاحب العمل):
 * أي جدول في السحابة لازم يكون له مدخل في سجل الشاشات أو استبعاد صريح بسبب.
 * لو حد ضاف جدول جديد للسحب ونسي شاشته، الاختبار ده بيفشل ويقول اسم الجدول.
 *
 * التشغيل: node test/screens.test.js
 */
const { SCREENS, EXCLUDED, getScreen, covered } = require('../lib/screens');

// المصدر الحقيقي للجداول: قوائم السيرفر نفسها، مش قايمة مكتوبة بالإيد هنا.
const sync = require('../lib/sync');

let pass = 0;
let fail = 0;
function ok(what, cond, detail) {
    if (cond) { pass++; console.log('PASS  ' + what); }
    else { fail++; console.log('FAIL  ' + what + (detail ? ' → ' + detail : '')); }
}

// سحب أسماء الأقسام من الموديول نفسه: REF_SECTIONS وSNAPSHOT_ARRAY بيتصدّروا عبر create()
// فبنقرأهم من نص الملف عشان الاختبار ما يعتمدش على شكل التصدير.
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sync.js'), 'utf8');

function readArray(name) {
    const m = src.match(new RegExp('const\\s+' + name + '\\s*=\\s*\\[([\\s\\S]*?)\\]', 'm'));
    if (!m) return null;
    return m[1].split(',').map(x => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
}

function readSnapshotTables() {
    const m = src.match(/const\s+SNAPSHOT_ARRAY\s*=\s*\{([\s\S]*?)\n\};/m);
    if (!m) return null;
    const body = m[1];
    const out = [];
    const re = /name:\s*'([^']+)'/g;
    let r;
    while ((r = re.exec(body)) !== null) out.push(r[1]);
    return out;
}

const refSections = readArray('REF_SECTIONS');
const snapshotTables = readSnapshotTables();

ok('قدرت أقرأ أقسام المرجعيات من sync.js', Array.isArray(refSections) && refSections.length > 0, String(refSections));
ok('قدرت أقرأ جداول اللقطة من sync.js', Array.isArray(snapshotTables) && snapshotTables.length > 0, String(snapshotTables));

const allTables = [...new Set([...(refSections || []), ...(snapshotTables || [])])];
const missing = allTables.filter(t => !covered(t));

ok('كل جدول في السحابة له شاشة أو استبعاد صريح', missing.length === 0,
    missing.length ? 'جداول من غير شاشة: ' + missing.join(', ') : '');

// التوأم السلبي: الاختبار بيفشل فعلاً لو فيه جدول منسي (نتأكد إن الفحص بيشتغل)
ok('الفحص بيكشف جدول مزروع مش موجود في السجل', covered('__جدول_مش_موجود__') === false);

// سلامة السجل نفسه
const keys = SCREENS.map(s => s.key);
ok('مفيش مفتاحين بنفس الاسم', new Set(keys).size === keys.length);
const tables = SCREENS.map(s => String(s.table).toLowerCase());
ok('مفيش جدول متكرر مرتين في السجل', new Set(tables).size === tables.length);

let badScreen = null;
for (const s of SCREENS) {
    if (!s.key || !s.table || !s.title) { badScreen = s.key || '(بدون مفتاح)'; break; }
    if (!Array.isArray(s.columns) || s.columns.length === 0) { badScreen = s.key + ' (بلا أعمدة)'; break; }
    if (!Array.isArray(s.roles) || s.roles.length === 0) { badScreen = s.key + ' (بلا صلاحيات)'; break; }
}
ok('كل شاشة ليها عنوان وأعمدة وصلاحيات', badScreen === null, badScreen || '');

// كل استبعاد لازم يكون مكتوب فيه سبب حقيقي
const badExcluded = EXCLUDED.find(e => !e.table || !e.reason || e.reason.trim().length < 10);
ok('كل استبعاد مكتوب فيه سبب', !badExcluded, badExcluded ? badExcluded.table : '');

// شاشات الفلوس لازم تبان لكل الأدوار (قراءة) — ما فيهاش شاشة محجوبة بالغلط
const moneyScreens = ['invoices', 'collections', 'expenses', 'purchases'];
ok('شاشات الفلوس مفتوحة للقراءة لكل الأدوار',
    moneyScreens.every(k => { const s = getScreen(k); return s && s.roles.includes('viewer'); }));

// شاشة الإعدادات لازم تبقى للمدير بس
ok('شاشة الإعدادات للمدير فقط', (getScreen('settings') || {}).roles?.join(',') === 'admin');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
