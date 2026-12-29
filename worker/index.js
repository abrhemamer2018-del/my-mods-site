// ============================================================
//  خادم لوحة التحكم (Cloudflare Worker)
//  - يخدم ملفات الموقع الثابتة
//  - /api/* : تسجيل الدخول، قراءة وحفظ التعريبات والمقالات في GitHub
//
//  الأسرار المطلوبة في Cloudflare (Settings → Variables and Secrets):
//    ADMIN_USER      اسم المستخدم
//    ADMIN_PASSWORD  كلمة المرور
//    GITHUB_TOKEN    توكن GitHub بصلاحية Contents: Read and write على المستودع
// ============================================================
import { isAbusive } from './moderation.js';
import { isVirusTalk, VIRUS_HELP_URL } from './virustalk.js';
import { discordInteraction, closeTranslatedRequest, queueTick, openSiteReport } from './discord.js';
import { keepPresence, botStatus } from './presence.js';
export { BotPresence } from './presence.js';
import { indexNowCheck } from './indexnow.js';
import { buildRetryCheck } from './buildretry.js';
export { IndexNowState } from './indexnow.js';
import { parse, stringify } from 'yaml';

const SESSION_DAYS = 7;
const PATHS = {
  translations: 'src/content/translations',
  articles: 'src/content/articles',
};
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FILE_RE = /^[a-z0-9][a-z0-9._-]*\.(webp|jpg|jpeg|png|gif)$/i;

function maintenanceAllowed(path) {
  return path === '/admin' || path.startsWith('/admin/') || path.startsWith('/api/') || path.startsWith('/_astro/') ||
    path.startsWith('/live/') || path === '/live' || path === '/admin-index.json' || path === '/bot-catalog.json' ||
    path === '/robots.txt' || path === '/logo.svg' || path === '/favicon.svg' || path === '/favicon-32.png' ||
    path === '/apple-touch-icon.png' || path === '/site.webmanifest' || path === '/f1246762d2966315fcb31ce6252e3253.txt';
}

function maintenancePage() {
  const html = `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>تعريبات — الموقع تحت الصيانة</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
  html,body{margin:0;height:100%;background:#0f1115;color:#e9ecef;font-family:Tahoma,"Segoe UI",Arial,sans-serif}
  main{min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:24px;box-sizing:border-box}
  img{width:96px;height:96px;margin-bottom:20px}
  h1{font-size:30px;margin:0 0 14px}
  p{font-size:18px;line-height:1.9;color:#b8c0c8;max-width:560px;margin:0 0 10px}
  a.btn{display:inline-block;margin-top:18px;padding:12px 26px;border-radius:10px;background:#5865f2;color:#fff;text-decoration:none;font-size:17px}
</style></head>
<body><main>
  <img src="/logo.svg" alt="تعريبات">
  <h1>الموقع تحت الصيانة</h1>
  <p>نعمل حالياً على تحديث ملفات التحميل، وسيعود الموقع قريباً إن شاء الله.</p>
  <p>شكراً لصبركم.</p>
  <a class="btn" href="https://discord.gg/Tb829VJD6M">تابعنا على ديسكورد</a>
</main></body></html>`;
  return new Response(html, {
    status: 503,
    headers: { 'content-type': 'text/html; charset=utf-8', 'retry-after': '3600', 'cache-control': 'no-store' },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // وضع الصيانة (MAINTENANCE = "1" في wrangler.jsonc): كل الزوار يرون صفحة الصيانة،
    // ولوحة التحكم /admin والـ API وبوت ديسكورد وتطبيق Live تبقى تعمل
    if (env.MAINTENANCE === '1' && !maintenanceAllowed(url.pathname)) return maintenancePage();
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    // بوت ديسكورد: طلبات التعريب (worker/discord.js)
    if (url.pathname === '/api/discord/interactions' && request.method === 'POST') {
      return discordInteraction(request, env, ctx, { steamFind, origin: url.origin });
    }

    // حالة بوت ديسكورد (تشخيص: متصل؟ آخر الأحداث والأخطاء)
    if (url.pathname === '/api/bot-status' && request.method === 'GET') return botStatus(env);

    try {
      return await handleApi(request, env, url);
    } catch (err) {
      const status = err.status || 500;
      return json({ error: err.expose ? err.message : 'حدث خطأ في الخادم' }, status);
    }
  },

  // كل دقيقة: يبقي بوت ديسكورد متصلاً (worker/presence.js)، ويبلغ IndexNow بصفحات آخر نشر (worker/indexnow.js)،
  // ويعيد بناء Cloudflare إن فشل قبل أن يبدأ (worker/buildretry.js)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(keepPresence(env));
    ctx.waitUntil(indexNowCheck(env));
    ctx.waitUntil(buildRetryCheck(env));
    // طابور المراجعة في ديسكورد: كل 10 دقائق (worker/discord.js queueTick)
    if (new Date(event.scheduledTime).getUTCMinutes() % 10 === 0) {
      ctx.waitUntil(queueTick(env).catch((e) => console.log('queueTick failed', e.message)));
    }
  },
};

async function handleApi(request, env, url) {
  const route = url.pathname.slice('/api/'.length);
  const method = request.method;

  // حماية من الطلبات القادمة من مواقع أخرى
  if (method !== 'GET') {
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) throw httpError(403, 'طلب غير مسموح');
  }

  if (route === 'login' && method === 'POST') return login(request, env);
  if (route === 'logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'Set-Cookie': cookie('', 0) });
  }

  // عدد التحميلات الحقيقي (عام، لا يحتاج تسجيل دخول)
  if (route === 'downloads' && method === 'GET') return downloadsCount(env);
  // بلاغ مشكلة من زائر (عام، لا يحتاج تسجيل دخول)
  if (route === 'report' && method === 'POST') return json(await reportProblem(request, env, url));

  // كل ما بعد هذا يحتاج تسجيل دخول
  const user = await currentUser(request, env);
  if (route === 'me') return json({ user });
  if (!user) throw httpError(401, 'يجب تسجيل الدخول');
  if (!env.GITHUB_TOKEN) throw httpError(500, 'لم يتم ضبط GITHUB_TOKEN في إعدادات Cloudflare');

  const gh = github(env);

  if (route === 'list' && method === 'GET') return json(await listEntries(gh, env, url));
  if (route === 'entry' && method === 'GET') return json(await readEntry(gh, url));
  if (route === 'entry' && method === 'POST') return json(await saveEntry(gh, await request.json()));
  if (route === 'entry' && method === 'DELETE') return json(await deleteEntry(gh, url));
  if (route === 'hide' && method === 'POST') return json(await hideEntry(gh, await request.json()));
  if (route === 'file' && method === 'GET') return readFile(gh, url);
  if (route === 'asset-size' && method === 'GET') return json(await assetSize(env, url));
  if (route === 'steam-release' && method === 'GET') return json(await steamRelease(url));
  if (HOME_LISTS[route] && method === 'GET') return json(await readHomeList(gh, HOME_LISTS[route]));
  if (HOME_LISTS[route] && method === 'POST') return json(await saveHomeList(gh, HOME_LISTS[route], await request.json()));
  if (route === 'soon' && method === 'GET') return json(await readSoon(gh));
  if (route === 'soon' && method === 'POST') return json(await saveSoon(gh, await request.json()));
  if (route === 'steam-game' && method === 'GET') return json(await steamGame(url));
  if (route === 'discord' && method === 'POST') return json(await announceToDiscord(gh, env, await request.json()));
  if (route === 'facebook' && method === 'POST') return json(await postToFacebook(env, await request.json()));

  throw httpError(404, 'غير موجود');
}

