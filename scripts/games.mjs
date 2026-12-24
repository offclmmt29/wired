// Wired Games tab updater: reads official Steam store data for the Philippines (prices in pesos only)
// and writes data/games-steam.json (lists and card data) and data/games/<appid>.json (pop-up details).
// Nothing is made up: a price, discount, rating, player count or date is shown only if Steam returned it.
import fs from 'node:fs/promises';

const UA = 'Mozilla/5.0 (compatible; WiredReader/1.0; personal game deals reader)';
const STORE = 'https://store.steampowered.com', API = 'https://api.steampowered.com';
const ASSETS = 'https://shared.akamai.steamstatic.com/store_item_assets/', VIDEO = 'https://video.akamai.steamstatic.com/store_trailers/';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const KEEP_DAYS = 14; // details of a game that left every list stay this long, so saved games still open

// The five genre sections: Steam tag ids.
const GENRES = [['Open World', 1695], ['Crime', 4064], ['Action', 19], ['Story Rich', 1742], ['RPG', 122]];
const SPECIAL = new Map([[1695, 'Open World'], [4064, 'Crime'], [1742, 'Story Rich'], [122, 'RPG'], [19, 'Action']]);
const FALLBACK = new Set(['Adventure', 'Strategy', 'Simulation', 'Racing', 'Survival', 'Shooter', 'FPS', 'Horror', 'Puzzle', 'Sports', 'Fighting', 'Platformer', 'Casual', 'Indie', 'Co-op', 'Multiplayer', 'Sandbox', 'Roguelike', 'Sci-fi', 'Fantasy', 'Rogue-like', 'Card Game', 'City Builder', 'Management']);

async function http(url, json = true, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'en-US' }, signal: AbortSignal.timeout(30000), redirect: 'manual' });
      if (r.status === 429 || r.status >= 500) { await sleep(3000 * (i + 1)); continue; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return json ? r.json() : r.text();
    } catch (e) { if (i === tries - 1) throw e; await sleep(1500 * (i + 1)); }
  }
}

// Ordered app ids from the store search (PH prices). `price` rows carry the final price in centavos.
async function search(params, want) {
  const out = [];
  for (let start = 0; out.length < want && start < 1000; start += 100) {
    const d = await http(`${STORE}/search/results/?${params}&category1=998&cc=ph&l=en&infinite=1&start=${start}&count=100`);
    const rows = String(d.results_html || '').split('<a href=').slice(1);
    if (!rows.length) break;
    for (const r of rows) {
      const id = +(r.match(/data-ds-appid="(\d+)"/) || [])[1];
      if (!id) continue;
      const p = (r.match(/data-price-final="(\d+)"/) || [])[1];
      out.push({ id, price: p == null ? null : +p });
    }
    await sleep(500);
  }
  const seen = new Set();
  return out.filter(x => !seen.has(x.id) && seen.add(x.id));
}

const OPTS = { include_basic_info: true, include_all_purchase_options: true, include_release: true, include_reviews: true, include_assets: true, include_screenshots: true, include_trailers: true, include_tag_count: 20 };
async function items(ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 40) {
    const input = { ids: ids.slice(i, i + 40).map(appid => ({ appid })), context: { language: 'english', country_code: 'PH', steam_realm: 1 }, data_request: OPTS };
    const d = await http(`${API}/IStoreBrowseService/GetItems/v1?input_json=${encodeURIComponent(JSON.stringify(input))}`);
    for (const x of d.response?.store_items || []) if (x.success === 1 && x.visible !== false) out.set(x.appid || x.id, x);
    await sleep(400);
  }
  return out;
}

const asset = (x, file) => x.assets?.asset_url_format && file ? ASSETS + x.assets.asset_url_format.replace('${FILENAME}', file) : '';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Exact date = Confirmed. Month, quarter, year or text = Estimated, shown the way Steam gives it.
function release(x) {
  const r = x.release || {}, ts = r.steam_release_date, disp = r.coming_soon_display || '';
  if (!r.is_coming_soon) return null;
  if (disp === 'date_full' && ts) return { ts, exact: 1 };
  const d = ts ? new Date(ts * 1000) : null, y = d?.getUTCFullYear();
  if (disp === 'date_quarter' && d) return { ts, exact: 0, msg: `Q${Math.floor(d.getUTCMonth() / 3) + 1} ${y}` };
  if (disp === 'date_month' && d) return { ts, exact: 0, msg: `${MONTHS[d.getUTCMonth()]} ${y}` };
  if (disp === 'date_year' && d) return { ts, exact: 0, msg: String(y) };
  return { ts: 0, exact: 0, msg: r.custom_release_date_message && r.custom_release_date_message.length < 28 ? r.custom_release_date_message : 'Coming soon' };
}

