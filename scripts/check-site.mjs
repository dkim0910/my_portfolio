#!/usr/bin/env node
/**
 * Pre-deploy checks for nelera.net. The deploy workflow runs this before uploading, so a
 * broken link, a miscounted project, or malformed structured data stops the deploy instead
 * of going live. Zero dependencies, like the site.
 *
 * Only deterministic checks live here (files on disk, nothing over the network), so a slow
 * third-party site can never block a deploy.
 *
 * Usage:
 *   npm run check
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://nelera.net';
const PAGES = ['index.html', 'donate.html', '404.html'];
const INDEXED = ['index.html', 'donate.html']; // 404.html is noindex and carries no JSON-LD

const failures = [];
let checks = 0;
function check(ok, msg) { checks++; if (!ok) failures.push(msg); return ok; }

const read = (f) => readFileSync(join(ROOT, f), 'utf8');
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/* ---------- a small HTML reader: enough for well-formed, hand-written pages ---------- */
function parse(html) {
  const jsonld = [];
  const body = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (m, attrs, inner) => {
      if (/type="application\/ld\+json"/.test(attrs)) jsonld.push(inner);
      return `<script${attrs}></script>`;
    })
    .replace(/<style\b([^>]*)>[\s\S]*?<\/style>/gi, '<style$1></style>');
  const tags = [];
  const tagRe = /<([a-zA-Z][\w:-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>/g;
  const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  for (const m of body.matchAll(tagRe)) {
    const attrs = {};
    for (const a of m[2].matchAll(attrRe)) attrs[a[1].toLowerCase()] = decode(a[2] ?? a[3] ?? a[4] ?? '');
    tags.push({ name: m[1].toLowerCase(), attrs, index: m.index });
  }
  return { tags, jsonld, body };
}

/* ---------- image sizes, read from the file headers ---------- */
function imageSize(file) {
  const b = readFileSync(join(ROOT, file));
  if (b.toString('ascii', 1, 4) === 'PNG') return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = b.toString('ascii', 12, 16);
    if (chunk === 'VP8X') return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
    if (chunk === 'VP8 ') return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L') {
      const v = b.readUInt32LE(21);
      return { w: 1 + (v & 0x3fff), h: 1 + ((v >> 14) & 0x3fff) };
    }
  }
  if (b[0] === 0xff && b[1] === 0xd8) { // JPEG: walk the segments to a start-of-frame marker
    let i = 2;
    while (i < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
      }
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}