// ------------------------------------------------------------
//  تسجيل الدخول والجلسات
// ------------------------------------------------------------
/** تاريخ صدور لعبة على Steam (PC) من اسمها الإنجليزي → { date: 'YYYY-MM-DD' | null, name } */
async function steamRelease(url) {
  const title = (url.searchParams.get('title') || '').trim().slice(0, 120);
  if (!title) throw httpError(400, 'اكتب اسم اللعبة أولاً');
  const best = await steamFind(title);
  if (!best) return { date: null };
  const det = await fetch(`https://store.steampowered.com/api/appdetails?cc=us&l=en&appids=${best.id}`).then((r) =>
    r.ok ? r.json() : {},
  );
  const raw = det?.[best.id]?.data?.release_date?.date || '';
  const d = new Date(raw + ' UTC');
  return { date: isNaN(d) ? null : d.toISOString().slice(0, 10), name: best.name };
}

/**
 * وسوم اللاعبين للعبة على Steam (مثل Horror و Souls-like) مرتبة من الأكثر تصويتاً، من صفحة اللعبة في المتجر.
 * تُستخدم لاقتراح "تعريبات أخرى قد تعجبك" المشابهة في صفحة التعريب
 */
async function steamTags(title) {
  const best = await steamFind(title);
  if (!best) return [];
  // الكوكيز تتخطى صفحة تأكيد العمر في ألعاب +18
  const html = await fetch(`https://store.steampowered.com/app/${best.id}/?l=english&cc=us`, {
    headers: { Cookie: 'birthtime=0; wants_mature_content=1; lastagecheckage=1-0-1990' },
  }).then((r) => (r.ok ? r.text() : ''));
  const tags = [...html.matchAll(/\{"tagid":\d+,"name":"(?:[^"\\]|\\.)*","count":\d+[^}]*\}/g)].map((m) => JSON.parse(m[0]));
  return tags
    .sort((a, b) => b.count - a.count)
    .slice(0, 12)
    .map((t) => t.name);
}

/** يبحث في Steam عن اللعبة بالاسم الإنجليزي ويختار أقرب نتيجة → { id, name } أو undefined */
async function steamFind(title) {
  const norm = (s) => s.toLowerCase().replace(/[™®]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  // بحث Steam قد لا يجد الاسم الكامل (مثل "Life is Strange - Episode 1")، فنعيد البحث بالجزء الأول من الاسم
  const short = title.split(/\s[-–—:]\s|:\s/)[0].trim();
  const items = [];
  for (const term of [...new Set([title, short])]) {
    const search = await fetch(
      `https://store.steampowered.com/api/storesearch/?cc=us&l=en&term=${encodeURIComponent(term)}`,
    ).then((r) => (r.ok ? r.json() : { items: [] }));
    items.push(...(search.items || []).filter((i) => !/demo|soundtrack|dlc|upgrade|season pass/i.test(i.name)));
  }
  const t = norm(title);
  return items.find((i) => norm(i.name) === t) || items.find((i) => norm(i.name).startsWith(t)) || items[0];
}

async function login(request, env) {
  if (!env.ADMIN_USER || !env.ADMIN_PASSWORD) {
    throw httpError(500, 'لم يتم ضبط ADMIN_USER و ADMIN_PASSWORD في إعدادات Cloudflare');
  }
  if (env.LOGIN_LIMITER) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const { success } = await env.LOGIN_LIMITER.limit({ key: ip });
    if (!success) throw httpError(429, 'محاولات كثيرة، انتظر دقيقة ثم حاول مرة أخرى');
  }
  const { username = '', password = '' } = await request.json().catch(() => ({}));
  const ok =
    (await safeEqual(String(username), env.ADMIN_USER)) &
    (await safeEqual(String(password), env.ADMIN_PASSWORD));
  if (!ok) {
    await new Promise((r) => setTimeout(r, 800)); // إبطاء محاولات التخمين
    throw httpError(401, 'اسم المستخدم أو كلمة المرور غير صحيحة');
  }
  const exp = Date.now() + SESSION_DAYS * 86400000;
  const token = `${exp}.${await sign(env, String(exp))}`;
  return json({ ok: true, user: env.ADMIN_USER }, 200, {
    'Set-Cookie': cookie(token, SESSION_DAYS * 86400),
  });
}

async function currentUser(request, env) {
  if (!env.ADMIN_USER || !env.ADMIN_PASSWORD) return null;
  const match = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)session=([^;]+)/);
  if (!match) return null;
  const [exp, sig] = match[1].split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return null;
  return (await safeEqual(sig, await sign(env, exp))) ? env.ADMIN_USER : null;
}

function cookie(value, maxAge) {
  return `session=${value}; Path=/api/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

// المفتاح مشتق من كلمة المرور: تغييرها يُخرج كل الجلسات القديمة
async function sign(env, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(`${env.ADMIN_USER}:${env.ADMIN_PASSWORD}:session`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// ------------------------------------------------------------
//  عدد التحميلات: مجموع تحميلات كل ملفات GitHub Releases في مستودع الملفات
//  (FILES_REPO، منفصل عن مستودع الموقع حتى لا تؤثر أي شكوى على ملف واحد على الموقع كله)
//  ومعه عدد تحميلات كل ملف (files) لتحديث أرقام البطاقات في الرئيسية مباشرة
//  يُحفظ مؤقتاً 15 دقيقة حتى لا نطلب GitHub مع كل زائر
// ------------------------------------------------------------
const DOWNLOADS_CACHE_SECONDS = 900;

async function downloadsCount(env) {
  const cacheKey = new Request('https://cache.internal/downloads-count-v2');
  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  // خدمة الملفات (حساب Cloudflare منفصل) تعدّ كل تحميل؛ total فيها يشمل تحميلات المستودع القديم
  const res = await fetch(`${env.FILES_HOST}/api/counts`, { headers: { 'User-Agent': 'ta3reebat-site' } });
  if (!res.ok) throw httpError(502, 'تعذّر جلب عدد التحميلات');
  const { total, files } = await res.json();

  const out = new Response(JSON.stringify({ total, files }), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${DOWNLOADS_CACHE_SECONDS}`,
    },
  });
  await cache.put(cacheKey, out.clone());
  return out;
}