function card(x, tagName) {
  const po = x.best_purchase_option, bi = x.basic_info || {};
  const a = { n: x.name, t: x.type, c: asset(x, x.assets?.main_capsule), h: asset(x, x.assets?.header) };
  if (x.is_free) a.f = 1;
  else if (po && po.final_price_in_cents != null) {
    if (!String(po.formatted_final_price || '').includes('₱')) a.skip = 'not pesos';
    else {
      a.p = +po.final_price_in_cents;
      if (po.discount_pct > 0) { a.o = +po.original_price_in_cents; a.d = po.discount_pct; const e = po.active_discounts?.map(z => z.discount_end_date).filter(Boolean).sort((p, q) => p - q)[0]; if (e) a.e = e; }
    }
  }
  const rv = x.reviews?.summary_filtered;
  if (rv?.review_count > 0) a.r = [rv.review_score_label, rv.review_count, rv.percent_positive];
  const rl = release(x); if (rl) a.rl = rl; else if (x.release?.steam_release_date) a.rd = x.release.steam_release_date;
  const names = (x.tags || []).map(t => tagName.get(t.tagid)).filter(Boolean), tids = (x.tags || []).map(t => t.tagid);
  const special = tids.filter(t => SPECIAL.has(t)).map(t => SPECIAL.get(t));
  a.g = [...special, ...names.filter(n => FALLBACK.has(n) && !special.includes(n))].slice(0, 4);
  a.dev = (bi.developers || []).map(d => d.name).slice(0, 2);
  return a;
}

function details(x, a, tagName, old) {
  const bi = x.basic_info || {};
  const trailers = (x.trailers?.highlights || []).slice(0, 4).map(t => {
    const hls = t.adaptive_trailers?.find(z => z.encoding === 'hls_h264')?.cdn_path;
    const mp4 = t.microtrailer?.find(z => z.type === 'video/mp4')?.filename;
    return { n: t.trailer_name || '', poster: t.screenshot_full ? ASSETS + 'steam/apps/' + t.screenshot_full : '', thumb: t.screenshot_small ? ASSETS + 'steam/apps/' + t.screenshot_small : '', hls: hls ? VIDEO + hls : '', mp4: mp4 ? VIDEO + mp4 : '' };
  }).filter(t => t.hls || t.mp4);
  const shots = (x.screenshots?.all_ages_screenshots || []).slice(0, 10).map(s => ASSETS + s.filename.replace(/\?t=\d+$/, ''));
  const rl = x.release?.steam_release_date;
  return {
    id: x.appid || x.id, n: x.name, desc: bi.short_description || '', cover: a.h || a.c, trailers, shots,
    dev: (bi.developers || []).map(d => d.name), pub: (bi.publishers || []).map(d => d.name),
    tags: (x.tags || []).map(t => tagName.get(t.tagid)).filter(Boolean).slice(0, 12),
    genres: a.g, rel: a.rl ? (a.rl.exact ? a.rl.ts : a.rl.msg) : rl || 0, relExact: a.rl ? a.rl.exact : 1,
    all: a.r || null, eng: (x.reviews?.summary_language_specific?.review_count > 0 ? [x.reviews.summary_language_specific.review_score_label, x.reviews.summary_language_specific.review_count] : null),
    recent: old?.recent, recentAt: old?.recentAt,
  };
}

// "Recent Reviews" is only on Steam's hover card (and only when a game has enough recent reviews).
async function recentReviews(id) {
  const h = await http(`${STORE}/apphoverpublic/${id}?l=en&cc=ph`, false);
  for (const b of h.split('hover_review_summary').slice(1)) {
    const t = (b.match(/class="title">\s*([^<]*?)\s*</) || [])[1] || '';
    if (!/^recent/i.test(t)) continue;
    const label = (b.match(/game_review_summary[^>]*>([^<]+)</) || [])[1], n = (b.match(/\(([\d,]+) reviews\)/) || [])[1];
    if (label && n) return [label.trim(), +n.replace(/,/g, '')];
  }
  return null;
}

