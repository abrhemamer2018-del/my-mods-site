import type { Translation } from './utils';

// خدمة ملفات التعريبات (حساب Cloudflare منفصل؛ نفس FILES_HOST في wrangler.jsonc). منذ 2026-12-09 بدل GitHub Releases
// 2026-12-16: اسم خاص ta3reebat.net (نفس الخدمة) بدل workers.dev
export const FILES_HOST = 'https://ta3reebat.net';

let counts: Promise<Map<string, number>> | undefined;

/**
 * عدد تحميلات كل ملف (اسم الملف ← العدد) من خدمة الملفات (/api/counts)، يُجلب مرة واحدة أثناء بناء الموقع.
 * إن فشل الجلب تُرجع قائمة فارغة فيختفي قسم "الأكثر تحميلاً" بدل أن يفشل البناء
 */
export function downloadCounts() {
  counts ??= (async () => {
    const map = new Map<string, number>();
    try {
      const res = await fetch(`${FILES_HOST}/api/counts`, { headers: { 'User-Agent': 'ta3reebat-build' } });
      if (!res.ok) throw new Error(`files ${res.status}`);
      const { files } = (await res.json()) as { files: Record<string, number> };
      for (const [k, v] of Object.entries(files)) map.set(k, v);
    } catch (e) {
      console.warn('[downloads] تعذّر جلب عدد التحميلات، سيُخفى قسم "الأكثر تحميلاً":', (e as Error).message);
      map.clear();
    }
    return map;
  })();
  return counts;
}

/** عدد تحميلات تعريب واحد (مجموع ملفاته في GitHub)، أو 0 */
export async function downloadsOf(t: Translation) {
  const map = await downloadCounts();
  return t.data.downloads.reduce((sum, d) => sum + (map.get(decodeURIComponent(d.url.split('/').pop() ?? '')) ?? 0), 0);
}

/** التعريبات الأكثر تحميلاً (الأعلى أولاً)، بدون التي لا تحميلات لها */
export async function topDownloaded(all: Translation[], count = 5) {
  const withCounts = await Promise.all(all.map(async (t) => ({ t, n: await downloadsOf(t) })));
  return withCounts
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n)
    .slice(0, count)
    .map((x) => x.t);
}