// ------------------------------------------------------------
//  GitHub
// ------------------------------------------------------------
function github(env) {
  const repo = env.GITHUB_REPO;
  const branch = env.GITHUB_BRANCH || 'main';
  const base = `${env.GITHUB_API || 'https://api.github.com'}/repos/${repo}`;

  async function call(path, init = {}, accept = 'application/vnd.github+json') {
    const res = await fetch(base + path, {
      ...init,
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: accept,
        'User-Agent': 'mods-site-admin',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    if (!res.ok && res.status !== 404) {
      const text = await res.text();
      const msg =
        res.status === 401 || res.status === 403
          ? 'توكن GitHub غير صالح أو لا يملك صلاحية الكتابة'
          : `خطأ من GitHub (${res.status})`;
      console.log('GitHub error', res.status, text);
      throw httpError(502, msg);
    }
    return res;
  }

  return {
    env,
    branch,
    async tree() {
      const res = await call(`/git/trees/${branch}?recursive=1`);
      return (await res.json()).tree || [];
    },
    async raw(path) {
      const res = await call(`/contents/${encodePath(path)}?ref=${branch}`, {}, 'application/vnd.github.raw+json');
      return res.status === 404 ? null : res;
    },
    /** يحفظ عدة ملفات في commit واحد. files: [{path, base64}] | [{path, text}] | [{path, delete:true}] */
    async commit(message, files) {
      const ref = await (await call(`/git/ref/heads/${branch}`)).json();
      const parent = await (await call(`/git/commits/${ref.object.sha}`)).json();
      const tree = [];
      for (const f of files) {
        if (f.delete) {
          tree.push({ path: f.path, mode: '100644', type: 'blob', sha: null });
          continue;
        }
        const blob = await (
          await call('/git/blobs', {
            method: 'POST',
            body: JSON.stringify(
              f.base64 !== undefined
                ? { content: f.base64, encoding: 'base64' }
                : { content: f.text, encoding: 'utf-8' },
            ),
          })
        ).json();
        tree.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
      }
      const newTree = await (
        await call('/git/trees', {
          method: 'POST',
          body: JSON.stringify({ base_tree: parent.tree.sha, tree }),
        })
      ).json();
      const commit = await (
        await call('/git/commits', {
          method: 'POST',
          body: JSON.stringify({ message, tree: newTree.sha, parents: [ref.object.sha] }),
        })
      ).json();
      await call(`/git/refs/heads/${branch}`, {
        method: 'PATCH',
        body: JSON.stringify({ sha: commit.sha }),
      });
      return commit.sha;
    },
  };
}

const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

// ------------------------------------------------------------
//  المحتوى
// ------------------------------------------------------------
function checkType(type) {
  if (!PATHS[type]) throw httpError(400, 'نوع غير صحيح');
  return type;
}
function checkSlug(slug) {
  if (!SLUG_RE.test(slug || '')) {
    throw httpError(400, 'الرابط (slug) يجب أن يكون أحرفاً إنجليزية صغيرة وأرقاماً وشرطات فقط');
  }
  return slug;
}
function entryPath(type, slug) {
  return type === 'translations' ? `${PATHS[type]}/${slug}/index.md` : `${PATHS[type]}/${slug}.md`;
}
function mediaDir(type, slug) {
  return type === 'translations' ? `${PATHS[type]}/${slug}` : `${PATHS[type]}/images`;
}

async function listEntries(gh, env, url) {
  const type = checkType(url.searchParams.get('type'));
  const tree = await gh.tree();
  const prefix = PATHS[type] + '/';
  const slugs = tree
    .filter((t) => t.type === 'blob' && t.path.startsWith(prefix))
    .map((t) => t.path.slice(prefix.length))
    .map((p) =>
      type === 'translations'
        ? p.endsWith('/index.md') && p.split('/').length === 2 && p.split('/')[0]
        : !p.includes('/') && p.endsWith('.md') && p.slice(0, -3),
    )
    .filter(Boolean);

  // العناوين من فهرس الموقع المنشور (قد لا يحتوي أحدث الإضافات قبل انتهاء البناء)
  let titles = {};
  let dates = {};
  let hidden = new Set();
  try {
    const res = await env.ASSETS.fetch(new URL('/admin-index.json', url.origin));
    if (res.ok) {
      const index = await res.json();
      titles = index[type] || {};
      if (type === 'translations') dates = index.dates || {};
      if (type === 'translations') hidden = new Set(index.hidden || []);
    }
  } catch {}

  return slugs.map((slug) => ({ slug, title: titles[slug] || null, date: dates[slug] || null, hidden: hidden.has(slug) }));
}

async function readEntry(gh, url) {
  const type = checkType(url.searchParams.get('type'));
  const slug = checkSlug(url.searchParams.get('slug'));
  const res = await gh.raw(entryPath(type, slug));
  if (!res) throw httpError(404, 'غير موجود');
  const text = await res.text();
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) throw httpError(500, 'صيغة الملف غير صحيحة');
  return { type, slug, data: parse(m[1]) || {}, body: m[2].replace(/^\r?\n/, '') };
}

async function readFile(gh, url) {
  const path = url.searchParams.get('path') || '';
  const allowed = Object.values(PATHS).some((p) => path.startsWith(p + '/'));
  if (!allowed || path.includes('..') || !FILE_RE.test(path.split('/').pop())) {
    throw httpError(400, 'مسار غير صحيح');
  }
  const res = await gh.raw(path);
  if (!res) throw httpError(404, 'غير موجود');
  const ext = path.split('.').pop().toLowerCase();
  const types = { webp: 'image/webp', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif' };
  return new Response(res.body, {
    headers: { 'Content-Type': types[ext], 'Cache-Control': 'private, max-age=300' },
  });
}

// ------------------------------------------------------------
//  قوائم الصفحة الرئيسية التي تُختار من لوحة التحكم (بالترتيب):
//   - التعريبات المثبتة: src/data/pinned.json
//   - البانر الرئيسي:    src/data/hero.json
//  كلاهما بصيغة { "slugs": [...] }
// ------------------------------------------------------------
const HOME_LISTS = {
  pinned: { path: 'src/data/pinned.json', max: 8, label: 'التعريبات المثبتة' },
  hero: { path: 'src/data/hero.json', max: 8, label: 'البانر الرئيسي' },
};

async function readHomeList(gh, cfg) {
  const res = await gh.raw(cfg.path);
  if (!res) return { slugs: [] };
  try {
    const data = JSON.parse(await res.text());
    return { slugs: Array.isArray(data.slugs) ? data.slugs : [] };
  } catch {
    return { slugs: [] };
  }
}

async function saveHomeList(gh, cfg, payload) {
  const slugs = Array.isArray(payload.slugs) ? payload.slugs : null;
  if (!slugs) throw httpError(400, 'بيانات ناقصة');
  if (slugs.length > cfg.max) throw httpError(400, `الحد الأقصى ${cfg.max} تعريبات`);
  if (new Set(slugs).size !== slugs.length) throw httpError(400, 'يوجد تعريب مكرر في القائمة');
  slugs.forEach(checkSlug);
  // كل تعريب في القائمة يجب أن يكون موجوداً فعلاً، حتى لا يُكسر بناء الموقع
  const tree = await gh.tree();
  const existing = new Set(
    tree
      .filter((t) => t.type === 'blob' && t.path.startsWith(PATHS.translations + '/') && t.path.endsWith('/index.md'))
      .map((t) => t.path.split('/').slice(-2)[0]),
  );
  // شريحة برنامج تعريبات لايف مسموحة في البانر وحده
  if (cfg.path.endsWith('hero.json')) existing.add('ta3reebat-live');
  const missing = slugs.find((s) => !existing.has(s));
  if (missing) throw httpError(400, `التعريب "${missing}" غير موجود`);
  const text = JSON.stringify({ slugs }, null, 2) + '\n';
  const sha = await gh.commit(`تحديث ${cfg.label}`, [{ path: cfg.path, text }]);
  return { ok: true, sha };
}

// ------------------------------------------------------------
//  قريباً: ألعاب ستصدر ونعرّبها فور صدورها (نافذة "قريباً" في الرئيسية)
//  src/data/soon.json بصيغة { "games": [{ title, titleAr, date, image, url }] }
// ------------------------------------------------------------
const SOON_PATH = 'src/data/soon.json';
const SOON_MAX = 12;

async function readSoon(gh) {
  const res = await gh.raw(SOON_PATH);
  if (!res) return { games: [] };
  try {
    const data = JSON.parse(await res.text());
    return { games: Array.isArray(data.games) ? data.games : [] };
  } catch {
    return { games: [] };
  }
}

async function saveSoon(gh, payload) {
  const games = Array.isArray(payload.games) ? payload.games : null;
  if (!games) throw httpError(400, 'بيانات ناقصة');
  if (games.length > SOON_MAX) throw httpError(400, `الحد الأقصى ${SOON_MAX} لعبة`);
  const clean = games.map((g) => {
    const title = String(g.title || '').trim().slice(0, 120);
    const titleAr = String(g.titleAr || '').trim().slice(0, 120);
    const date = String(g.date || '');
    const image = String(g.image || '');
    const url = String(g.url || '');
    if (!title) throw httpError(400, 'لعبة بدون اسم');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(new Date(date))) throw httpError(400, `تاريخ صدور غير صحيح: ${title}`);
    // الصورة والرابط من Steam فقط، حتى لا يُعرض في الرئيسية شيء من موقع آخر
    if (!/^https:\/\/[a-z0-9.-]+\.(steamstatic|steampowered)\.com\//.test(image)) throw httpError(400, `صورة غير صحيحة: ${title}`);
    if (!/^https:\/\/store\.steampowered\.com\/app\/\d+/.test(url)) throw httpError(400, `رابط Steam غير صحيح: ${title}`);
    return { title, titleAr, date, image, url };
  });
  clean.sort((a, b) => a.date.localeCompare(b.date));
  const text = JSON.stringify({ games: clean }, null, 2) + '\n';
  const sha = await gh.commit('تحديث قائمة الألعاب القادمة (قريباً)', [{ path: SOON_PATH, text }]);
  return { ok: true, sha };
}

/** بيانات لعبة من Steam بالاسم الإنجليزي أو برابطها في المتجر → { title, date, image, url } */
async function steamGame(url) {
  const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
  if (!q) throw httpError(400, 'اكتب اسم اللعبة أو رابطها في Steam');
  const id = q.match(/store\.steampowered\.com\/app\/(\d+)/)?.[1] || (/^\d+$/.test(q) ? q : (await steamFind(q))?.id);
  if (!id) throw httpError(404, 'لم أجد اللعبة في Steam');
  const det = await fetch(`https://store.steampowered.com/api/appdetails?cc=us&l=en&appids=${id}`).then((r) =>
    r.ok ? r.json() : {},
  );
  const d = det?.[id]?.data;
  if (!d) throw httpError(404, 'لم أجد اللعبة في Steam');
  const when = new Date((d.release_date?.date || '') + ' UTC');
  return {
    title: d.name,
    date: isNaN(when) ? null : when.toISOString().slice(0, 10),
    image: d.header_image,
    url: `https://store.steampowered.com/app/${id}/`,
  };
}

// ------------------------------------------------------------
//  بلاغات المشاكل من الزوار ← صفحة خاصة (Thread خاص) في روم البلاغات بديسكورد، يفتحها البوت
//  (منذ 2026-12-02: لا يراها غير الإدارة وصاحب البلاغ إن كتب اسمه في ديسكورد وهو عضو في السيرفر)
// ------------------------------------------------------------
const REPORT_TYPES = {
  'not-showing': 'التعريب لا يظهر في اللعبة',
  'game-crash': 'اللعبة لا تعمل أو تتوقف',
  installer: 'مشكلة في أداة التثبيت',
  text: 'نص ناقص أو خطأ في الترجمة',
  other: 'أخرى',
};
const REPORT_STORES = ['Steam', 'Epic', 'GOG', 'Xbox / Game Pass', 'أخرى'];

const REPORTS_PER_DAY = 5;

/** يمنع أكثر من REPORTS_PER_DAY بلاغات يومياً من نفس الجهاز (العنوان يُخزَّن مشفّراً فقط) */
async function checkDailyReports(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const day = new Date().toISOString().slice(0, 10);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`ta3reebat-report|${day}|${ip}`));
  const id = [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
  const key = new Request(`https://cache.internal/report-count/${id}`);
  const cache = caches.default;
  const hit = await cache.match(key);
  const count = hit ? Number(await hit.text()) || 0 : 0;
  if (count >= REPORTS_PER_DAY) throw httpError(429, 'وصلت للحد اليومي للبلاغات. حاول غداً، أو اكتب في ديسكورد');
  await cache.put(key, new Response(String(count + 1), { headers: { 'Cache-Control': 'max-age=86400' } }));
}

async function reportProblem(request, env, url) {
  if (!env.DISCORD_BOT_TOKEN) throw httpError(503, 'الإبلاغ غير متاح حالياً، استخدم ديسكورد');
  if (env.REPORT_LIMITER) {
    const { success } = await env.REPORT_LIMITER.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' });
    if (!success) throw httpError(429, 'أرسلت بلاغات كثيرة، انتظر دقيقة ثم حاول مرة أخرى');
  }
  const p = await request.json().catch(() => ({}));
  // حقل مخفي يملؤه الروبوت فقط
  if (p.website) return { ok: true };
  const slug = checkSlug(p.slug);
  const type = REPORT_TYPES[p.type] ? p.type : null;
  if (!type) throw httpError(400, 'اختر نوع المشكلة');
  const store = REPORT_STORES.includes(p.store) ? p.store : 'غير محدد';
  const text = String(p.text || '').trim().slice(0, 1500);
  if (text.length < 10) throw httpError(400, 'اكتب وصفاً للمشكلة (10 أحرف على الأقل)');
  const contact = String(p.contact || '').trim().slice(0, 100);
  // بلاغات «الفيروس» لا تُفتح لها صفحة (طلب صاحب الموقع 2026-12-29): يُعرض الشرح بدلاً منها
  if (isVirusTalk(text)) {
    throw httpError(400, `بلاغات تحذير برامج الحماية لا تُستقبل من هنا. اقرأ الشرح: ${VIRUS_HELP_URL}`);
  }

  // حد يومي لكل جهاز (يُحسب قبل الفلتر حتى لا يُغرق العابث القناة)
  await checkDailyReports(request);
  // حجب صامت: البلاغ المسيء لا يصل لديسكورد، والمرسل يرى رسالة النجاح العادية فلا يحاول التحايل
  if (isAbusive(text, contact)) {
    console.log('Report blocked by filter', slug);
    return { ok: true };
  }

  // اسم التعريب من فهرس الموقع (يرفض أي رابط لتعريب غير موجود)
  let title = null;
  try {
    const res = await env.ASSETS.fetch(new URL('/admin-index.json', url.origin));
    if (res.ok) title = (await res.json()).translations?.[slug] || null;
  } catch {}
  if (!title) throw httpError(400, 'التعريب غير موجود');

  const page = `${SITE_URL}/translations/${slug}/`;
  const fields = [
    { name: 'نوع المشكلة', value: REPORT_TYPES[type], inline: true },
    { name: 'المتجر', value: store, inline: true },
  ];
  if (p.version) fields.push({ name: 'إصدار التعريب', value: String(p.version).slice(0, 20), inline: true });
  fields.push({ name: 'الوصف', value: text });
  if (contact) fields.push({ name: 'للتواصل (كما كتبه الزائر)', value: contact });

  let out;
  try {
    out = await openSiteReport(env, { title, url: page, fields, contact });
  } catch (err) {
    console.log('Report thread error', err.message);
    throw httpError(502, 'تعذّر إرسال البلاغ، حاول لاحقاً أو استخدم ديسكورد');
  }
  // linked: انفتحت لصاحب البلاغ صفحته الخاصة في السيرفر (كتب اسمه في ديسكورد وهو عضو)
  // code: رقم البلاغ لمن لم يُربط، يكتبه في زر «بلاغي من الموقع» بالسيرفر فتنفتح له صفحة بلاغه
  // invite: دعوة لشخص واحد؛ من يدخل السيرفر منها ينضاف لصفحة بلاغه تلقائياً
  return { ok: true, linked: out.linked, code: out.code || null, invite: out.invite || null };
}

// ------------------------------------------------------------
//  ديسكورد: إعلان التعريبات عبر Webhook
//  السر DISCORD_WEBHOOK_URL يُضاف في Cloudflare (Settings → Variables and Secrets)
// ------------------------------------------------------------
const SITE_URL = 'https://ta3reebat.com';

/** يرسل تعريباً واحداً (من لوحة التحكم): { slug } */
// ------------------------------------------------------------
//  النشر المباشر على صفحة فيسبوك (Graph API) بدل نافذة المشاركة المنبثقة التي تتعلق على "Posting"
//  السرّان في Cloudflare: FB_PAGE_ID و FB_PAGE_TOKEN (توكن صفحة دائم بصلاحية pages_manage_posts)
// ------------------------------------------------------------
const FB_GRAPH = 'https://graph.facebook.com/v24.0';
async function postToFacebook(env, payload) {
  if (!env.FB_PAGE_ID || !env.FB_PAGE_TOKEN) {
    throw httpError(500, 'لم يتم ضبط FB_PAGE_ID و FB_PAGE_TOKEN في إعدادات Cloudflare');
  }
  const message = String(payload.message || '').slice(0, 60000);
  if (!message.trim()) throw httpError(400, 'نص المنشور فارغ');
  let res;
  if (payload.image) {
    // منشور صورة: الصورة المصممة + النص (والرابط داخل النص)
    const b64 = String(payload.image).replace(/^data:image\/\w+;base64,/, '');
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    if (bin.length > 8 * 1024 * 1024) throw httpError(400, 'الصورة أكبر من 8MB');
    const form = new FormData();
    form.append('source', new Blob([bin], { type: 'image/png' }), 'post.png');
    form.append('message', message);
    form.append('access_token', env.FB_PAGE_TOKEN);
    res = await fetch(`${FB_GRAPH}/${env.FB_PAGE_ID}/photos`, { method: 'POST', body: form });
  } else {
    // منشور رابط: فيسبوك يعرض بطاقة صفحة التعريب (صورتها وعنوانها)
    const link = String(payload.link || '');
    if (link && !link.startsWith(SITE_URL + '/')) throw httpError(400, 'رابط غير مسموح');
    const body = new URLSearchParams({ message, access_token: env.FB_PAGE_TOKEN });
    if (link) body.set('link', link);
    res = await fetch(`${FB_GRAPH}/${env.FB_PAGE_ID}/feed`, { method: 'POST', body });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    // 190 = التوكن انتهى أو أُلغي
    const msg = e.code === 190 ? 'توكن فيسبوك انتهى أو أُلغي، يجب تجديد FB_PAGE_TOKEN' : `فيسبوك رفض النشر: ${e.message || res.status}`;
    throw httpError(502, msg);
  }
  const id = data.post_id || data.id || '';
  return { ok: true, id, url: id ? `https://www.facebook.com/${id}` : '' };
}

async function announceToDiscord(gh, env, payload) {
  if (!env.DISCORD_WEBHOOK_URL) {
    throw httpError(500, 'لم يتم ضبط DISCORD_WEBHOOK_URL في إعدادات Cloudflare');
  }
  const slug = checkSlug(payload.slug);
  const res = await gh.raw(entryPath('translations', slug));
  if (!res) throw httpError(404, 'التعريب غير موجود');
  const m = (await res.text()).match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) throw httpError(500, 'صيغة الملف غير صحيحة');
  await postDiscord(env, slug, parse(m[1]) || {});
  return { ok: true };
}