export async function updateGames(ROOT, opts = {}) {
  const log = [], out = opts.out || ROOT + 'data/';
  await fs.mkdir(out + 'games', { recursive: true });
  const file = out + 'games-steam.json';
  let old = {}; try { old = JSON.parse(await fs.readFile(file, 'utf8')); } catch {}
  const tagList = await http(`${API}/IStoreService/GetTagList/v1/?language=english`);
  const tagName = new Map((tagList.response?.tags || []).map(t => [t.tagid, t.name]));
  if (tagName.size < 50) throw new Error('Steam tag list missing');

  // ---- 1. Lists, in Steam's own order ----
  const L = {};
  L.sale = (await search('specials=1&filter=topsellers', 150)).map(x => x.id);
  L.soon = (await search('filter=popularcomingsoon', 72)).map(x => x.id);
  const mp = await http(`${API}/ISteamChartsService/GetMostPlayedGames/v1/`);
  const top = (mp.response?.ranks || []).slice(0, 70).map(r => r.appid);
  const players = {};
  for (const id of top) {
    try { const d = await http(`${API}/ISteamUserStats/GetNumberOfCurrentPlayers/v1/?appid=${id}`); if (d.response?.result === 1) players[id] = d.response.player_count; } catch {}
    await sleep(120);
  }
  const band = async (max, min) => (await search(`filter=topsellers&maxprice=${max}`, 400)).filter(x => x.price != null && x.price >= min * 100 && x.price < (max + 1) * 100).map(x => x.id);
  L.u400 = await band(399, 1); L.u800 = await band(799, 400); L.u1000 = await band(999, 800);
  const genres = {};
  for (const [g, tid] of GENRES) { genres[g] = (await search(`filter=topsellers&tags=${tid}`, 72)).map(x => x.id); }
  log.push(`lists: sale ${L.sale.length}, soon ${L.soon.length}, popular ${Object.keys(players).length}, bands ${L.u400.length}/${L.u800.length}/${L.u1000.length}, genres ${Object.values(genres).map(a => a.length).join('/')}`);

  // ---- 2. Facts for every game on a list (and recently listed ones, for saved games) ----
  const today = Math.floor(Date.now() / 864e5), seen = { ...(old.seen || {}) };
  const listed = new Set([...L.sale, ...L.soon, ...Object.keys(players).map(Number), ...L.u400, ...L.u800, ...L.u1000, ...Object.values(genres).flat()]);
  for (const id of listed) seen[id] = today;
  for (const id in seen) if (today - seen[id] > KEEP_DAYS) delete seen[id];
  const xs = await items([...new Set([...listed, ...Object.keys(seen).map(Number)])]);
  const apps = {}, det = {};
  for (const [id, x] of xs) {
    if (x.type !== 0) continue; // games only (no DLC, soundtracks or tools)
    const a = card(x, tagName); if (a.skip) continue;
    apps[id] = a; det[id] = x;
  }
  const keep = ids => ids.filter(id => apps[id]);
  // ---- 3. Section rules ----
  const price = id => apps[id].p;
  const sale = keep(L.sale).filter(id => apps[id].d > 0 && price(id) > 0).sort((a, b) => apps[b].d - apps[a].d);
  const exp = id => !apps[id].e || apps[id].e * 1000 > Date.now(); // an ended sale is never shown
  const secs = {
    sale: sale.filter(exp),
    soon: keep(L.soon).filter(id => apps[id].rl),
    popular: Object.keys(players).map(Number).filter(id => apps[id] && !apps[id].rl).sort((a, b) => players[b] - players[a]).slice(0, 48),
    u400: keep(L.u400).filter(id => price(id) > 0 && price(id) < 40000),
    u800: keep(L.u800).filter(id => price(id) >= 40000 && price(id) < 80000),
    u1000: keep(L.u1000).filter(id => price(id) >= 80000 && price(id) < 100000),
  };
  const gen = {}; for (const [g] of GENRES) gen[g] = keep(genres[g]);
  for (const k in secs) if (k !== 'popular') secs[k] = secs[k].slice(0, k === 'sale' ? 120 : 60);
  for (const g in gen) gen[g] = gen[g].slice(0, 60);
  const hero = secs.sale.slice().sort((a, b) => L.sale.indexOf(a) - L.sale.indexOf(b)).filter(id => apps[id].d >= 25).slice(0, 5);
  for (const id of hero) { // the carousel slides need a wide picture and the store's short description
    const x = det[id], first = x.screenshots?.all_ages_screenshots?.[0]?.filename;
    apps[id].ds = (x.basic_info?.short_description || '').slice(0, 260);
    apps[id].hi = asset(x, x.assets?.library_hero_2x || x.assets?.library_hero) || (first ? ASSETS + first.replace(/\?t=\d+$/, '') : '');
  }

  // ---- 4. Pop-up details (one small file per game) ----
  let hov = 0, wrote = 0;
  for (const id of new Set([...Object.keys(apps)])) {
    const f = `${out}games/${id}.json`; let prev = null; try { prev = JSON.parse(await fs.readFile(f, 'utf8')); } catch {}
    const d = details(det[id], apps[id], tagName, prev);
    const live = listed.has(+id) && hov < 120 && !apps[id].rl && (!prev?.recentAt || today - prev.recentAt > 3);
    if (live) { try { d.recent = await recentReviews(id); d.recentAt = today; hov++; } catch { /* keep the older one */ } await sleep(250); }
    if (!d.recent) delete d.recent;
    const s = JSON.stringify(d);
    if (!prev || JSON.stringify(prev) !== s) { await fs.writeFile(f, s); wrote++; }
  }
  for (const f of await fs.readdir(out + 'games')) { const id = +f.replace('.json', ''); if (!apps[id]) await fs.rm(out + 'games/' + f); }
  log.push(`details: ${Object.keys(apps).length} games, ${wrote} files changed, ${hov} recent-review lookups`);

  // ---- 5. Sales calendar (name and end time only when known) ----
  const sales = await currentSale(secs.sale.map(id => apps[id]), opts.sales);
  log.push('sale: ' + (sales[0] ? `${sales[0].name}${sales[0].ends ? ', ends ' + sales[0].ends : ', no end date'}` : 'none'));
  const cors = opts.probe ? await probeVideo(Object.values(apps).length ? det[Object.keys(apps)[0]] : null) : '';
  if (cors) log.push(cors);
  // never replace a good file with an empty one
  if (!secs.sale.length && !secs.soon.length && old.apps) throw new Error('Steam returned nothing usable; kept the last good data');
  for (const id in apps) delete apps[id].t;
  const prune = Object.fromEntries(Object.entries(apps).filter(([id]) => listed.has(+id) || seen[id]));
  await fs.writeFile(file, JSON.stringify({ updated: new Date().toISOString(), sales, hero, sections: secs, genres: gen, players, apps: prune, seen }));
  return log.join('; ');
}

