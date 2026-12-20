'use strict';
/*
 * اشتراك الويب/السحابة — مفتاح واحد يوقفه ويشغّله.
 *
 * قرار صاحب البرنامج (١٩ ديسمبر ٢٠٢٦): «دي لازم نعطلها حالياً ونشتغل على ترخيص الكمبيوتر».
 * فالاشتراك السحابي مقفول افتراضياً، والترخيص (المفتاح الموقّع) هو الحاكم الوحيد.
 *
 * المفتاح بيتقرأ بالترتيب:
 *   ١) إعداد في لوحة المطوّر (config:settings.web_subscription) — يتغيّر من الصفحة من غير أي نشر.
 *   ٢) متغير البيئة WEB_SUBSCRIPTION_ENABLED — يشتغل من غير تعديل كود.
 *   ٣) الافتراضي: مقفول.
 *
 * وهو مقفول: مفيش صفحة دفع، مفيش قفل بالانتهاء، مفيش تذكير تجديد. البيانات (الاشتراكات والمدفوعات
 * والإيصالات) بتفضل في الريديس زي ما هي، فالتشغيل تاني بيرجّع كل حاجة من غير فقد.
 */

const CONFIG_KEY = 'web_subscription';
const ENV_KEY = 'WEB_SUBSCRIPTION_ENABLED';

function parseFlag(value) {
    if (value === undefined || value === null) return null;
    const s = String(value).trim().toLowerCase();
    if (!s) return null;
    if (['1', 'true', 'on', 'yes', 'enabled'].includes(s)) return true;
    if (['0', 'false', 'off', 'no', 'disabled'].includes(s)) return false;
    return null;
}

/** الحالة الفعّالة: إعداد اللوحة، وإلا متغير البيئة، وإلا مقفول. */
function isEnabled(settings) {
    const fromSettings = parseFlag(settings && settings[CONFIG_KEY]);
    if (fromSettings !== null) return fromSettings;
    const fromEnv = parseFlag(process.env[ENV_KEY]);
    if (fromEnv !== null) return fromEnv;
    return false;
}

/** الرسالة اللي تظهر لو حد فتح صفحة دفع والاشتراك مقفول. */
function offNotice() {
    return 'اشتراك الويب متوقف مؤقتاً. برنامج الكمبيوتر شغال بترخيصه، وكل بياناتك محفوظة زي ما هي.';
}

module.exports = { isEnabled, offNotice, parseFlag, CONFIG_KEY, ENV_KEY };
