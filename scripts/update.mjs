// Wired updater: reads sources.json, fetches every feed and Steam sales,
// writes data/news.json and data/steam.json. Runs on GitHub Actions 4x a day.
import fs from 'node:fs/promises';

const ROOT = new URL('..', import.meta.url).pathname;
const src = JSON.parse(await fs.readFile(ROOT + 'sources.json', 'utf8'));
const UA = 'Mozilla/5.0 (compatible; WiredReader/1.0; personal news reader)';
const MAX_AGE_H = 48, PER_REGION = 160;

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
  const y = ent(x).match(/youtube(?:-nocookie)?\.com\/(?:embed\/|watch\?v=)([\w-]{11})|youtu\.be\/([\w-]{11})/);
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
      id: (link || title).replace(/[?#].*$/, ''), title, link, region,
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
for (const region of ['PH', 'US', 'World', 'Gaming']) {
  const all = [];
  await Promise.all((src[region] || []).map(async s => {
    try { const r = await readFeed(s, region); all.push(...r); report.push(`ok   ${region} ${s.name}: ${r.length}`); }
    catch (e) { report.push(`FAIL ${region} ${s.name}: ${e.message}`); }
  }));
  regions[region] = merge(all).map(i => ({ ...i, isNew: prev.updated ? !seen.has(i.id) : false }));
}
// keep old items if a whole region failed this time
for (const r in regions) if (!regions[r].length && prev.regions?.[r]) regions[r] = prev.regions[r].map(i => ({ ...i, isNew: false }));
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

// ---- Movies in PH cinemas (TMDB; repo secret TMDB_KEY) ----
const tk = process.env.TMDB_KEY;
if (tk) {
  try {
    const bearer = tk.length > 40;
    const tm = (path, q = '') => get(`https://api.themoviedb.org/3${path}?language=en-US${q}${bearer ? '' : '&api_key=' + tk}`, true, bearer ? { authorization: 'Bearer ' + tk } : {});
    const genres = new Map(((await tm('/genre/movie/list')).genres || []).map(g => [g.id, g.name]));
    const pull = async (kind, pages) => { const out = []; for (let p = 1; p <= pages; p++) { const r = await tm('/movie/' + kind, `&region=PH&page=${p}`); out.push(...(r.results || [])); if (p >= (r.total_pages || 1)) break; } return out; };
    const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
    const seenM = new Set();
    async function detail(m) {
      const d = await tm('/movie/' + m.id, '&append_to_response=release_dates');
      const ph = (d.release_dates?.results || []).find(r => r.iso_3166_1 === 'PH');
      const th = (ph?.release_dates || []).filter(r => r.type === 3 || r.type === 2).sort((a, b) => a.release_date.localeCompare(b.release_date))[0];
      return {
        id: m.id, title: d.title || m.title, poster: d.poster_path ? 'https://image.tmdb.org/t/p/w342' + d.poster_path : '',
        date: (th?.release_date || m.release_date || '').slice(0, 10), rating: Math.round((d.vote_average || 0) * 10) / 10, votes: d.vote_count || 0,
        cert: (ph?.release_dates || []).map(r => r.certification).find(Boolean) || '', runtime: d.runtime || 0,
        genre: (d.genres || []).slice(0, 2).map(g => g.name).join(', ') || (m.genre_ids || []).map(g => genres.get(g)).filter(Boolean).slice(0, 2).join(', '),
        overview: (d.overview || '').slice(0, 300), link: `https://www.themoviedb.org/movie/${m.id}`, lang: d.original_language,
      };
    }
    const nowList = [], soonList = [];
    for (const m of (await pull('now_playing', 3))) { if (seenM.has(m.id)) continue; seenM.add(m.id); try { nowList.push(await detail(m)); } catch {} }
    for (const m of (await pull('upcoming', 4))) { if (seenM.has(m.id)) continue; seenM.add(m.id); try { const x = await detail(m); if (x.date >= today) soonList.push(x); } catch {} }
    nowList.sort((a, b) => b.date.localeCompare(a.date));
    soonList.sort((a, b) => a.date.localeCompare(b.date));
    await fs.writeFile(ROOT + 'data/movies.json', JSON.stringify({ updated: now, now: nowList, soon: soonList }));
    report.push(`ok   Movies: ${nowList.length} now showing, ${soonList.length} coming soon`);
  } catch (e) { report.push('FAIL Movies: ' + e.message); }
} else report.push('skip Movies: add a TMDB_KEY repo secret to turn it on');

console.log(report.join('\n'));