/** رسالة ديسكورد: اسم اللعبة، الوصف، البانر، الحجم، ورابط صفحة التعريب */
async function postDiscord(env, slug, d) {
  const page = `${SITE_URL}/translations/${slug}/`;
  const img = String(d.banner || d.cover || '').replace(/^\.\//, '');
  const imageUrl = img
    ? `https://raw.githubusercontent.com/${env.GITHUB_REPO}/${env.GITHUB_BRANCH || 'main'}/${PATHS.translations}/${slug}/${encodeURIComponent(img)}`
    : undefined;
  const dl = (d.downloads || [])[0];
  const fields = [
    { name: 'الإصدار', value: `v${d.version || '1.0'}`, inline: true },
    { name: 'المنصة', value: (d.platforms || ['PC']).join(', '), inline: true },
  ];
  if (dl?.size) fields.push({ name: 'الحجم', value: dl.size, inline: true });

  const summary = String(d.summary || '');
  const body = {
    username: 'تعريبات',
    avatar_url: `${SITE_URL}/icon-512.png`,
    content: `🎮 **تعريب جديد: ${d.titleAr || d.title}**`,
    embeds: [
      {
        title: `${d.title}${d.titleAr ? ` | ${d.titleAr}` : ''}`,
        url: page,
        description: `${summary.length > 300 ? summary.slice(0, 300) + '…' : summary}\n\n**[⬇️ صفحة التعريب والتحميل](${page})**`,
        color: 0x19c3d6,
        fields,
        image: imageUrl ? { url: imageUrl } : undefined,
        footer: { text: 'ta3reebat.com' },
      },
    ],
  };

  // قناة المنتدى (Forum) تحتاج عنواناً لكل منشور. اسم اللعبة أولاً حتى تظهر "تعريب" على اليمين
  // في واجهة ديسكورد الإنجليزية، مثل المنشورات اليدوية: "Star Wars Outlaws تعريب"
  // wait=true: ديسكورد يعيد الرسالة المنشورة، فنعرف المنشور ونضع عليه قلب البوت
  const hook = new URL(env.DISCORD_WEBHOOK_URL);
  hook.searchParams.set('wait', 'true');
  const send = (b) =>
    fetch(hook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(b),
    });
  let res = await send({ ...body, thread_name: `${d.title} تعريب`.slice(-100) });
  // إن كان الـ Webhook لقناة نصية عادية، يرفض ديسكورد العنوان، فنعيد الإرسال بدونه
  if (res.status === 400) {
    const err = await res.text();
    if (/thread/i.test(err)) res = await send(body);
    else {
      console.log('Discord error', res.status, err);
      throw httpError(502, 'خطأ من ديسكورد (400)');
    }
  }
  if (!res.ok) {
    console.log('Discord error', res.status, await res.text());
    throw httpError(502, res.status === 429 ? 'ديسكورد طلب التمهل، حاول بعد قليل' : `خطأ من ديسكورد (${res.status})`);
  }
  // البوت يضع ❤️ على المنشور (فشله لا يُفشل الإعلان)
  try {
    const msg = await res.json();
    if (env.DISCORD_BOT_TOKEN && msg?.id && msg?.channel_id) {
      const r = await fetch(
        `https://discord.com/api/v10/channels/${msg.channel_id}/messages/${msg.id}/reactions/${encodeURIComponent('❤️')}/@me`,
        { method: 'PUT', headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'User-Agent': 'DiscordBot (https://ta3reebat.com, 1.0)' } },
      );
      if (!r.ok) console.log('Discord heart failed', r.status, await r.text());
    }
  } catch (err) {
    console.log('Discord heart failed', err.message);
  }
}

