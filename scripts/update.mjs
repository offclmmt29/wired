// Wired updater: reads sources.json, fetches every feed and Steam sales,
// writes data/news.json and data/steam.json. Runs on GitHub Actions 4x a day.
import fs from 'node:fs/promises';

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
      excerpt: excerpt(strip(desc), title), time: new Date(when).toISOString(), ...m,
    };
  }).filter(i => i.title && i.link.startsWith('https://') && now - Date.parse(i.time) < MAX_AGE_H * 3600e3);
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

// Manila schedule: 0, 6, 12, 18 h (UTC+8)
function nextRun(d = new Date()) {
  const m = new Date(d.getTime() + 8 * 3600e3); const h = m.getUTCHours();
  const nh = [6, 12, 18, 24].find(x => x > h);
  m.setUTCHours(nh, 0, 0, 0); return new Date(m.getTime() - 8 * 3600e3).toISOString();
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
  await addPhotos(regions[r], prev.regions?.[r] || [], report);
  report.push(`${r}: ${regions[r].filter(i => i.img || i.yt).length} of ${regions[r].length} stories have a picture`);
}
const now = new Date().toISOString();
await fs.mkdir(ROOT + 'data', { recursive: true });
await fs.writeFile(ROOT + 'data/news.json', JSON.stringify({ updated: now, next: nextRun(), regions }));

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