/* ---------- every page ---------- */
const parsed = {};
for (const page of PAGES) {
  const html = read(page);
  const doc = parse(html);
  parsed[page] = { html, ...doc };
  const ids = doc.tags.filter((t) => t.attrs.id).map((t) => t.attrs.id);
  const idSet = new Set(ids);

  for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) check(false, `${page}: duplicate id="${id}"`);

  for (const t of doc.tags) {
    for (const attr of ['href', 'src']) {
      const v = t.attrs[attr];
      if (v === undefined || /^(https?:|mailto:|tel:|data:)/.test(v)) continue;
      if (v.startsWith('#')) {
        if (v.length > 1) check(idSet.has(v.slice(1)), `${page}: <${t.name} ${attr}="${v}"> points at no id on the page`);
        continue;
      }
      const path = v.split(/[?#]/)[0].replace(/^\//, '');
      check(path === '' || existsSync(join(ROOT, path)), `${page}: <${t.name} ${attr}="${v}"> — file not found`);
    }
    for (const attr of ['aria-controls', 'aria-labelledby', 'aria-describedby']) {
      for (const id of (t.attrs[attr] ?? '').split(/\s+/).filter(Boolean)) {
        check(idSet.has(id), `${page}: ${attr}="${id}" points at no id on the page`);
      }
    }
    if (t.name === 'a' && t.attrs.target === '_blank') {
      check(/\bnoopener\b/.test(t.attrs.rel ?? ''), `${page}: target="_blank" link to ${t.attrs.href} lacks rel="noopener"`);
    }
    if (t.name === 'img') {
      check('alt' in t.attrs, `${page}: <img src="${t.attrs.src}"> has no alt attribute`);
      check(t.attrs.width && t.attrs.height, `${page}: <img src="${t.attrs.src}"> needs width and height (layout shift)`);
    }
  }

  // The email is assembled in script.js to keep it from scrapers; it must never ship in the HTML.
  check(!/hello\+contact@|@nelera\.net/.test(html), `${page}: the email address appears in the HTML`);
}

/* ---------- the head contract (CLAUDE.md → SEO) ---------- */
function head(page) { return parsed[page].tags.filter((t) => t.index < parsed[page].body.indexOf('</head>')); }
const meta = (page, key, val) => head(page).find((t) => t.name === 'meta' && t.attrs[key] === val)?.attrs.content;
const link = (page, rel) => head(page).filter((t) => t.name === 'link' && t.attrs.rel === rel);

for (const page of PAGES) {
  const title = parsed[page].body.split('</head>')[0].match(/<title>([^<]*)<\/title>/)?.[1];
  check(title, `${page}: no <title>`);
  const desc = meta(page, 'name', 'description');
  if (check(desc, `${page}: no meta description`)) {
    check(desc.length <= 160, `${page}: meta description is ${desc.length} characters (keep it to 160)`);
  }
  check(meta(page, 'name', 'theme-color'), `${page}: no theme-color`);
  const icons = link(page, 'icon').map((t) => t.attrs.href);
  for (const f of ['/favicon.svg', '/favicon-48.png', '/favicon-96.png', '/favicon-192.png']) {
    check(icons.includes(f), `${page}: favicon ${f} not linked`);
  }
  check(link(page, 'apple-touch-icon').length === 1, `${page}: no apple-touch-icon`);
}
check(/noindex/.test(meta('404.html', 'name', 'robots') ?? ''), '404.html: must be noindex');
check(parsed['404.html'].jsonld.length === 0, '404.html: must not carry JSON-LD');

for (const page of INDEXED) {
  check(meta(page, 'name', 'author'), `${page}: no author meta`);
  check(link(page, 'canonical')[0]?.attrs.href?.startsWith(ORIGIN), `${page}: canonical missing or not on ${ORIGIN}`);
  for (const bot of ['robots', 'googlebot', 'bingbot']) {
    check(/max-image-preview:large/.test(meta(page, 'name', bot) ?? ''), `${page}: ${bot} meta missing max-image-preview:large`);
  }
  for (const p of ['og:title', 'og:description', 'og:url', 'og:image', 'og:image:width', 'og:image:height', 'og:image:alt']) {
    check(meta(page, 'property', p), `${page}: no ${p}`);
  }
  for (const n of ['twitter:card', 'twitter:title', 'twitter:description', 'twitter:image', 'twitter:image:alt']) {
    check(meta(page, 'name', n), `${page}: no ${n}`);
  }
  const og = meta(page, 'property', 'og:image');
  if (og?.startsWith(ORIGIN + '/')) {
    const file = og.slice(ORIGIN.length + 1);
    const size = existsSync(join(ROOT, file)) && imageSize(file);
    if (check(size, `${page}: og:image ${file} missing or unreadable`)) {
      check(String(size.w) === meta(page, 'property', 'og:image:width') && String(size.h) === meta(page, 'property', 'og:image:height'),
        `${page}: og:image is ${size.w}x${size.h} but the meta says ${meta(page, 'property', 'og:image:width')}x${meta(page, 'property', 'og:image:height')}`);
    }
  }
}

// Google wants a square favicon that is a multiple of 48px.
for (const n of [48, 96, 192]) {
  const s = imageSize(`favicon-${n}.png`);
  check(s && s.w === n && s.h === n, `favicon-${n}.png is ${s ? `${s.w}x${s.h}` : 'unreadable'}, expected ${n}x${n}`);
}

/* ---------- structured data ---------- */
const graphs = {};
for (const page of INDEXED) {
  const types = [];
  for (const raw of parsed[page].jsonld) {
    try {
      const data = JSON.parse(raw);
      for (const node of data['@graph'] ?? [data]) types.push(node['@type']);
      graphs[page] = data['@graph'] ?? [data];
    } catch (e) {
      check(false, `${page}: JSON-LD does not parse — ${e.message}`);
    }
  }
  const want = page === 'index.html' ? ['Person', 'WebSite', 'ProfilePage', 'ItemList'] : ['WebPage', 'BreadcrumbList'];
  for (const t of want) check(types.includes(t), `${page}: JSON-LD has no ${t}`);
}

/* ---------- the services table: every count must agree ---------- */
const index = parsed['index.html'];
const rows = [...index.body.matchAll(/<article class="svc"[\s\S]*?<\/article>/g)].map((m) => {
  const { tags } = parse(m[0]);
  const a = tags[0].attrs;
  const btn = tags.find((t) => t.attrs.class?.split(' ').includes('svc-row'));
  const detail = tags.find((t) => t.attrs.class === 'detail');
  const thumb = tags.find((t) => t.name === 'img' && t.attrs.class === 'thumb');
  const shot = tags.find((t, i) => t.name === 'img' && tags[i - 1]?.attrs.class === 'shot');
  return { ...a, btn, detail, thumb, shot, html: m[0] };
});
const N = rows.length;
check(N > 0, 'index.html: no service rows found');

for (const r of rows) {
  const name = r['data-id'];
  check(r.id && r.id === name, `row ${name}: id must equal data-id (it is the #link to the row)`);
  check(r.btn?.attrs['aria-controls'] === r.detail?.attrs.id, `row ${name}: the button's aria-controls must name its detail panel`);
  check(r.detail && 'hidden' in r.detail.attrs, `row ${name}: detail panel must ship hidden (script.js opens it)`);
  check(r['data-tags'], `row ${name}: no data-tags`);
  if (r['data-health'] !== undefined) {
    check(r['data-domain'], `row ${name}: data-health needs a data-domain`);
    check(r['data-health'].startsWith('/'), `row ${name}: data-health must be a path starting with /`);
  }
  check(/class="d-links"/.test(r.html), `row ${name}: no .d-links`);
  // Detail screenshots must declare their real pixel size, or the page shifts while loading.
  if (r.shot) {
    const s = imageSize(r.shot.attrs.src);
    check(s && String(s.w) === r.shot.attrs.width && String(s.h) === r.shot.attrs.height,
      `row ${name}: ${r.shot.attrs.src} is ${s ? `${s.w}x${s.h}` : 'unreadable'} but the <img> says ${r.shot.attrs.width}x${r.shot.attrs.height}`);
  } else check(false, `row ${name}: no screenshot in the detail panel`);
}

const num = (re, what) => { const m = index.body.match(re); check(m, `index.html: can't find ${what}`); return m ? Number(m[1]) : NaN; };
check(num(/<span class="env">(\d+) services<\/span>/, 'the header services badge') === N, `index.html: header badge doesn't say ${N} services`);
check(num(/<div class="stat-v">(\d+)<\/div><div class="stat-l">Projects shipped/, 'the Projects shipped stat') === N, `index.html: Projects shipped stat isn't ${N}`);
check(num(/data-count[^>]*><b>(\d+)<\/b> services/, 'the table count') === N, `index.html: table count isn't ${N}`);

const domains = rows.filter((r) => r['data-domain']).length;
for (const m of index.body.matchAll(/data-live-count>–\/(\d+)</g)) {
  check(Number(m[1]) === domains, `index.html: a live counter says –/${m[1]}, but ${domains} rows have a data-domain`);
}

const chips = [...index.body.matchAll(/data-filter="([^"]+)"[^>]*>[^<]*<span class="n">(\d+)<\/span>/g)];
const chipNames = new Set(chips.map((c) => c[1]));
for (const [, f, n] of chips) {
  const count = f === 'all' ? N : rows.filter((r) => (r['data-tags'] ?? '').split(' ').includes(f)).length;
  check(Number(n) === count, `index.html: the "${f}" filter chip says ${n}, but ${count} rows match`);
}
for (const r of rows) for (const t of (r['data-tags'] ?? '').split(' ').filter(Boolean)) {
  check(chipNames.has(t), `row ${r['data-id']}: tag "${t}" has no filter chip`);
}

const list = graphs['index.html']?.find((n) => n['@type'] === 'ItemList');
if (check(list, 'index.html: no ItemList')) {
  check(list.numberOfItems === N, `ItemList.numberOfItems is ${list.numberOfItems}, but the table has ${N} rows`);
  check(list.itemListElement?.length === N, `ItemList has ${list.itemListElement?.length} items, but the table has ${N} rows`);
  list.itemListElement?.forEach((el, i) => {
    check(el.position === i + 1, `ItemList item ${i + 1} has position ${el.position}`);
    const want = rows[i]?.thumb && `${ORIGIN}/${rows[i].thumb.attrs.src}`;
    check(el.item?.image === want, `ItemList item ${i + 1} (${el.item?.name}) image is ${el.item?.image}, but row ${i + 1} shows ${want} — same order as the table`);
  });
}

/* ---------- sitemap, robots, IndexNow ---------- */
const sitemap = read('sitemap.xml');
for (const m of sitemap.matchAll(/<(loc|image:loc)>([^<]+)<\/\1>/g)) {
  const path = m[2].startsWith(ORIGIN) ? m[2].slice(ORIGIN.length).replace(/^\//, '') : null;
  check(path !== null && (path === '' || existsSync(join(ROOT, path))), `sitemap.xml: ${m[2]} — no such file`);
}
for (const m of sitemap.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)) check(/^\d{4}-\d{2}-\d{2}$/.test(m[1]), `sitemap.xml: bad lastmod ${m[1]}`);
for (const r of rows) {
  if (r.thumb) check(sitemap.includes(`${ORIGIN}/${r.thumb.attrs.src}`), `sitemap.xml: missing image ${r.thumb.attrs.src} (add it to scripts/build-sitemap.mjs)`);
}
check(read('robots.txt').includes(`Sitemap: ${ORIGIN}/sitemap.xml`), 'robots.txt: no Sitemap line');

const keys = readdirSync(ROOT).filter((f) => /^[0-9a-f]{32}\.txt$/.test(f));
check(keys.length === 1, `IndexNow: expected one key file at the root, found ${keys.length}`);
for (const k of keys) check(read(k).trim() === k.slice(0, -4), `IndexNow: ${k} must contain exactly its own name`);

/* ---------- report ---------- */
if (failures.length) {
  console.error(`✗ ${failures.length} of ${checks} checks failed:\n`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`✓ ${checks} checks passed (${N} services, ${PAGES.length} pages)`);