// The big seasonal sale comes from Steam's own home page (it says "The Steam Winter Sale is on now").
// The end time is the one Steam gives most of the discounted games; with no clear answer, no date is shown.
async function currentSale(sold, manual = []) {
  try {
    const h = await http(`${STORE}/?cc=ph&l=english`, false);
    if (/bIsSeasonalSale:\s*1/.test(h)) {
      const m = h.match(/The (Steam [^<>"]{3,40}? Sale) is on now/i);
      if (m) {
        const n = {}; for (const a of sold) if (a.e) n[a.e] = (n[a.e] || 0) + 1;
        const [e, c] = Object.entries(n).sort((x, y) => y[1] - x[1])[0] || [];
        const img = (h.match(/https:\/\/shared\.[a-z]+\.steamstatic\.com\/store_item_assets\/steam\/clusters\/seasonalsales\/[\w\/]+\/page_bg_english\.webp\?t=\d+/) || [''])[0];
        return [{ name: m[1], url: STORE + '/', img, ends: e && c >= sold.length * 0.4 ? new Date(e * 1000).toISOString() : null }];
      }
    }
    return []; // no major sale on Steam's home page right now
  } catch { return manual.filter(x => !x.ends || Date.parse(x.ends) > Date.now()); }
}

// Can a browser on the app's own site play Steam's trailer? Logged only, so a failure is easy to spot.
async function probeVideo(x) {
  try {
    const t = x?.trailers?.highlights?.[0]?.adaptive_trailers?.find(z => z.encoding === 'hls_h264')?.cdn_path; if (!t) return 'video probe: no trailer';
    const r = await fetch(VIDEO + t, { headers: { origin: 'https://offclmmt29.github.io', 'user-agent': UA } });
    return `video probe: HTTP ${r.status}, allow-origin ${r.headers.get('access-control-allow-origin') || 'none'}`;
  } catch (e) { return 'video probe failed: ' + e.message; }
}

// Test run: node scripts/games.mjs [output folder]
if (process.argv[1]?.endsWith('games.mjs')) {
  const ROOT = new URL('..', import.meta.url).pathname, src = JSON.parse(await fs.readFile(ROOT + 'sources.json', 'utf8'));
  console.log(await updateGames(ROOT, { out: process.argv[2] ? process.argv[2].replace(/\/?$/, '/') : undefined, sales: src.steamSales, probe: true }));
}