function githubReadHeaders(env) {
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'mods-site',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(env.GITHUB_TOKEN ? { Authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}),
  };
}

/** تحميلات ملف: عدّاد GitHub + تحميلات النسخ التي استُبدلت ("prev:123" في وصف الملف، يكتبه Tarib Publisher) */
function assetDownloads(a) {
  return (a.download_count || 0) + Number((a.label || '').match(/prev:(\d+)/)?.[1] || 0);
}

/** كل ملفات Release واحد، صفحة بعد صفحة (100 في كل صفحة) حتى لا نتوقف عند أول 100 ملف */
async function releaseAssets(env, repo, releaseId) {
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(
      `${env.GITHUB_API || 'https://api.github.com'}/repos/${repo}/releases/${releaseId}/assets?per_page=100&page=${page}`,
      { headers: githubReadHeaders(env) },
    );
    if (!res.ok) throw httpError(502, 'تعذّر قراءة ملفات GitHub');
    const batch = await res.json();
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

/** حجم ملف من GitHub Releases انطلاقاً من رابط التحميل المباشر، مثل "7.06 MB" */
async function assetSize(env, url) {
  const link = url.searchParams.get('url') || '';
  // ملفات خدمة الملفات الجديدة (R2): الحجم من رأس الاستجابة
  // ta3reebat.net = نفس خدمة الملفات باسم خاص (2026-12-16، بدل workers.dev الذي حذف فيسبوك منشوراتنا بسببه)
  if ([env.FILES_HOST, 'https://ta3reebat.net', 'https://ta3reebat-files.ta3reebat-files.workers.dev'].some((h) => h && link.startsWith(h + '/'))) {
    const r = await fetch(link, { method: 'HEAD' });
    if (!r.ok) throw httpError(404, 'لم يُعثر على الملف في خدمة الملفات، تأكد من الرابط');
    const bytes = Number(r.headers.get('content-length') || 0);
    return { bytes, size: formatSize(bytes) };
  }
  const m = link.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/releases\/download\/([^/]+)\/([^/?#]+)$/);
  if (!m) throw httpError(400, 'ليس رابط تحميل من GitHub Releases');
  const [, owner, repo, tag, file] = m;
  const res = await fetch(
    `${env.GITHUB_API || 'https://api.github.com'}/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(decodeURIComponent(tag))}`,
    { headers: githubReadHeaders(env) },
  );
  if (!res.ok) throw httpError(404, 'لم يُعثر على صفحة الملفات في GitHub');
  const release = await res.json();
  const assets = await releaseAssets(env, `${owner}/${repo}`, release.id);
  const asset = assets.find((a) => a.name === decodeURIComponent(file));
  if (!asset) throw httpError(404, 'لم يُعثر على الملف في GitHub، تأكد من الرابط');
  return { bytes: asset.size, size: formatSize(asset.size) };
}

function formatSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i >= 2 ? n.toFixed(2) : Math.round(n)} ${units[i]}`;
}

async function saveEntry(gh, payload) {
  const type = checkType(payload.type);
  const slug = checkSlug(payload.slug);
  const data = payload.data;
  if (!data || typeof data !== 'object') throw httpError(400, 'بيانات ناقصة');
  if (!data.title) throw httpError(400, 'العنوان مطلوب');
  // تاريخ صدور اللعبة: إن تُرك فارغاً نجلبه من Steam تلقائياً (لترتيب "أحدث الألعاب المعرّبة")
  if (type === 'translations' && !data.gameRelease) {
    try {
      const r = await steamRelease(new URL('https://x/?title=' + encodeURIComponent(data.title)));
      if (r.date) data.gameRelease = r.date;
    } catch {}
  }

  const path = entryPath(type, slug);
  const existing = await gh.raw(path);
  const exists = !!existing;
  if (type === 'translations') {
    const oldText = exists ? await existing.text() : '';
    const old = oldText.match(/^addedAt:\s*["']?([^"'\r\n]+)/m);
    data.addedAt = old ? old[1].trim() : new Date().toISOString();
    let oldData;
    try {
      oldData = parse(oldText.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] || '');
    } catch {}
    // وقت نشر كل إصدار (ليس في نموذج اللوحة): نحتفظ بوقت الإصدار القديم، والإصدار الجديد يأخذ الآن،
    // فتترتّب تحديثات اليوم الواحد في "آخر التحديثات"
    if (Array.isArray(data.changelog)) {
      const oldLog = Array.isArray(oldData?.changelog) ? oldData.changelog : [];
      for (const c of data.changelog) {
        const prev = oldLog.find((o) => o && String(o.version) === String(c.version));
        if (prev?.at) c.at = prev.at instanceof Date ? prev.at.toISOString() : String(prev.at);
        else if (exists && !prev) c.at = new Date().toISOString();
      }
    }
    // وسوم Steam ليست في نموذج اللوحة: نحتفظ بالموجودة، وإن لم توجد نجلبها (فشل الجلب لا يمنع الحفظ)
    if (!Array.isArray(data.tags) || !data.tags.length) {
      const oldTags = oldData?.tags;
      if (Array.isArray(oldTags) && oldTags.length) data.tags = oldTags;
      else {
        try {
          data.tags = await steamTags(data.title);
        } catch {}
      }
    }
  }
  if (payload.isNew && exists) throw httpError(409, 'يوجد عنصر بنفس الرابط (slug) مسبقاً، اختر رابطاً آخر');
  if (!payload.isNew && !exists) throw httpError(404, 'العنصر غير موجود');

  const dir = mediaDir(type, slug);
  const files = [];
  for (const up of payload.uploads || []) {
    if (!FILE_RE.test(up.name || '') || typeof up.base64 !== 'string') throw httpError(400, 'اسم ملف غير صحيح');
    files.push({ path: `${dir}/${up.name}`, base64: up.base64 });
  }
  for (const name of payload.deletes || []) {
    if (!FILE_RE.test(name)) throw httpError(400, 'اسم ملف غير صحيح');
    files.push({ path: `${dir}/${name}`, delete: true });
  }

  // الصور المتاحة بعد الحفظ = الموجودة في المستودع + المرفوعة − المحذوفة
  const images = new Set(
    (await gh.tree())
      .filter((t) => t.type === 'blob' && t.path.startsWith(dir + '/'))
      .map((t) => t.path.slice(dir.length + 1)),
  );
  for (const f of files) {
    const name = f.path.slice(dir.length + 1);
    f.delete ? images.delete(name) : images.add(name);
  }

  const cleaned = clean(data);
  const problem = validate(type, cleaned, images);
  if (problem) throw httpError(400, problem);

  const front = stringify(cleaned, { lineWidth: 0 }).trimEnd();
  const body = String(payload.body || '').replace(/\r\n/g, '\n').trim();
  files.push({ path, text: `---\n${front}\n---\n\n${body}\n` });

  const label = type === 'translations' ? 'تعريب' : 'مقال';
  const sha = await gh.commit(`${payload.isNew ? 'إضافة' : 'تعديل'} ${label}: ${data.title}`, files);

  // تعريب جديد غير مسودة: إعلان تلقائي في ديسكورد (فشل الإعلان لا يُفشل الحفظ)
  let discord = null;
  if (type === 'translations' && payload.isNew && !cleaned.draft && gh.env.DISCORD_WEBHOOK_URL) {
    try {
      await postDiscord(gh.env, slug, cleaned);
      discord = 'sent';
    } catch (err) {
      console.log('Discord announce failed', err.message);
      discord = 'failed';
    }
  }

  // تعريب جديد منشور: منشور طلبه في منتدى التصويت يُقفل بوسم «تم التعريب» (فشله لا يُفشل الحفظ)
  if (type === 'translations' && payload.isNew && !cleaned.draft) {
    try {
      await closeTranslatedRequest(gh.env, cleaned.title, `${SITE_URL}/translations/${slug}/`);
    } catch (err) {
      console.log('Close request failed', err.message);
    }
  }

  // إبلاغ Bing (IndexNow) يتم تلقائياً بعد نشر الموقع (worker/indexnow.js)
  return { ok: true, sha, discord };
}

// زر «إخفاء / إظهار» في لوحة التحكم (2026-12-19): يغيّر سطر draft فقط في رأس الملف، وباقي الملف يبقى حرفاً بحرف
// (لا يمر بـ saveEntry حتى لا يُعاد كتابة الملف ولا تُرسل إشعارات). الصفحة المخفية تختفي من الموقع كله وتبقى في اللوحة.
async function hideEntry(gh, payload) {
  const slug = checkSlug(payload && payload.slug);
  if (typeof (payload && payload.hidden) !== 'boolean') throw httpError(400, 'بيانات غير صحيحة');
  const path = entryPath('translations', slug);
  const res = await gh.raw(path);
  if (!res) throw httpError(404, 'غير موجود');
  const text = await res.text();
  const m = text.match(/^---(\r?\n)([\s\S]*?)\r?\n---(\r?\n|$)/);
  if (!m) throw httpError(500, 'صيغة الملف غير صحيحة');
  const nl = m[1];
  let front = m[2].split(/\r?\n/).filter((l) => !/^draft\s*:/.test(l));
  if (payload.hidden) front.push('draft: true');
  const out = '---' + nl + front.join(nl) + nl + '---' + m[3] + text.slice(m[0].length);
  if (out !== text) await gh.commit(`${payload.hidden ? 'إخفاء' : 'إظهار'}: ${slug}`, [{ path, text: out }]);
  return { ok: true, hidden: payload.hidden };
}

async function deleteEntry(gh, url) {
  const type = checkType(url.searchParams.get('type'));
  const slug = checkSlug(url.searchParams.get('slug'));
  const tree = await gh.tree();
  const files =
    type === 'translations'
      ? tree.filter((t) => t.type === 'blob' && t.path.startsWith(`${PATHS[type]}/${slug}/`))
      : tree.filter((t) => t.path === entryPath(type, slug));
  if (!files.length) throw httpError(404, 'غير موجود');
  await gh.commit(`حذف: ${slug}`, files.map((f) => ({ path: f.path, delete: true })));
  return { ok: true };
}

/** يحذف الحقول الفارغة حتى يبقى الملف نظيفاً */
function clean(value) {
  if (Array.isArray(value)) return value.map(clean).filter((v) => v !== undefined);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const c = clean(v);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  if (value === '' || value === null || value === undefined) return undefined;
  return value;
}

/**
 * يتحقق من البيانات بنفس شروط src/content.config.ts قبل الحفظ،
 * حتى لا يُحفظ ملف يُفشل بناء الموقع ويوقف النشر.
 * يُرجع رسالة الخطأ، أو null إذا كانت البيانات سليمة.
 */
function validate(type, d, images) {
  const isStr = (v) => typeof v === 'string' && v.trim() !== '';
  const isDate = (v) => (typeof v === 'string' || v instanceof Date) && !isNaN(new Date(v).getTime());
  const strList = (v) => v === undefined || (Array.isArray(v) && v.every(isStr));
  const objList = (v, check) => v === undefined || (Array.isArray(v) && v.every((o) => o && typeof o === 'object' && check(o)));
  const optional = (v, check) => v === undefined || check(v);
  const isBool = (v) => typeof v === 'boolean';
  const prefix = type === 'translations' ? './' : './images/';
  const imageOk = (v) => isStr(v) && v.startsWith(prefix) && images.has(v.slice(prefix.length));

  if (type === 'translations') {
    if (!isStr(d.title)) return 'اسم اللعبة الأصلي مطلوب';
    if (!isStr(d.titleAr)) return 'اسم اللعبة بالعربية مطلوب';
    if (!strList(d.aliases)) return 'الأسماء الأخرى غير صحيحة';
    if (!isStr(d.summary)) return 'الوصف القصير مطلوب';
    if (!['modern', 'retro', 'vn', 'mod'].includes(d.category)) return 'التصنيف غير صحيح';
    if (!optional(d.status, (v) => ['complete', 'beta', 'in-progress'].includes(v))) return 'الحالة غير صحيحة';
    if (!optional(d.progress, (v) => typeof v === 'number' && v >= 0 && v <= 100)) return 'نسبة الإنجاز يجب أن تكون بين 0 و 100';
    if (!strList(d.platforms)) return 'المنصات غير صحيحة';
    if (!isDate(d.releaseDate)) return 'تاريخ الإصدار مطلوب';
    if (!optional(d.updatedDate, isDate)) return 'تاريخ آخر تحديث غير صحيح';
    if (!optional(d.gameRelease, isDate)) return 'تاريخ صدور اللعبة غير صحيح';
    if (!strList(d.tags)) return 'الوسوم غير صحيحة';
    if (!optional(d.version, isStr) || !optional(d.gameVersion, isStr)) return 'رقم الإصدار غير صحيح';
    if (!optional(d.featured, isBool) || !optional(d.draft, isBool)) return 'بيانات غير صحيحة';
    if (!imageOk(d.cover)) return 'صورة الغلاف مطلوبة';
    if (!optional(d.banner, imageOk)) return 'صورة البانر غير موجودة، أعد اختيارها';
    if (!(d.screenshots === undefined || (Array.isArray(d.screenshots) && d.screenshots.every(imageOk)))) {
      return 'إحدى لقطات الشاشة غير موجودة، احذفها وأعد إضافتها';
    }
    const ytOk = (v) =>
      isStr(v) && /^https:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//i.test(v) &&
      /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)[\w-]{11}/.test(v);
    if (!optional(d.video, ytOk)) return 'رابط الفيديو يجب أن يكون رابط فيديو من يوتيوب يبدأ بـ https://';
    const dlOk = (o) => isStr(o.label) && isStr(o.url) && /^https?:\/\//i.test(o.url) && optional(o.size, isStr);
    if (!objList(d.downloads, dlOk)) return 'كل رابط تحميل يحتاج اسماً ورابطاً يبدأ بـ https://';
    if (!strList(d.requirements)) return 'المتطلبات غير صحيحة';
    if (!objList(d.team, (o) => isStr(o.name) && isStr(o.role))) return 'كل عضو في الفريق يحتاج اسماً ودوراً';
    const clOk = (o) => isStr(o.version) && isDate(o.date) && Array.isArray(o.notes) && o.notes.every(isStr);
    if (!objList(d.changelog, clOk)) return 'كل إصدار في سجل التحديثات يحتاج رقم إصدار وتاريخ';
  } else {
    if (!isStr(d.title)) return 'العنوان مطلوب';
    if (!isStr(d.description)) return 'الوصف القصير مطلوب';
    if (!isDate(d.date)) return 'التاريخ مطلوب';
    if (!optional(d.kind, (v) => ['article', 'lesson'].includes(v))) return 'النوع غير صحيح';
    if (!optional(d.cover, imageOk)) return 'صورة الغلاف غير موجودة، أعد اختيارها';
    if (!strList(d.tags)) return 'الوسوم غير صحيحة';
    if (!optional(d.draft, isBool)) return 'بيانات غير صحيحة';
  }
  return null;
}

// ------------------------------------------------------------
function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}
function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  e.expose = true;
  return e;
}
