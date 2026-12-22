// خطوة بناء: تنقل كل كود مكتوب داخل الصفحة إلى ملف بجانبها (/_astro/inl.<بصمة>.js)
// وتحوّل خصائص الأحداث (onerror="..." وأخواتها) إلى ملف مماثل، بدون تغيير ما يفعله الكود.
// السبب: إعداد الحماية Content-Security-Policy في public/_headers يمنع الأكواد المكتوبة داخل الصفحة
// (بدون 'unsafe-inline'). لو بقي كود داخل صفحة يفشل البناء هنا بدل أن يتعطل بصمت عند الزائر.
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_TYPES = /^(application\/(ld\+)?json|importmap|speculationrules|text\/(template|plain|html))$/i;
const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const TAG_WITH_HANDLER_RE = /<[a-zA-Z][^<>]*\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*')[^<>]*>/g;
const HANDLER_RE = /\s(on[a-z]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const decode = (s) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');

function* htmlFiles(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* htmlFiles(p);
    else if (e.name.endsWith('.html')) yield p;
  }
}

export function externalize(dist) {
  const outDir = join(dist, '_astro');
  mkdirSync(outDir, { recursive: true });
  const written = new Set();
  const emit = (prefix, code) => {
    const name = `${prefix}.${sha(code)}.js`;
    if (!written.has(name)) {
      writeFileSync(join(outDir, name), code);
      written.add(name);
    }
    return `/_astro/${name}`;
  };
  const problems = [];
  let pages = 0, moved = 0, handlers = 0;

  for (const file of htmlFiles(dist)) {
    const html = readFileSync(file, 'utf-8');
    // نفصل الأكواد عن بقية الصفحة حتى لا يلمس تحويل خصائص الأحداث نصًا داخل كود
    const scripts = [];
    let out = html.replace(SCRIPT_RE, (all, attrs, body) => {
      const type = (attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i) || [])[1] || '';
      let tag = all;
      if (!/\bsrc\s*=/i.test(attrs) && !DATA_TYPES.test(type) && body.trim()) {
        if (/\b(?:from|import)\s*\(?\s*["']\.\.?\//.test(body)) problems.push(`${file}: كود داخل الصفحة يستورد مسارًا نسبيًا`);
        tag = `<script${attrs} src="${emit('inl', body)}"></script>`;
        moved++;
      }
      scripts.push(tag);
      return `\u0000S${scripts.length - 1}\u0000`;
    });

    const list = [];
    out = out.replace(TAG_WITH_HANDLER_RE, (tag) => {
      const mine = [];
      const t = tag.replace(HANDLER_RE, (_, name, dq, sq) => {
        mine.push([name.slice(2), decode(dq ?? sq ?? '')]);
        return '';
      });
      if (!mine.length) return tag;
      list.push(mine);
      handlers += mine.length;
      return t.replace(/^<([a-zA-Z][\w:-]*)/, `<$1 data-csp-h="${list.length - 1}"`);
    });
    if (list.length) {
      // نفس سلوك الخاصية: this = العنصر، event متاح، و return false يلغي الحدث.
      // صورة فشل تحميلها قبل ربط الحدث: نشغّل onerror لها فورًا.
      const code =
        '(function(){var H=[' +
        list.map((m) => '[' + m.map(([ev, js]) => `[${JSON.stringify(ev)},function(event){${js}\n}]`).join(',') + ']').join(',') +
        '];document.querySelectorAll("[data-csp-h]").forEach(function(el){(H[+el.getAttribute("data-csp-h")]||[]).forEach(function(p){' +
        'var f=function(e){if(p[1].call(el,e)===false&&e&&e.preventDefault)e.preventDefault()};el.addEventListener(p[0],f);' +
        'if(p[0]==="error"&&el.tagName==="IMG"&&el.complete&&el.naturalWidth===0&&el.getAttribute("src"))f(new Event("error"));' +
        'if(p[0]==="load"&&el.tagName==="IMG"&&el.complete&&el.naturalWidth>0)f(new Event("load"))})})})();';
      const tagH = `<script src="${emit('evt', code)}"></script>`;
      out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, `${tagH}</body>`) : out + tagH;
    }
    if (/<[a-zA-Z][^<>]*\son[a-z]+\s*=/.test(out)) problems.push(`${file}: بقيت خاصية حدث داخل وسم`);
    if (/href\s*=\s*["']\s*javascript:/i.test(out)) problems.push(`${file}: رابط javascript:`);

    out = out.replace(/\u0000S(\d+)\u0000/g, (_, i) => scripts[+i]);
    if (out !== html) writeFileSync(file, out);
    pages++;
  }
  if (problems.length) throw new Error('csp-externalize:\n' + problems.slice(0, 20).join('\n'));
  return { pages, moved, handlers, files: written.size };
}

export default function cspExternalize() {
  return {
    name: 'csp-externalize',
    hooks: {
      'astro:build:done': ({ dir, logger }) => {
        const r = externalize(fileURLToPath(dir));
        logger.info(`${r.pages} صفحة، ${r.moved} كود و${r.handlers} خاصية حدث نُقلت إلى ${r.files} ملف`);
      },
    },
  };
}
