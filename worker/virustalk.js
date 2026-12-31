// ------------------------------------------------------------
//  بلاغات واستفسارات «الفيروس» (طلب صاحب الموقع 2026-12-29): لا تُفتح لها صفحة بلاغ ولا استفسار،
//  ويُعرض للزائر شرح الإنذار الكاذب بدلاً منها. يُستعمل في الموقع (نموذج البلاغ) وفي ديسكورد.
//  لإضافة كلمة: اكتبها في القائمة المناسبة (العربية بدون تشكيل وبدون همزات).
// ------------------------------------------------------------

export const VIRUS_HELP_URL = 'https://ta3reebat.com/articles/is-the-installer-safe/';

const AR = [
  /فيروس/, /فايرو?س/, /(^|[^\u0621-\u064A])(ال)?فيرس(ات)?(?![\u0621-\u064A])/,
  /تروجان/, /طرواد/, /دي?في?ندر/, /انتي ?فا?ي/, /مكافح/, /برنامج الحمايه/, /برامج الحمايه/, /حمايه (ال)?ويندوز/,
  /الحمايه (حذف|مسح|منع|حظر|تحذف|تمسح|تمنع)/, /خبيث/, /برمجيات ضاره/, /ملف ضار/, /برنامج ضار/, /تهديد/,
  /سمارت ?سكرين/, /كاسبر/, /افاست/, /حجر صحي/,
  // صياغات بلا كلمة «فيروس» (استفسار 2026-12-29: «فحصت الملف حصل فيه 11 انذار»)
  /انذار/, /فحص(ت|نا|ته|تها)? (ال)?(ملف|اداه|تعريب|برنامج)(?![\u0621-\u064A])/, /توتال/,
  /ملغم/, /مشبوه/, /مصاب/, /(ملف|ملفات|اداه|تعريب|برنامج|تحميل|موقع)(كم)? (غير )?(امن|امنه|سليم|سليمه|نظيف|نظيفه)(?![\u0621-\u064A])/,
];

const EN =
  /\b(virus(es)?|trojan|malware|defender|anti-?virus|smart ?screen|kaspersky|avast|avg|bitdefender|eset|mcafee|norton|malwarebytes|wacatac|suschil|quarantine[d]?|windows security|threats?|virustotal|virus ?total|\d+ detections?|detections|flagged|infected|false ?positives?)\b/;

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // التشكيل والتطويل
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ');
}

/** هل النص بلاغ/استفسار عن فيروس أو تحذير برنامج حماية؟ */
export function isVirusTalk(...texts) {
  // اسم لعبة «Quarantine Zone» ليس كلاماً عن فيروس (2026-12-31)
  const t = normalize(texts.filter(Boolean).join(' ')).replace(/quarantine zone/g, ' ');
  return EN.test(t) || AR.some((re) => re.test(t));
}
