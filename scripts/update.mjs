// Wired updater: reads sources.json, fetches every feed and Steam sales,
// writes data/news.json and data/steam.json. Runs on GitHub Actions 4x a day.
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';

const ROOT = new URL('..', import.meta.url).pathname;
const src = JSON.parse(await fs.readFile(ROOT + 'sources.json', 'utf8'));
const UA = 'Mozilla/5.0 (compatible; WiredReader/1.0; personal news reader)';
const MAX_AGE_H = 48, PER_REGION = 400;
const KEEP_DAYS = 7, KEEP_MAX = 800; // stories stay up to a week, newest 800 per tab

const ent = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&(nbsp|amp|lt|gt|quot|apos|rsquo|lsquo|rdquo|ldquo|ndash|mdash|hellip);/g, (_, k) =>
    ({ nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…' })[k]);
const tag = (x, t) => { const m = x.match(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`, 'i')); return m ? ent(m[1]).trim() : ''; };
const attr = (x, t, a) => { const m = x.match(new RegExp(`<${t}\\b[^>]*\\b${a}=["']([^"']+)["']`, 'i')); return m ? ent(m[1]) : ''; };
const strip = h => ent(ent(h).replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function excerpt(text, title) {
  let t = text.replace(/The post .* appeared first on .*$/i, '').replace(/\[…\]|\[\.\.\.\]|Continue reading.*$|Read more.*$/i, '').trim();
  if (t.toLowerCase().startsWith(title.toLowerCase())) t = t.slice(title.length).trim();
  const s = t.match(/[^.!?]+[.!?]+["”’]?/g) || (t ? [t] : []);
  let out = '';
  for (const x of s.slice(0, 5)) { if ((out + x).length > 420 && out) break; out += x; }
  return out.trim().slice(0, 460);
}

// Ask image CDNs for a bigger version than the feed's thumbnail
function bigger(u) {
  if (!u) return u;
  return u
    .replace(/(ichef\.bbci\.co\.uk\/ace\/(?:standard|ws))\/\d+\//, '$1/976/')
    .replace(/(ichef\.bbci\.co\.uk\/images\/ic)\/\d+x\d+\//, '$1/976x549/')
    .replace(/-\d{2,4}x\d{2,4}(\.(?:jpe?g|png|webp))(?=$|\?)/i, '$1')
    .replace(/([?&])w=\d{2,3}(?=&|$)/, '$1w=1280')
    .replace(/([?&])(width)=\d{2,3}(?=&|$)(?![\s\S]*[?&]s=)/, '$1$2=1200')
    .replace(/\/resize\/\d{2,3}x\d{2,3}/, '/resize/1200x');
}
function media(x) {
  // pick the widest image the feed offers
  let best = '', bw = -1;
  for (const m of x.match(/<media:(?:content|thumbnail)\b[^>]*>/gi) || []) {
    const u = attr(m, 'media:(?:content|thumbnail)', 'url'); if (!u) continue;
    if (/medium=["']video|type=["'](?:video|application)/i.test(m) || /youtube\.com\/v\//.test(u)) continue;
    if (/medium=["'](?!image)/i.test(m) && !/\.(jpe?g|png|webp)/i.test(u)) continue;
    const w = +(m.match(/\bwidth=["'](\d+)/i)?.[1] || 0);
    if (w > bw) { bw = w; best = u; }
  }
  let img = best;
  if (!img) { const m = x.match(/<media:content\b[^>]*url=["']([^"']+\.(?:jpe?g|png|webp)[^"']*)["']/i); if (m) img = ent(m[1]); }
  if (!img) { const m = x.match(/<enclosure\b[^>]*type=["']image[^"']*["'][^>]*>/i) || x.match(/<enclosure\b[^>]*url=["'][^"']+\.(?:jpe?g|png|webp)[^"']*["'][^>]*>/i); if (m) img = attr(m[0], 'enclosure', 'url'); }
  if (!img) { const m = ent(x).match(/<img[^>]+src=["'](https:[^"']+)["']/i); if (m) img = m[1]; }
  let video = '', yt = '';
  const y = ent(x).match(/youtube(?:-nocookie)?\.com\/(?:embed\/|shorts\/|live\/|watch\?v=)([\w-]{11})|youtu\.be\/([\w-]{11})/);
  if (y) yt = y[1] || y[2];
  if (yt && (!img || /youtube\.com|ytimg\.com/.test(img))) img = `https://i.ytimg.com/vi/${yt}/hqdefault.jpg`;
  const v = x.match(/<(?:media:content|enclosure)\b[^>]*(?:type=["']video\/mp4["']|medium=["']video["'])[^>]*>/i);
  if (v) video = attr(v[0], v[0].startsWith('<enclosure') ? 'enclosure' : 'media:content', 'url');
  img = bigger(img);
  return { img: img.startsWith('https://') ? img : '', yt, video: video.startsWith('https://') ? video : '' };
}

const CATS = {
  Politics: /\b(senat|congress|president|marcos|duterte|election|vote|lawmaker|minister|parliament|government|policy|impeach|biden|trump|white house|comelec|mayor|governor|diplomat|sanction)/i,
  Business: /\b(econom|market|stock|peso|dollar|inflation|bank|bsp|fed\b|rate cut|invest|trade|tariff|company|firm|profit|revenue|gdp|oil price|business|ipo|shares)/i,
  Tech: /\b(tech|ai\b|artificial intelligence|app\b|apple|google|microsoft|meta|iphone|android|software|chip|cyber|5g|startup|robot|smartphone|internet|openai|nvidia)/i,
  Entertainment: /\b(movie|film|actor|actress|singer|concert|album|celebrity|kapuso|kapamilya|showbiz|netflix|series|box office|music|star\b|kdrama|award)/i,
  Sports: /\b(nba|pba|gilas|fiba|football|soccer|basketball|volleyball|boxing|tennis|olympic|uaap|ncaa|game \d|playoff|championship|coach|league|match|tournament)/i,
};
const guessCat = t => Object.keys(CATS).find(k => CATS[k].test(t)) || 'General';

async function get(url, json, extra = {}) {
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: json ? 'application/json' : 'application/rss+xml, application/xml, text/xml, */*', ...extra }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return json ? r.json() : r.text();
}

async function readFeed(s, region) {
  const xml = await get(s.feed);
  const blocks = xml.match(/<item\b[\s\S]*?<\/item>|<entry\b[\s\S]*?<\/entry>/gi) || [];
  const now = Date.now();
  return blocks.map(b => {
    const title = strip(tag(b, 'title'));
    let link = tag(b, 'link').trim(); if (!link || !link.startsWith('http')) link = attr(b, 'link', 'href') || tag(b, 'guid').trim();
    link = (link || '').replace(/^http:\/\//, 'https://');
    const desc = tag(b, 'description') || tag(b, 'summary') || tag(b, 'content:encoded') || tag(b, 'content') || tag(b, 'media:description');
    let when = Date.parse(tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated') || tag(b, 'dc:date')) || now;
    // some PH sites label Manila time as GMT, which puts stories in the future
    if (when > now + 10 * 60e3) when -= 8 * 3600e3;
    if (when > now) when = now;
    const m = media(b);
    return {
      id: (link || title).replace(/[?#].*$/, '') + (/youtube\.com\/watch/.test(link) ? '?v=' + (link.match(/[?&]v=([\w-]{11})/) || [])[1] : ''), title, link, region,
      source: s.name, site: s.site, order: s.order ?? 99,
      category: s.category || (region === 'Gaming' ? 'Gaming' : guessCat(title + ' ' + strip(desc).slice(0, 200))),
      excerpt: excerpt(isYT(link) ? videoText(strip(desc)) : strip(desc), title), time: new Date(when).toISOString(), ...m,
    };
  }).filter(i => i.title && i.link.startsWith('https://') && now - Date.parse(i.time) < (s.maxAgeH || MAX_AGE_H) * 3600e3);
}

const words = t => new Set(t.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(w => w.length > 3));
function merge(items) {
  items.sort((a, b) => a.order - b.order || Date.parse(b.time) - Date.parse(a.time));
  const out = [];
  for (const it of items) {
    const w = words(it.title);
    const dup = out.find(o => { let n = 0; for (const x of w) if (o._w.has(x)) n++; return n >= 3 && n / Math.min(w.size, o._w.size) >= 0.6; });
    if (dup) { dup.more.push({ source: it.source, site: it.site, link: it.link }); if (!dup.img && it.img) dup.img = it.img; if (!dup.yt && it.yt) dup.yt = it.yt; continue; }
    out.push({ ...it, _w: w, more: [] });
  }
  const sorted = out.map(({ _w, order, ...o }) => o).sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  const per = {}, sports = sorted.filter(i => i.category === 'Sports' && (per[i.source] = (per[i.source] || 0) + 1) <= 12).slice(0, 60), rest = sorted.filter(i => i.category !== 'Sports').slice(0, PER_REGION - sports.length);
  return [...sports, ...rest].sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
}

// Keep last week's stories: add earlier items that this run did not fetch again
function carry(fresh, old) {
  const cutoff = Date.now() - KEEP_DAYS * 864e5;
  const ids = new Set(fresh.flatMap(i => [i.id, ...i.more.map(m => m.link.replace(/[?#].*$/, ''))]));
  const titles = fresh.map(i => words(i.title));
  const same = t => { const w = words(t); return titles.some(o => { let n = 0; for (const x of w) if (o.has(x)) n++; return n >= 3 && n / Math.min(w.size, o.size) >= 0.6; }); };
  const kept = old.filter(i => Date.parse(i.time) > cutoff && !ids.has(i.id) && !same(i.title)).map(i => ({ ...i, isNew: false }));
  return [...fresh, ...kept].sort((a, b) => Date.parse(b.time) - Date.parse(a.time)).slice(0, KEEP_MAX);
}

// Feeds without pictures: take the article page's own share photo (og:image).
const PHOTO_TRIES = 3, PHOTO_MAX = 400;
async function pagePhoto(link) {
  const html = (await get(link, false, { accept: 'text/html,*/*' })).slice(0, 400000);
  for (const m of html.match(/<meta\b[^>]*>/gi) || []) {
    if (!/(?:property|name)=["']?(?:og:image(?::url|:secure_url)?|twitter:image(?::src)?)["'\s]/i.test(m)) continue;
    const c = m.match(/\bcontent=(?:"([^"]+)"|'([^']+)')/i); if (!c) continue;
    const u = new URL(ent(c[1] || c[2]).trim(), link).href.replace(/^http:/, 'https:');
    if (u.startsWith('https://') && !/logo|placeholder|default[-_.]|\.svg/i.test(u.split('/').pop())) return bigger(u);
  }
  return '';
}
async function addPhotos(items, old, report) {
  const before = new Map(old.map(i => [i.id, i]));
  for (const i of items) if (!i.img) { const p = before.get(i.id); if (p?.img) i.img = p.img; else if (p?.tries) i.tries = p.tries; }
  const todo = items.filter(i => !i.img && !i.yt && (i.tries || 0) < PHOTO_TRIES).slice(0, PHOTO_MAX), stat = {}, found = [];
  const queue = [...todo];
  await Promise.all(Array.from({ length: 10 }, async () => {
    for (let i; (i = queue.shift());) {
      const st = stat[i.source] ??= { ok: 0, all: 0, err: '' }; st.all++;
      for (const link of [i.link, ...i.more.map(m => m.link)]) {
        try { i.img = await pagePhoto(link); } catch (e) { st.err = e.message; }
        if (i.img) break;
      }
      if (i.img) { st.ok++; found.push(i); delete i.tries; } else i.tries = (i.tries || 0) + 1;
    }
  }));
  // the same picture on many stories is the outlet's stock image, not a photo of the story
  const uses = {}; for (const i of found) uses[i.img] = (uses[i.img] || 0) + 1;
  for (const i of found) if (uses[i.img] > 2) { stat[i.source].ok--; i.img = ''; i.tries = PHOTO_TRIES; }
  for (const k in stat) report.push(`photos ${k}: ${stat[k].ok}/${stat[k].all} found${stat[k].err ? ' (' + stat[k].err + ')' : ''}`);
}

// Some channels only allow playing on youtube.com: YouTube's oEmbed answers 401 or 403 for those.
// emb: 1 plays inside Wired, 0 does not, missing means not known yet.
async function checkVideos(items, old, report) {
  const known = new Map(old.filter(i => i.yt && i.emb !== undefined).map(i => [i.yt, i.emb]));
  for (const i of items) if (!i.yt) i.yt = (i.link.match(/youtube\.com\/shorts\/([\w-]{11})/) || [])[1] || '';
  const vids = items.filter(i => i.yt); for (const i of vids) if (known.has(i.yt)) i.emb = known.get(i.yt);
  const queue = vids.filter(i => i.emb === undefined); let odd = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let i; odd < 10 && (i = queue.shift());) {
      try {
        const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + i.yt)}`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10000) });
        if (r.ok) i.emb = 1; else if (r.status === 401 || r.status === 403) i.emb = 0; else odd++;
      } catch { odd++; }
    }
  }));
  const off = vids.filter(i => i.emb === 0), by = {}; for (const i of off) by[i.source] = (by[i.source] || 0) + 1;
  report.push(`videos: ${vids.length}, play inside ${vids.filter(i => i.emb === 1).length}, blocked ${off.length} ${JSON.stringify(by)}, unknown ${vids.filter(i => i.emb === undefined).length}`);
}

// Video descriptions end in channel promotion ("Subscribe to…", links, hashtags): keep the story part.
const PROMO = /(?:👉|➡|\bfor (?:more|the latest)\b[^.!?]{0,90}\b(?:videos?|click|visit|context|news coverage|updates?)\b|\bsubscribe\b|\bfollow (?:us|\w+ on)\b|\bdownload (?:now|the|our)\b|\bnever miss a moment\b|\bread (?:the story|more) here\b|\bkeep up with\b|\bwatch more\b|\bconnect with\b|\bvisit our\b|\bbisitahin ang\b|\bpara sa (?:iba pang|karagdagang)\b|\bABC News(?: Digital)? is your daily source\b)/i;
function videoText(t) {
  const m = t.match(PROMO); if (m) t = t.slice(0, m.index);
  return t.replace(/(?:https?:\/\/|www\.)\S+/gi, '').replace(/#[\p{L}\p{N}_]+/gu, '').replace(/\s+/g, ' ').replace(/[\s|:–—-]+$/, '').trim();
}
const isYT = u => /youtube\.com|youtu\.be/.test(u);

// Width and height from the first bytes of a JPEG, PNG, GIF or WebP
function imageSize(b) {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (b.toString('latin1', 0, 3) === 'GIF') return [b.readUInt16LE(6), b.readUInt16LE(8)];
  if (b.toString('latin1', 8, 12) === 'WEBP') {
    const k = b.toString('latin1', 12, 16);
    if (k === 'VP8X') return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
    if (k === 'VP8 ') return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
    if (k === 'VP8L') { const n = b.readUInt32LE(21); return [1 + (n & 0x3fff), 1 + ((n >> 14) & 0x3fff)]; }
  }
  if (b[0] === 0xff && b[1] === 0xd8) for (let p = 2; p + 9 < b.length;) {
    if (b[p] !== 0xff) { p++; continue; }
    const k = b[p + 1];
    if (k >= 0xc0 && k <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(k)) return [b.readUInt16BE(p + 7), b.readUInt16BE(p + 5)];
    p += k === 0xff ? 1 : k >= 0xd0 && k <= 0xd9 ? 2 : 2 + b.readUInt16BE(p + 2);
  }
  return null;
}
async function photoWidth(url) {
  const r = await fetch(url, { headers: { 'user-agent': UA, range: 'bytes=0-131071' }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) return 0;
  const parts = []; let n = 0;
  for await (const c of r.body) { parts.push(c); n += c.length; if (n >= 131072) break; }
  return imageSize(Buffer.concat(parts))?.[0] || 0;
}
// Photos narrower than this look blurry on a card: look for a bigger one. w is the known width.
const SHARP = 640;
async function sharpen(items, old, report) {
  const before = new Map(old.map(i => [i.id, i]));
  for (const i of items) { const p = before.get(i.id); if (p?.w) { i.w = p.w; if (p.img) i.img = p.img; } }
  const queue = items.filter(i => i.img && !i.w); let small = 0, better = 0; const total = queue.length;
  await Promise.all(Array.from({ length: 16 }, async () => {
    for (let i; (i = queue.shift());) {
      try {
        if (/ytimg\.com\/vi/.test(i.img)) {
          const id = i.img.match(/\/vi(?:_webp)?\/([\w-]{11})/)?.[1], big = `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`, w = id ? await photoWidth(big) : 0;
          if (w >= SHARP) { i.img = big; i.w = w; better++; } else i.w = 480;
          continue;
        }
        const w = await photoWidth(i.img); if (!w) continue; // could not measure: try again next time
        i.w = w; if (w >= SHARP) continue;
        small++;
        const alt = await pagePhoto(i.link).catch(() => ''), aw = alt && alt !== i.img ? await photoWidth(alt) : 0;
        if (aw > w) { i.img = alt; i.w = aw; better++; }
      } catch {}
    }
  }));
  report.push(`sharpness: ${total} checked, ${small} small article photos, ${better} replaced with a bigger one, ${items.filter(i => i.img && i.w && i.w < SHARP).length} still small`);
}

// Video length needs a free YouTube Data API key (repo secret YOUTUBE_KEY); without it no length is shown.
async function addLengths(items, old, report) {
  const known = new Map(old.filter(i => i.yt && i.len).map(i => [i.yt, i.len]));
  for (const i of items) if (known.has(i.yt)) i.len = known.get(i.yt);
  const key = process.env.YOUTUBE_KEY; if (!key) return;
  const todo = [...new Set(items.filter(i => i.yt && !i.len).map(i => i.yt))]; const len = {};
  try {
    for (let n = 0; n < todo.length; n += 50) {
      const r = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=contentDetails&id=${todo.slice(n, n + 50).join(',')}&key=${key}`, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error('HTTP ' + r.status); // never print the URL: it holds the key
      for (const v of (await r.json()).items || []) {
        const m = v.contentDetails?.duration?.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
        if (m) len[v.id] = (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
      }
    }
  } catch (e) { report.push('FAIL video lengths: ' + e.message.replaceAll(key, '***')); }
  for (const i of items) if (len[i.yt]) i.len = len[i.yt];
  report.push(`video lengths: ${items.filter(i => i.len).length} of ${items.filter(i => i.yt).length}`);
}

// Next update by Manila time (UTC+8). A run starts up to about an hour before the time it is for.
function nextRun(d = new Date()) {
  const m = new Date(d.getTime() + 8 * 3600e3), h = m.getUTCHours() + m.getUTCMinutes() / 60;
  const nh = [7, 12, 19, 24, 31].find(x => x > h + 1.1);
  m.setUTCHours(nh, 0, 0, 0); return new Date(m.getTime() - 8 * 3600e3).toISOString();
}

// Metro Manila pump prices and weekly changes, from the Department of Energy's own PDF files.
// Its lists are not in date order, so the newest few files are read and compared by the week printed inside.
const DOE = 'https://doe.gov.ph/data-and-prices/liquid-fuels/retail-pump-prices/';
async function doeFiles(page) {
  const urls = [...new Set([...(await get(DOE + page)).matchAll(/href="(https:\/\/[^"]+\.pdf[^"]*)"/g)].map(m => ent(m[1])))].slice(0, 5);
  if (!urls.length) throw new Error(`no files listed on ${page}`);
  const texts = await Promise.all(urls.map(async u => {
    try { const f = await fetch(u, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20000) }); return f.ok ? await pdfText(Buffer.from(await f.arrayBuffer())) : ''; } catch { return ''; }
  }));
  return texts.map(text => ({ text, ...weekOf(text) })).filter(x => x.start).sort((a, b) => b.start.localeCompare(a.start));
}
const pdfText = pdf => new Promise((ok, no) => {
  const p = execFile('pdftotext', ['-layout', '-', '-'], { maxBuffer: 1e7, timeout: 20000 }, (e, out) => e ? no(e) : ok(out));
  p.stdin.on('error', () => {}); p.stdin.end(pdf);
});
// "For the week of December 15-21, 2026" or "... December 29, 2026 - January 4, 2027"
function weekOf(text) {
  const m = text.match(/for the week(?: of)?\s+([a-z]{3,9})\.?\s+(\d{1,2})(?:,?\s*(\d{4}))?\s*(?:-|–|to)\s*([a-z]{3,9}\.?\s+)?(\d{1,2}),?\s*(\d{4})/i);
  if (!m) return {};
  const mo = x => ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(x.trim().slice(0, 3).toLowerCase());
  const a = mo(m[1]), b = m[4] ? mo(m[4]) : a; if (a < 0 || b < 0) return {};
  const year = m[3] ? +m[3] : +m[6] - (a > b ? 1 : 0);
  return { start: new Date(Date.UTC(year, a, +m[2])).toISOString().slice(0, 10), end: new Date(Date.UTC(+m[6], b, +m[5])).toISOString().slice(0, 10) };
}
function pumpPrices(text) {
  const table = text.slice(text.search(/PREVAILING RETAIL PRICES/i));
  const one = name => {
    const m = table.match(new RegExp(`${name}\\s+([\\d.]+)\\s*-?\\s+([\\d.]+)(?:\\s+([\\d.]+))?[ \\t]*$`, 'mi')); if (!m) return null;
    const [low, high, common] = [m[1], m[2], m[3]].map(x => x ? +x : null);
    return low > 20 && high < 250 && low <= high ? { low, high, common } : null;
  };
  const gas = one('Gasoline \\(RON ?91\\)'), diesel = one('Diesel');
  return gas && diesel ? { gas, diesel } : null;
}
// Companies file nearly the same change each week, so the most common one is shown.
function changes(text) {
  const rows = [...text.matchAll(/[ap]m\s+([+-]?\d{1,2}\.\d{2})\s+([+-]?\d{1,2}\.\d{2})\b|^[^\n]*?\s([+-]?\d{1,2}\.\d{2})\s{2,}([+-]?\d{1,2}\.\d{2})\b/gim)].map(m => [+(m[1] ?? m[3]), +(m[2] ?? m[4])]);
  const top = i => { const n = {}; for (const x of rows) n[x[i]] = (n[x[i]] || 0) + 1; return +Object.entries(n).sort((a, b) => b[1] - a[1])[0][0]; };
  return rows.length < 3 ? null : { gas: top(0), diesel: top(1) };
}
async function readFuel() {
  const [prices, moves] = await Promise.all([doeFiles('ncr-pump-prices'), doeFiles('price-adjustments')]);
  const p = prices.map(x => ({ ...x, v: pumpPrices(x.text) })).find(x => x.v); if (!p) throw new Error('no price table found');
  if (Date.now() - Date.parse(p.end) > 21 * 864e5) throw new Error('newest prices are from ' + p.start);
  const c = moves.map(x => ({ ...x, v: changes(x.text) })).find(x => x.v && x.start >= p.start);
  return { ...p.v, start: p.start, end: p.end, change: c ? { ...c.v, from: c.start } : null, link: DOE + 'ncr-pump-prices', at: new Date().toISOString() };
}

// NBA results and coming games, from ESPN's public scoreboard. Days there follow US Eastern time.
async function readNba() {
  const day = n => new Date(Date.now() - 5 * 3600e3 + n * 864e5).toISOString().slice(0, 10).replaceAll('-', '');
  const days = await Promise.all([-2, -1, 0, 1, 2].map(n => get(`https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${day(n)}`, true)));
  const games = [...new Map(days.flatMap(d => d.events || []).map(e => [e.id, e])).values()].map(e => {
    const team = side => { const c = e.competitions[0].competitors.find(x => x.homeAway === side); return { name: c.team.shortDisplayName, logo: c.team.logo || '', score: +c.score || 0 }; };
    return { time: new Date(e.date).toISOString(), state: e.status.type.completed ? 'final' : e.status.type.state, away: team('away'), home: team('home'), link: e.links?.[0]?.href || '' };
  }).sort((a, b) => a.time.localeCompare(b.time));
  return {
    results: games.filter(g => g.state === 'final').reverse().slice(0, 15),
    next: games.filter(g => g.state === 'pre').slice(0, 15).map(({ time, away, home, link }) => ({ time, away: { name: away.name, logo: away.logo }, home: { name: home.name, logo: home.logo }, link })),
    at: new Date().toISOString(),
  };
}

// If a source fails, the last good copy stays for a while and is then dropped rather than shown out of date.
async function side(name, read, old, days, report) {
  try { const v = await read(); report.push(`ok   ${name}`); return v; }
  catch (e) { report.push(`FAIL ${name}: ${e.message}`); return old && Date.now() - Date.parse(old.at) < days * 864e5 ? old : null; }
}

let prev = {};
try { prev = JSON.parse(await fs.readFile(ROOT + 'data/news.json', 'utf8')); } catch {}
const seen = new Set(Object.values(prev.regions || {}).flat().map(i => i.id));
const prevNew = new Set(Object.values(prev.regions || {}).flat().filter(i => i.isNew).map(i => i.id));

const report = [], regions = {};
for (const region of ['PH', 'World', 'Gaming']) {
  const all = [];
  await Promise.all((src[region] || []).map(async s => {
    try { const r = await readFeed(s, region); all.push(...r); report.push(`ok   ${region} ${s.name}: ${r.length}`); }
    catch (e) { report.push(`FAIL ${region} ${s.name}: ${e.message}`); }
  }));
  regions[region] = merge(all).map(i => ({ ...i, isNew: prev.updated ? !seen.has(i.id) : false }));
}
// keep old items if a whole region failed this time
for (const r in regions) if (!regions[r].length && prev.regions?.[r]) regions[r] = prev.regions[r].map(i => ({ ...i, isNew: false }));
for (const r of ['PH', 'World']) regions[r] = carry(regions[r], prev.regions?.[r] || []);
for (const r of ['PH', 'World']) {
  await checkVideos(regions[r], prev.regions?.[r] || [], report);
  const same = {};
  for (const i of regions[r]) if (isYT(i.link)) { i.excerpt = videoText(i.excerpt); same[i.excerpt] = (same[i.excerpt] || 0) + 1; }
  for (const i of regions[r]) if (same[i.excerpt] > 2) i.excerpt = ''; // the same text on many videos describes the show, not the story
  await addPhotos(regions[r], prev.regions?.[r] || [], report);
  await sharpen(regions[r], prev.regions?.[r] || [], report);
  await addLengths(regions[r], prev.regions?.[r] || [], report);
  report.push(`${r}: ${regions[r].filter(i => i.img || i.yt).length} of ${regions[r].length} stories have a picture`);
}
const [fuel, nba] = await Promise.all([
  side('Fuel prices', readFuel, prev.fuel, 7, report),
  side('NBA', readNba, prev.nba, 2, report),
]);
const now = new Date().toISOString();
await fs.mkdir(ROOT + 'data', { recursive: true });
await fs.writeFile(ROOT + 'data/news.json', JSON.stringify({ updated: now, next: nextRun(), regions, fuel, nba }));
await fs.writeFile(ROOT + 'data/status.json', JSON.stringify({ updated: now, next: nextRun() }));

// ---- Movies (optional): with a free TMDB key (repo secret TMDB_KEY) the lists get real posters,
// trailers and cast. Without a key, data/movies.json is left as curated. ----
async function updateMovies() {
  const key = process.env.TMDB_KEY; if (!key) { console.log('Movies: no TMDB_KEY, keeping data/movies.json'); return; }
  const file = ROOT + 'data/movies.json', cur = JSON.parse(await fs.readFile(file, 'utf8'));
  const api = (p, q = '') => get(`https://api.themoviedb.org/3${p}?api_key=${key}&language=en-US${q}`, true);
  const norm = t => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const old = new Map(cur.movies.map(m => [norm(m.title), m]));
  const today = new Date().toISOString().slice(0, 10), seen = new Set(), out = [];
  const [np, up] = await Promise.all([api('/movie/now_playing', '&region=PH'), api('/movie/upcoming', '&region=PH')]);
  for (const [list, status] of [[np.results, 'now'], [up.results, 'soon']]) {
    for (const r of list.slice(0, 16)) {
      if (seen.has(norm(r.title)) || (status === 'soon' && r.release_date < today)) continue;
      seen.add(norm(r.title));
      const d = await api('/movie/' + r.id, '&append_to_response=videos,credits'), o = old.get(norm(r.title)) || {};
      const vids = (d.videos?.results || []).filter(v => v.site === 'YouTube' && v.type === 'Trailer');
      out.push({ id: o.id || 'tmdb-' + r.id, title: r.title, genre: (d.genres || []).map(g => g.name).slice(0, 2).join(' · ') || o.genre || '',
        overview: d.overview || o.overview || '', cast: (d.credits?.cast || []).slice(0, 4).map(c => c.name).join(', ') || o.cast || '',
        status, date: status === 'soon' ? r.release_date : null, poster: d.poster_path ? 'https://image.tmdb.org/t/p/w500' + d.poster_path : o.poster || '',
        trailer: (vids.find(v => v.official) || vids[0])?.key || o.trailer || '' });
    }
  }
  // Curated films TMDB does not list (for example festival entries) stay while they are still to come.
  for (const m of cur.movies) if (!seen.has(norm(m.title)) && m.status === 'soon' && m.date >= today) out.push(m);
  if (out.length) await fs.writeFile(file, JSON.stringify({ updated: new Date().toISOString(), source: 'TMDB and GMA News listings. This product uses the TMDB API but is not endorsed or certified by TMDB.', movies: out }, null, 1));
  console.log('Movies: ' + out.length);
}
try { await updateMovies(); } catch (e) { console.log('Movies FAIL: ' + e.message); }

// ---- Studio trailers from YouTube channels (sources.json "trailers"). No key needed: each channel's
// public feed is read; the channel id is found from its handle page and remembered in data/trailers.json. ----
// Old films, re-releases, roundups, sports and library clips are not new trailers.
function trailerOk(t) {
  const y = (t.title.match(/\((19|20)(\d\d)\)/) || [])[0]; if (y && +y.slice(1, 5) < new Date().getFullYear()) return false;
  if (/new trailers this week|roundup|compilation|week \d+|anniversary|re-?release|rewind|\bnfl\b|gameday|reaction|ranking|breakdown|review/i.test(t.title)) return false;
  if (/pixar|marvel|lucasfilm|star wars|dc\b|disney|20th century|walt disney/i.test(t.channel) && /\bclip\b/i.test(t.title)) return false;
  return true;
}
// First readable paragraph of a YouTube description: no links, hashtags or credits lines, at most 260 characters.
const blurb = d => { const p = d.split(/\n+/).map(x => x.replace(/https?:\S+|#\S+/g, '').replace(/\s+/g, ' ').trim()).find(x => x.length > 50 && !/^(subscribe|follow|watch|sign up|available|rated|directed|starring|cast|stream|only in|in theaters|get tickets|tickets|buy|pre-?order)\b/i.test(x)) || ''; return p.length > 260 ? p.slice(0, 257).replace(/\s+\S*$/, '') + '…' : p; };
async function updateTrailers() {
  const list = src.trailers || []; if (!list.length) return;
  const file = ROOT + 'data/trailers.json'; let old = {}; try { old = JSON.parse(await fs.readFile(file, 'utf8')); } catch {}
  const ids = { ...(old.channels || {}) }, out = [], log = [];
  await Promise.all(list.map(async c => {
    try {
      if (!ids[c.handle]) {
        const html = await get('https://www.youtube.com/@' + c.handle, false, { 'accept-language': 'en-US' });
        const m = html.match(/feeds\/videos\.xml\?channel_id=(UC[\w-]{22})/) || html.match(/"channelId":"(UC[\w-]{22})"/);
        if (!m) throw new Error('no channel id'); ids[c.handle] = m[1];
      }
      const xml = await get('https://www.youtube.com/feeds/videos.xml?channel_id=' + ids[c.handle]);
      for (const b of xml.match(/<entry\b[\s\S]*?<\/entry>/gi) || []) {
        const title = strip(tag(b, 'title')), yt = tag(b, 'yt:videoId'), time = Date.parse(tag(b, 'published'));
        if (yt && trailerOk({ title, channel: c.name }) && /trailer|teaser|official clip/i.test(title) && !/reaction|breakdown|review/i.test(title) && Date.now() - time < 120 * 864e5)
          out.push({ yt, title, channel: c.name, time: new Date(time).toISOString(), views: +attr(b, 'media:statistics', 'views') || 0, desc: blurb(tag(b, 'media:description')) });
      }
      log.push('ok ' + c.name);
    } catch (e) { log.push(`FAIL ${c.name}: ${e.message}`); }
  }));
  console.log('Trailers: ' + log.join('; '));
  if (!out.length) return; // keep the last good list
  out.push(...(old.trailers || []).filter(trailerOk).filter(t => Date.now() - Date.parse(t.time) < 120 * 864e5)); // keep earlier ones so the list grows
  const seen = new Set(), trailers = out.sort((a, b) => Date.parse(b.time) - Date.parse(a.time)).filter(t => !seen.has(t.yt) && seen.add(t.yt)).slice(0, 150);
  await fs.writeFile(file, JSON.stringify({ updated: new Date().toISOString(), channels: ids, trailers }));
}
try { await updateTrailers(); } catch (e) { console.log('Trailers FAIL: ' + e.message); }

// ---- What's new on Netflix: titles and posters. With a free TMDB key (repo secret TMDB_KEY) this lists what
// is streaming on Netflix in the Philippines and came out in the last 60 days. Without a key the app falls back to
// Netflix's own YouTube trailers. ----
async function updateNetflix() {
  const key = process.env.TMDB_KEY; if (!key) { console.log('Netflix: no TMDB_KEY, app uses Netflix trailers'); return; }
  const day = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  const q = (kind, gte, lte, sort) => get(`https://api.themoviedb.org/3/discover/${kind}?api_key=${key}&language=en-US&watch_region=PH&with_watch_providers=8&with_watch_monetization_types=flatrate&sort_by=${sort}&${kind === 'movie' ? 'primary_release_date' : 'first_air_date'}.gte=${gte}&${kind === 'movie' ? 'primary_release_date' : 'first_air_date'}.lte=${lte}`, true);
  const [m, t] = await Promise.all([q('movie', day(60), day(0), 'popularity.desc'), q('tv', day(60), day(0), 'popularity.desc')]);
  const items = [...m.results.slice(0, 14).map(r => ({ id: 'm' + r.id, title: r.title, date: r.release_date, type: 'Movie', poster: r.poster_path })),
    ...t.results.slice(0, 14).map(r => ({ id: 't' + r.id, title: r.name, date: r.first_air_date, type: 'Series', poster: r.poster_path }))]
    .filter(i => i.poster && i.title).map(i => ({ ...i, poster: 'https://image.tmdb.org/t/p/w342' + i.poster }))
    .sort((a, b) => b.date.localeCompare(a.date));
  if (!items.length) return;
  await fs.writeFile(ROOT + 'data/netflix.json', JSON.stringify({ updated: new Date().toISOString(), source: 'TMDB. This product uses the TMDB API but is not endorsed or certified by TMDB.', items }));
  console.log('Netflix: ' + items.length);
}
try { await updateNetflix(); } catch (e) { console.log('Netflix FAIL: ' + e.message); }

// ---- Steam sales (store prices for the chosen country) ----
const cc = src.steam?.country || 'ph';
try {
  const fc = await get(`https://store.steampowered.com/api/featuredcategories?cc=${cc}&l=english`, true);
  const pool = new Map();
  for (const k of ['specials', 'top_sellers', 'new_releases']) for (const g of fc[k]?.items || []) if (g.discounted && g.discount_percent > 0) pool.set(g.id, g);
  let wish = new Set();
  if (src.steam?.steamId) {
    try {
      const w = await get(`https://api.steampowered.com/IWishlistService/GetWishlist/v1/?steamid=${src.steam.steamId}`, true);
      wish = new Set((w.response?.items || []).map(i => i.appid));
      const ids = [...wish].slice(0, 100);
      for (let i = 0; i < ids.length; i += 1) {
        try {
          const d = await get(`https://store.steampowered.com/api/appdetails?appids=${ids[i]}&cc=${cc}&filters=basic,price_overview`, true);
          const a = d[ids[i]]?.data; const p = a?.price_overview;
          if (p && p.discount_percent > 0) pool.set(ids[i], { id: ids[i], name: a.name, discount_percent: p.discount_percent, original_price: p.initial, final_price: p.final, currency: p.currency, large_capsule_image: a.header_image, type: 0 });
        } catch {}
        await new Promise(r => setTimeout(r, 400));
      }
    } catch (e) { report.push('FAIL Steam wishlist: ' + e.message); }
  }
  const games = [...pool.values()].map(g => ({
    id: g.id, name: g.name, pct: g.discount_percent, was: g.original_price / 100, now: g.final_price / 100,
    currency: g.currency || 'PHP', img: g.large_capsule_image || g.header_image || '',
    ends: g.discount_expiration ? new Date(g.discount_expiration * 1000).toISOString() : '',
    link: `https://store.steampowered.com/${g.type === 1 ? 'sub' : 'app'}/${g.id}/`, wish: wish.has(g.id), lowest: false,
  }));
  // Optional: IsThereAnyDeal key (repo secret ITAD_KEY) marks "lowest price ever"
  const key = process.env.ITAD_KEY;
  if (key && games.length) {
    try {
      const look = await fetch(`https://api.isthereanydeal.com/lookup/id/shop/61/v1?key=${key}`, { method: 'POST', body: JSON.stringify(games.map(g => 'app/' + g.id)) }).then(r => r.json());
      const ids = Object.values(look).filter(Boolean);
      const lows = await fetch(`https://api.isthereanydeal.com/games/historylow/v1?key=${key}&country=${cc.toUpperCase()}`, { method: 'POST', body: JSON.stringify(ids) }).then(r => r.json());
      const lowBy = new Map(lows.map(l => [l.id, l.low?.price?.amount]));
      for (const g of games) { const id = look['app/' + g.id]; const low = lowBy.get(id); if (low != null && g.now <= low + 0.01) g.lowest = true; }
    } catch (e) { report.push('FAIL IsThereAnyDeal: ' + e.message); }
  }
  games.sort((a, b) => b.pct - a.pct);
  await fs.writeFile(ROOT + 'data/steam.json', JSON.stringify({ updated: now, country: cc, games }));
  report.push(`ok   Steam: ${games.length} games on sale`);
} catch (e) { report.push('FAIL Steam: ' + e.message); }



console.log(report.join('\n'));
