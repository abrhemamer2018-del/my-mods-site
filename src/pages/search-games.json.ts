import type { APIRoute } from 'astro';
import { getImage } from 'astro:assets';
import { getTranslations } from '../lib/utils';

// قائمة الألعاب التي يقترحها مربع البحث في الشريط العلوي أثناء الكتابة (Header.astro يحمّلها عند أول استعمال للبحث)
// u = الرابط، t = الاسم الإنجليزي، a = الاسم العربي، k = صيغ أخرى للاسم، i = صورة مصغّرة
export const GET: APIRoute = async () => {
  const games = await Promise.all(
    (await getTranslations()).map(async (t) => ({
      u: `/translations/${t.id}/`,
      t: t.data.title,
      a: t.data.titleAr,
      k: t.data.aliases,
      i: (await getImage({ src: t.data.cover, width: 96 })).src,
    })),
  );
  return new Response(JSON.stringify(games), { headers: { 'Content-Type': 'application/json' } });
};
