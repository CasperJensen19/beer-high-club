// Beer-high club: collect airports where you've had a beer, and compare with friends.
// Two modes:
//  - local: config.js empty, everything saved in this browser (IndexedDB, localStorage fallback)
//  - cloud: config.js has a Supabase URL + key; sign in by email link, data and photos in Supabase
{
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const CFG = window.BHC_CONFIG || {};
const CLOUD = !!(CFG.supabaseUrl && CFG.supabaseKey);
const SUPABASE_JS = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/dist/umd/supabase.js';
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

// ---------- Airports ----------
// AIRPORTS rows: [iata, name, city, countryCode, lat, lon]
const AP = window.AIRPORTS || [];
const byIata = new Map(AP.map(a => [a[0], a]));
let regionName = c => c;
try { const dn = new Intl.DisplayNames(['en'], {type: 'region'}); regionName = c => { try { return dn.of(c) || c; } catch { return c; } }; } catch {}
const index = AP.map(a => ({a, iata: a[0].toLowerCase(), name: a[1].toLowerCase(), city: a[2].toLowerCase(), country: regionName(a[3]).toLowerCase()}));
const big = n => /international|intl/i.test(n) ? 0 : 1;

function searchAirports(q) {
  q = q.trim().toLowerCase();
  if (!q) return [];
  const out = [];
  for (const r of index) {
    let s = 99;
    if (r.iata === q) s = 0;
    else if (r.city === q) s = 1;
    else if (r.city.startsWith(q)) s = 2;
    else if (q.length < 4 && r.iata.startsWith(q)) s = 3;
    else if (r.name.startsWith(q) || r.name.includes(' ' + q)) s = 4;
    else if (r.country.startsWith(q)) s = 6;
    else if (r.name.includes(q) || r.city.includes(q)) s = 5;
    if (s < 99) out.push([s + big(r.a[1]) * 0.5, r.a]);
  }
  return out.sort((x, y) => x[0] - y[0] || x[1][1].localeCompare(y[1][1])).slice(0, 8).map(x => x[1]);
}
const apOf = e => byIata.get(e.iata) || [e.iata, e.apName || e.iata, e.apCity || '', e.apCountry || '', e.lat || 0, e.lon || 0];

// ---------- Local storage (this browser) ----------
const local = (() => {
  const KEY = 'bhc.entries.v1';
  let dbp;
  try {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('beer-high-club', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('entries', {keyPath: 'id'});
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  } catch { dbp = Promise.reject(new Error('no idb')); }
  dbp.catch(() => {});
  const tx = async (mode, fn) => {
    const db = await dbp;
    return new Promise((res, rej) => {
      const t = db.transaction('entries', mode), s = t.objectStore('entries');
      const r = fn(s);
      t.oncomplete = () => res(r && r.result);
      t.onerror = () => rej(t.error);
    });
  };
  const ls = {
    all: () => { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } },
    save: list => { try { localStorage.setItem(KEY, JSON.stringify(list)); return true; } catch { return false; } }
  };
  let mode = 'idb';
  return {
    get mode() { return mode; },
    async all() {
      try { return await tx('readonly', s => s.getAll()); }
      catch { mode = 'ls'; return ls.all(); }
    },
    async put(e) {
      if (mode === 'idb') { try { await tx('readwrite', s => s.put(e)); return e; } catch { mode = 'ls'; } }
      const l = ls.all().filter(x => x.id !== e.id); l.push(e);
      if (!ls.save(l)) throw new Error('Could not save. Storage may be full or blocked.');
      return e;
    },
    async del(id) {
      if (mode === 'idb') { try { await tx('readwrite', s => s.delete(id)); return; } catch { mode = 'ls'; } }
      ls.save(ls.all().filter(x => x.id !== id));
    }
  };
})();

// ---------- Cloud (Supabase) ----------
let sb = null;        // supabase client
let uid = null;       // signed-in user id
const urlCache = new Map(); // photo_path -> signed url

const fromRow = r => ({
  id: r.id, user: r.user_id, created: Date.parse(r.created_at) || 0, iata: r.iata,
  apName: r.airport_name, apCity: r.city, apCountry: r.country, lat: r.lat, lon: r.lon,
  beer: r.beer, rating: r.rating, date: r.drank_on, price: r.price || '', volumeMl: r.volume_ml ?? null, note: r.note || '',
  photoPath: r.photo_path || null, photo: r.photo_path ? urlCache.get(r.photo_path) || null : null,
  verified: !!r.verified, distanceKm: r.distance_km ?? null
});
const toRow = e => ({
  id: e.id, iata: e.iata, airport_name: e.apName || '', city: e.apCity || '', country: e.apCountry || '',
  lat: e.lat || 0, lon: e.lon || 0, beer: e.beer, rating: e.rating, drank_on: e.date,
  price: e.price || '', note: e.note || '', photo_path: e.photoPath || null,
  verified: !!e.verified, distance_km: e.distanceKm ?? null
});
function dataUrlToBlob(d) {
  const [head, b64] = d.split(','), mime = (head.match(/data:([^;]+)/) || [])[1] || 'image/jpeg';
  const bin = atob(b64), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new Blob([u], {type: mime});
}
const cloud = {
  async put(e, old) {
    let photoPath = old?.photoPath || null;
    if (e.photo && e.photo.startsWith('data:')) {
      const path = `${uid}/${e.id}-${Date.now()}.jpg`;
      const {error} = await sb.storage.from('photos').upload(path, dataUrlToBlob(e.photo), {contentType: 'image/jpeg', upsert: false});
      if (error) throw new Error('Photo upload failed: ' + error.message);
      urlCache.set(path, e.photo);
      photoPath = path;
    } else if (!e.photo) photoPath = null;
    const row = toRow({...e, photoPath});
    // Only sent when used, so beers without a volume still save if the database lacks the column.
    if (e.volumeMl || old?.volumeMl) row.volume_ml = e.volumeMl || null;
    const {data, error} = await sb.from('checkins').upsert(row).select().single();
    if (error) throw new Error('Could not save: ' + error.message);
    if (old?.photoPath && old.photoPath !== photoPath) sb.storage.from('photos').remove([old.photoPath]).catch(() => {});
    return fromRow(data);
  },
  async del(e) {
    const {error} = await sb.from('checkins').delete().eq('id', e.id);
    if (error) throw new Error(error.message);
    if (e.photoPath) sb.storage.from('photos').remove([e.photoPath]).catch(() => {});
  }
};
async function signPhotos(list) {
  const need = [...new Set(list.filter(e => e.photoPath && !urlCache.has(e.photoPath)).map(e => e.photoPath))];
  for (let i = 0; i < need.length; i += 100) {
    const {data} = await sb.storage.from('photos').createSignedUrls(need.slice(i, i + 100), 60 * 60 * 6);
    (data || []).forEach(d => d.signedUrl && urlCache.set(d.path, d.signedUrl));
  }
  list.forEach(e => { if (e.photoPath) e.photo = urlCache.get(e.photoPath) || null; });
}

// ---------- State ----------
let entries = [];        // my beers
let others = [];         // friends' beers (cloud)
let cheers = new Map();  // checkin id -> Set of user ids
let comments = new Map(); // checkin id -> [{id, user, body, created}]
let me = null;           // my profile
let people = new Map();  // id -> profile (me, friends, pending)
let friendRows = [];     // friendships rows
let view = 'airports';
let viewing = null;      // a friend's id when looking at their map
let selected = null;     // selected iata
let boardMetric = 'points', boardPeriod = 'all';
let signedInEmail = '';

const friendIds = () => friendRows.filter(f => f.status === 'accepted').map(f => f.user_a === uid ? f.user_b : f.user_a);
const nameOf = id => { const p = people.get(id); return p ? p.display_name : 'Someone'; };

// ---------- Map ----------
const svg = $('map'), gC = $('countries'), gP = $('pins');
const W = 1000, CY = 260, S = 1000 / (2 * 2.73539);
function proj(lon, lat) {
  const l = lon * Math.PI / 180, p = lat * Math.PI / 180, p2 = p * p, p4 = p2 * p2;
  const x = l * (0.8707 - 0.131979 * p2 + p4 * (-0.013791 + p4 * (0.003971 * p2 - 0.001529 * p4)));
  const y = p * (1.007226 + p2 * (0.015085 + p4 * (-0.044475 + 0.028874 * p2 - 0.005916 * p4)));
  return [W / 2 + x * S, CY - y * S];
}
gC.innerHTML = (window.WORLD || []).map(([code, name, d]) => `<path class="c" data-c="${esc(code)}" d="${d}"><title>${esc(name)}</title></path>`).join('');
const HOME = {x: 0, y: 30, w: 1000, h: 440}, MINW = 45; // the outline data is coarse, so don't zoom in further
let vb = {...HOME}, anim = 0;
const pxPerUnit = () => Math.min((svg.clientWidth || 1) / vb.w, (svg.clientHeight || 1) / vb.h);
function setVB() { svg.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`); drawPins(); }
function animateTo(t) {
  cancelAnimationFrame(anim);
  if (calm()) { vb = t; return setVB(); }
  const from = {...vb}, t0 = performance.now(), D = 550;
  const ease = x => 1 - Math.pow(1 - x, 3);
  // zoom in log space so it feels even
  const lw0 = Math.log(from.w), lw1 = Math.log(t.w);
  const cx0 = from.x + from.w / 2, cy0 = from.y + from.h / 2, cx1 = t.x + t.w / 2, cy1 = t.y + t.h / 2;
  const step = now => {
    const k = ease(Math.min(1, (now - t0) / D));
    const w = Math.exp(lw0 + (lw1 - lw0) * k), h = w * (t.h / t.w);
    const cx = cx0 + (cx1 - cx0) * k, cy = cy0 + (cy1 - cy0) * k;
    vb = {x: cx - w / 2, y: cy - h / 2, w, h}; setVB();
    if (k < 1) anim = requestAnimationFrame(step);
  };
  anim = requestAnimationFrame(step);
}
function zoomBy(f, cx, cy, smooth) {
  const nw = Math.min(HOME.w * 1.2, Math.max(MINW, vb.w * f)), r = nw / vb.w;
  cx ??= vb.x + vb.w / 2; cy ??= vb.y + vb.h / 2;
  const t = {x: cx - (cx - vb.x) * r, y: cy - (cy - vb.y) * r, w: nw, h: vb.h * r};
  if (smooth) animateTo(t); else { cancelAnimationFrame(anim); vb = t; setVB(); }
}
function toSvg(ev) {
  const r = svg.getBoundingClientRect();
  const k = Math.max(vb.w / r.width, vb.h / r.height);
  const ox = (r.width * k - vb.w) / 2, oy = (r.height * k - vb.h) / 2;
  return [vb.x - ox + (ev.clientX - r.left) * k, vb.y - oy + (ev.clientY - r.top) * k, k];
}
function boxFor(points, minW = 60) {
  if (!points.length) return {...HOME};
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const ar = svg.clientWidth / svg.clientHeight || 2.2;
  let w = Math.max((x1 - x0) * 1.8, minW), h = Math.max((y1 - y0) * 1.8, minW / 2);
  if (w / h < ar) w = h * ar; else h = w / ar;
  // too big: show as much of the world as the frame holds, centred on the pins (narrow phones crop the sides)
  if (w > HOME.w) { w = HOME.w; h = w / ar; }
  if (h > HOME.h) { h = HOME.h; w = Math.min(HOME.w, h * ar); }
  const cx = Math.min(HOME.x + HOME.w - w / 2, Math.max(HOME.x + w / 2, (x0 + x1) / 2));
  const cy = Math.min(HOME.y + HOME.h - h / 2, Math.max(HOME.y - 40 + h / 2, (y0 - 40 * w / (svg.clientWidth || 1000) + y1) / 2));
  return {x: cx - w / 2, y: cy - h / 2, w, h};
}
const fitShown = (smooth = true) => { const t = boxFor(groupsOf(shownEntries()).map(g => proj(g.ap[5], g.ap[4]))); if (smooth) animateTo(t); else { vb = t; setVB(); } };

// Markers: nearby airports merge into a numbered bubble; on their own (or zoomed in) they are beer mugs.
let pinGroups = [], shownKeys = new Set(), clusters = [], celebrate = null, celebrateT = 0;
const MUG_PPU = 5; // pixels per map unit at which dots turn into mugs (about country-level zoom)
const MUG = `<ellipse class="shadow" cx="0" cy="0" rx="10" ry="3.5"/>
  <path class="body" d="M-10 -26h18v20a4 4 0 0 1-4 4h-10a4 4 0 0 1-4-4z"/>
  <path class="body" d="M8 -21h3.5a4.5 4.5 0 0 1 0 9H8" fill="none"/>
  <path class="hl" d="M-5 -19v11"/>
  <path class="foam" d="M-11.5 -25.5a4 4 0 0 1 3.5-6 5 5 0 0 1 9-1 4 4 0 0 1 6.5 3 3.5 3.5 0 0 1 0.5 4.5z"/>`;
function drawPins() {
  const ppu = pxPerUnit(), k = 1 / ppu, R = 34 * k; // merge distance: 34px on screen
  const pts = pinGroups.map(g => ({g, p: proj(g.ap[5], g.ap[4])})).sort((a, b) => b.g.beers.length - a.g.beers.length);
  clusters = [];
  for (const it of pts) {
    const c = clusters.find(c => Math.hypot(c.x - it.p[0], c.y - it.p[1]) < R);
    if (c) { c.items.push(it); c.x = c.items.reduce((s, i) => s + i.p[0], 0) / c.items.length; c.y = c.items.reduce((s, i) => s + i.p[1], 0) / c.items.length; }
    else clusters.push({x: it.p[0], y: it.p[1], items: [it]});
  }
  const mineSet = viewing ? new Set(entries.map(e => e.iata)) : null;
  const keys = new Set();
  const html = clusters.map((c, i) => {
    const key = c.items.map(t => t.g.iata).sort().join(','); keys.add(key);
    const isNew = !shownKeys.has(key) ? ' new' : '';
    const tr = `translate(${c.x.toFixed(2)} ${c.y.toFixed(2)}) scale(${k.toFixed(4)})`;
    if (c.items.length === 1) {
      const g = c.items[0].g, n = g.beers.length;
      const both = mineSet?.has(g.iata) ? ' both' : '', sel = g.iata === selected ? ' sel' : '';
      const title = `<title>${esc(g.iata)} · ${esc(g.ap[1])} · ${n} beer${n > 1 ? 's' : ''}</title>`;
      // Up close (or right after you collect it) an airport is a little mug; from afar a dot sized by beers: 1, 2–9, 10+.
      if (ppu >= MUG_PPU || g.iata === celebrate) return `<g class="mk mug${both}${sel}${isNew}" data-i="${esc(g.iata)}" transform="${tr}">${title}${MUG}${n > 1 ? `<circle class="cnt" cx="11" cy="-30" r="8"/><text class="cnt-t" x="11" y="-30">${n}</text>` : ''}</g>`;
      const r = n >= 10 ? 9 : n >= 2 ? 7 : 5.5;
      return `<g class="mk${both}${sel}${isNew}" data-i="${esc(g.iata)}" transform="${tr}" style="transform-origin:50% 50%">${title}<circle class="dot-ring" r="${r + 4}"/><circle class="dot" r="${r}"/><circle r="16" fill="transparent"/></g>`;
    }
    const n = c.items.length, r = 12 + Math.min(10, Math.log2(n) * 3);
    const both = mineSet && c.items.some(t => mineSet.has(t.g.iata)) ? ' both' : '';
    return `<g class="mk cl${both}${isNew}" data-cl="${i}" transform="${tr}" style="transform-origin:50% 50%"><title>${n} airports: ${esc(c.items.map(t => t.g.iata).join(', '))}</title><circle r="${r + 5}" fill="var(--honey)" opacity=".3"/><circle class="bub" r="${r}"/><text x="0" y="0">${n}</text></g>`;
  }).join('');
  gP.innerHTML = html;
  const s = gP.querySelector('.sel'); if (s) gP.appendChild(s);
  shownKeys = keys;
}

svg.addEventListener('wheel', e => { e.preventDefault(); const [x, y] = toSvg(e); zoomBy(e.deltaY > 0 ? 1.2 : 1 / 1.2, x, y, false); }, {passive: false});
const ptrs = new Map(); let drag = null, moved = false;
svg.addEventListener('pointerdown', e => {
  cancelAnimationFrame(anim);
  ptrs.set(e.pointerId, e); moved = false;
  if (ptrs.size === 1) drag = {x: e.clientX, y: e.clientY, vb: {...vb}};
  svg.setPointerCapture(e.pointerId);
});
svg.addEventListener('pointermove', e => {
  if (!ptrs.has(e.pointerId)) return;
  const prev = ptrs.get(e.pointerId); ptrs.set(e.pointerId, e);
  if (ptrs.size === 2) {
    const [a, b] = [...ptrs.values()];
    const other = a.pointerId === e.pointerId ? b : a;
    const d0 = Math.hypot(prev.clientX - other.clientX, prev.clientY - other.clientY);
    const d1 = Math.hypot(e.clientX - other.clientX, e.clientY - other.clientY);
    if (d0 > 0 && d1 > 0) { const [x, y] = toSvg({clientX: (e.clientX + other.clientX) / 2, clientY: (e.clientY + other.clientY) / 2}); zoomBy(d0 / d1, x, y, false); }
    moved = true; drag = null; return;
  }
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (Math.abs(dx) + Math.abs(dy) > 4) { moved = true; svg.classList.add('drag'); }
  const k = toSvg(e)[2];
  vb = {...drag.vb, x: drag.vb.x - dx * k, y: drag.vb.y - dy * k}; setVB();
});
const up = e => { ptrs.delete(e.pointerId); if (!ptrs.size) { drag = null; svg.classList.remove('drag'); } };
svg.addEventListener('pointerup', e => {
  const wasMoved = moved; up(e);
  if (wasMoved) return;
  const mk = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.mk');
  if (mk?.dataset.cl != null) {
    const c = clusters[+mk.dataset.cl];
    if (c) animateTo(boxFor(c.items.map(t => t.p), MINW));
  } else select(mk ? mk.dataset.i : null, false);
});
svg.addEventListener('pointercancel', up);
svg.addEventListener('dblclick', e => { const [x, y] = toSvg(e); zoomBy(0.5, x, y, true); });
$('zin').addEventListener('click', () => zoomBy(0.55, undefined, undefined, true));
$('zout').addEventListener('click', () => zoomBy(1.8, undefined, undefined, true));
$('zfit').addEventListener('click', () => fitShown());
const mapRO = new ResizeObserver(() => drawPins()); mapRO.observe(svg);

// ---------- Derived data ----------
const shownEntries = () => viewing ? others.filter(e => e.user === viewing) : entries;
function groupsOf(list) {
  const m = new Map();
  for (const e of list) {
    if (!m.has(e.iata)) m.set(e.iata, {iata: e.iata, ap: apOf(e), beers: []});
    m.get(e.iata).beers.push(e);
  }
  const out = [...m.values()];
  out.forEach(g => { g.beers.sort((a, b) => b.date.localeCompare(a.date) || b.created - a.created); g.last = g.beers[0].date; });
  return out.sort((a, b) => b.last.localeCompare(a.last));
}
// Points (agreed with Casper): 10 for a new airport, 2 for a revisit (once per airport per day).
// Only beers verified at the airport score; back-dated / pre-app beers show on the map but give 0 points.
const POINTS = {newAirport: 10, revisit: 2};
function statsOf(list) {
  const airports = new Set(list.map(e => e.iata)).size;
  const ok = list.filter(e => e.verified), seen = new Set(), days = new Set();
  let points = 0;
  for (const e of [...ok].sort((a, b) => a.date.localeCompare(b.date) || a.created - b.created)) {
    if (!seen.has(e.iata)) { seen.add(e.iata); days.add(e.iata + '|' + e.date); points += POINTS.newAirport; }
    else if (!days.has(e.iata + '|' + e.date)) { days.add(e.iata + '|' + e.date); points += POINTS.revisit; }
  }
  return {airports, countries: new Set(list.map(e => apOf(e)[3]).filter(Boolean)).size, beers: list.length, points};
}

// ---------- Render helpers ----------
const stars = n => '★'.repeat(n) + '☆'.repeat(5 - n);
const fmtDate = d => { try { const [y, m, dd] = d.split('-').map(Number); return new Date(y, m - 1, dd).toLocaleDateString(undefined, {day: 'numeric', month: 'short', year: 'numeric'}); } catch { return d; } };
// Volume is typed and shown in cl, stored in ml.
const fmtVol = ml => ml ? `${+(ml / 10).toFixed(1)} cl` : '';
const cleanMl = v => Number.isFinite(+v) && +v >= 10 && +v <= 5000 ? Math.round(+v) : null;
const placeLine = ap => [ap[2], regionName(ap[3])].filter(Boolean).join(', ');
const ago = t => { const s = (Date.now() - t) / 1000; if (s < 90) return 'just now'; if (s < 3600) return Math.round(s / 60) + ' min ago'; if (s < 86400) return Math.round(s / 3600) + ' h ago'; if (s < 86400 * 7) return Math.round(s / 86400) + ' d ago'; return new Date(t).toLocaleDateString(undefined, {day: 'numeric', month: 'short'}); };
const safeImg = u => typeof u === 'string' && (u.startsWith('data:image/') || u.startsWith('https://') || u.startsWith('blob:')) ? u : '';
const mugIcon = `<svg width="30" height="30" viewBox="-14 -34 30 36" aria-hidden="true">${MUG.replace('class="shadow"', 'fill="none"').replace(/class="body"/g, 'fill="#ffc65c" stroke="#6b4325" stroke-width="2.2" stroke-linejoin="round"').replace('class="foam"', 'fill="#fffaf0" stroke="#6b4325" stroke-width="2.2"').replace('class="hl"', 'stroke="#fff8" stroke-width="2.5" stroke-linecap="round"')}</svg>`;

function beerHtml(e, showAirport, mine) {
  const ap = apOf(e), src = safeImg(e.photo);
  const img = src ? `<img src="${esc(src)}" alt="Photo of ${esc(e.beer)}" loading="lazy">` : `<div class="ph">${mugIcon}</div>`;
  const sub = [showAirport ? `${e.iata}${ap[2] ? ' · ' + ap[2] : ''}` : '', fmtDate(e.date), fmtVol(e.volumeMl), e.price, e.verified ? '✓ at the airport' : 'back-dated'].filter(Boolean).map(esc).join(' · ');
  const acts = mine ? `<div class="acts"><button type="button" data-edit="${esc(e.id)}">Edit</button><button type="button" data-del="${esc(e.id)}">Delete</button></div>` : '<span></span>';
  return `<div class="beer">${img}<b>${esc(e.beer)} <span class="stars" aria-label="${e.rating} of 5">${stars(e.rating)}</span></b>
    ${acts}<small>${sub}</small>${e.note ? `<p class="note">${esc(e.note)}</p>` : ''}</div>`;
}

// ---------- Tabs ----------
function tabsList() {
  const t = [['airports', viewing ? 'Their airports' : 'My airports'], ['beers', viewing ? 'Their beers' : 'All beers']];
  if (CLOUD && uid && me) t.push(['feed', 'Friends feed'], ['board', 'Leaderboard'], ['friends', 'Friends']);
  return t;
}
function renderTabs() {
  const nav = $('tabs');
  nav.querySelectorAll('button').forEach(b => b.remove());
  nav.insertAdjacentHTML('afterbegin', tabsList().map(([k, l]) => `<button type="button" role="tab" data-tab="${k}" aria-selected="${k === view}">${l}</button>`).join(''));
  $('filter').hidden = !(view === 'airports' || view === 'beers');
}
$('tabs').addEventListener('click', e => { const b = e.target.closest('[data-tab]'); if (b) { view = b.dataset.tab; render(); } });

// ---------- Render ----------
function render() {
  const signedOutCloud = CLOUD && (!uid || !me);
  $('tabs').hidden = signedOutCloud; $('list').hidden = signedOutCloud;
  $('btnLog').hidden = signedOutCloud;
  if (!tabsList().some(t => t[0] === view)) view = 'airports';
  renderTabs();

  const list = shownEntries(), groups = groupsOf(list), st = statsOf(list);
  $('sAirports').textContent = st.airports; $('sCountries').textContent = st.countries; $('sBeers').textContent = st.beers;
  const countries = new Set(groups.map(g => g.ap[3]).filter(Boolean));
  gC.querySelectorAll('.c').forEach(p => p.classList.toggle('got', countries.has(p.dataset.c)));
  pinGroups = groups; drawPins();
  $('emptyMap').hidden = groups.length > 0 || signedOutCloud || !!viewing;

  const vw = $('viewing'), mineSet = new Set(entries.map(e => e.iata));
  if (viewing) {
    const shared = groups.filter(g => mineSet.has(g.iata)).length;
    vw.innerHTML = `<span>Viewing <b>${esc(nameOf(viewing))}</b>'s map · ${shared} airport${shared === 1 ? '' : 's'} you both have</span><button type="button" id="backMine">Back to my map</button>`;
    vw.hidden = false;
  } else vw.hidden = true;

  if (!signedOutCloud) renderList(groups, mineSet);
  renderPop(groups);
}

function renderList(groups, mineSet) {
  const el = $('list');
  const mine = !viewing;
  const q = $('filter').value.trim().toLowerCase();
  const match = (e, ap) => !q || [e.beer, e.note, e.iata, ap[1], ap[2], regionName(ap[3])].some(v => v && String(v).toLowerCase().includes(q));
  if (view === 'airports') {
    const shown = groups.filter(g => g.beers.some(e => match(e, g.ap)));
    let pre = '';
    if (viewing) {
      const notMine = groups.filter(g => !mineSet.has(g.iata)).map(g => g.iata);
      pre = `<p class="compare">${notMine.length ? `Airports they have that you don't: ${esc(notMine.join(', '))}` : 'You have every airport they have.'}</p>`;
    }
    el.innerHTML = pre + (shown.length ? shown.map(g => `<article class="ap${g.iata === selected ? ' sel' : ''}" data-i="${esc(g.iata)}" tabindex="0">
      <span class="iata">${esc(g.iata)}</span><h3>${esc(g.ap[1])}</h3>
      <p>${esc(placeLine(g.ap))} · ${g.beers.length} beer${g.beers.length > 1 ? 's' : ''}</p>
      <div class="beers">${g.beers.map(e => beerHtml(e, false, mine)).join('')}</div></article>`).join('')
      : `<p class="hint">${shownEntries().length ? 'Nothing matches that filter.' : viewing ? 'No airports collected yet.' : 'Your collected airports will show up here.'}</p>`);
  } else if (view === 'beers') {
    const all = [...shownEntries()].sort((a, b) => b.date.localeCompare(a.date) || b.created - a.created).filter(e => match(e, apOf(e)));
    el.innerHTML = all.length ? `<div class="feed">${all.map(e => beerHtml(e, true, mine)).join('')}</div>`
      : `<p class="hint">${shownEntries().length ? 'Nothing matches that filter.' : 'No beers logged yet.'}</p>`;
  } else if (view === 'feed') renderFeed(el);
  else if (view === 'board') renderBoard(el);
  else if (view === 'friends') renderFriends(el);
}

function renderFeed(el) {
  // "New airport!" = this was the person's first beer at that airport
  const first = new Map();
  for (const e of [...others].sort((a, b) => a.date.localeCompare(b.date) || a.created - b.created)) {
    const k = e.user + '|' + e.iata; if (!first.has(k)) first.set(k, e.id);
  }
  const posts = [...others, ...entries].sort((a, b) => b.created - a.created).slice(0, 60);
  if (!friendIds().length) { el.innerHTML = `<p class="hint">No friends yet. Open the Friends tab and send someone your invite link.</p>`; return; }
  if (!posts.length) { el.innerHTML = `<p class="hint">Your friends haven't logged any beers yet.</p>`; return; }
  const backdated = e => { const [y, m, d] = e.date.split('-').map(Number); return (new Date(e.created) - new Date(y, m - 1, d)) > 3 * 86400000; };
  el.innerHTML = `<div class="feed">${posts.map(e => { const ap = apOf(e), src = safeImg(e.photo);
    return `<article class="post"><div class="ph-head">${e.user === uid ? '<span class="who">You</span>' : `<button type="button" class="who" data-person="${esc(e.user)}">${esc(nameOf(e.user))}</button>`}
      ${first.get(e.user + '|' + e.iata) === e.id ? '<span class="badge">New airport!</span>' : ''}<span class="when">${esc(ago(e.created))}${e.verified ? ' · ✓ at the airport' : ' · back-dated'}</span></div>
      <div><b>${esc(e.beer)}</b> <span class="stars">${stars(e.rating)}</span><br><span class="hint" style="font-size:15px">${esc(e.iata)} · ${esc(ap[1])} · ${esc(placeLine(ap))} · ${esc(fmtDate(e.date))}${e.volumeMl ? ' · ' + esc(fmtVol(e.volumeMl)) : ''}</span></div>
      ${src ? `<img class="photo-big" src="${esc(src)}" alt="Photo of ${esc(e.beer)}" loading="lazy">` : ''}${e.note ? `<p style="margin:0">${esc(e.note)}</p>` : ''}
      ${socialHtml(e)}</article>`; }).join('')}</div>`;
}

function socialHtml(e) {
  const ch = cheers.get(e.id) || new Set(), mine = ch.has(uid), cs = comments.get(e.id) || [];
  const who = [...ch].map(id => id === uid ? 'you' : nameOf(id));
  return `<div class="social"><button type="button" class="cheer${mine ? ' on' : ''}" data-cheer="${esc(e.id)}" aria-pressed="${mine}">🍻 Cheers${ch.size ? ' · ' + ch.size : ''}</button>
    ${who.length ? `<span class="hint" style="font-size:14px">${esc(who.slice(0, 3).join(', '))}${who.length > 3 ? ` +${who.length - 3}` : ''}</span>` : ''}</div>
    ${cs.length ? `<ul class="comments">${cs.map(c => `<li><b>${esc(c.user === uid ? 'You' : nameOf(c.user))}</b> ${esc(c.body)}${c.user === uid || e.user === uid ? ` <button type="button" class="link" data-uncomment="${esc(c.id)}" data-on="${esc(e.id)}" aria-label="Delete comment">×</button>` : ''}</li>`).join('')}</ul>` : ''}
    <form class="comment-form" data-comment="${esc(e.id)}"><input name="body" maxlength="300" placeholder="Say something…" aria-label="Comment" autocomplete="off"><button type="submit" class="ghost">Send</button></form>`;
}
async function toggleCheer(id) {
  const set = cheers.get(id) || new Set(); cheers.set(id, set);
  const had = set.has(uid);
  had ? set.delete(uid) : set.add(uid); render();
  const {error} = had ? await sb.from('cheers').delete().eq('checkin_id', id).eq('user_id', uid) : await sb.from('cheers').insert({checkin_id: id});
  if (error) { had ? set.add(uid) : set.delete(uid); render(); toast(error.message); }
}
async function loadReactions() {
  const [{data: ch}, {data: cm}] = await Promise.all([sb.from('cheers').select('checkin_id,user_id'), sb.from('comments').select('*').order('created_at')]);
  cheers = new Map(); comments = new Map();
  for (const r of ch || []) { if (!cheers.has(r.checkin_id)) cheers.set(r.checkin_id, new Set()); cheers.get(r.checkin_id).add(r.user_id); }
  for (const r of cm || []) { if (!comments.has(r.checkin_id)) comments.set(r.checkin_id, []); comments.get(r.checkin_id).push({id: r.id, user: r.user_id, body: r.body, created: Date.parse(r.created_at) || 0}); }
}
$('list').addEventListener('submit', async e => {
  const f = e.target.closest('form[data-comment]'); if (!f) return;
  e.preventDefault();
  const body = f.body.value.trim(); if (!body) return;
  const id = f.dataset.comment;
  const {data, error} = await sb.from('comments').insert({checkin_id: id, body}).select().single();
  if (error) return toast(error.message);
  if (!comments.has(id)) comments.set(id, []);
  comments.get(id).push({id: data.id, user: uid, body: data.body, created: Date.parse(data.created_at) || Date.now()});
  render();
});

function renderBoard(el) {
  const year = String(new Date().getFullYear());
  const ids = [uid, ...friendIds()];
  const rows = ids.map(id => {
    let list = id === uid ? entries : others.filter(e => e.user === id);
    if (boardPeriod === 'year') list = list.filter(e => e.date.startsWith(year));
    return {id, ...statsOf(list)};
  }).sort((a, b) => b[boardMetric] - a[boardMetric] || b.airports - a.airports || b.beers - a.beers || b.countries - a.countries);
  const max = Math.max(1, ...rows.map(r => r[boardMetric]));
  const seg = (k, l, cur, attr) => `<button type="button" ${attr}="${k}" aria-pressed="${k === cur}">${l}</button>`;
  el.innerHTML = `<div class="seg">${seg('points', 'Points', boardMetric, 'data-metric')}${seg('airports', 'Airports', boardMetric, 'data-metric')}${seg('beers', 'Beers', boardMetric, 'data-metric')}${seg('countries', 'Countries', boardMetric, 'data-metric')}
    <span style="width:12px"></span>${seg('all', 'All time', boardPeriod, 'data-period')}${seg('year', 'This year', boardPeriod, 'data-period')}</div>
    <div class="board">${rows.map((r, i) => { const p = people.get(r.id);
      return `<button type="button" class="rowb${r.id === uid ? ' me' : ''}" data-person="${esc(r.id)}"><span class="rk">${i + 1}</span>
      <span class="nm">${esc(p?.display_name || '?')} ${r.id === uid ? '(you)' : ''}<br><small>@${esc(p?.handle || '')} · ${r.points} pts · ${r.airports} airports · ${r.beers} beers · ${r.countries} countries</small></span>
      <span class="num">${r[boardMetric]}</span><span class="bar"><i style="width:${(r[boardMetric] / max * 100).toFixed(1)}%"></i></span></button>`; }).join('')}</div>
    ${ids.length < 2 ? '<p class="hint" style="grid-column:1/-1">Invite friends from the Friends tab to fill up the leaderboard.</p>' : ''}`;
}

function renderFriends(el) {
  const link = `${location.origin}${location.pathname}?invite=${encodeURIComponent(me.invite_code)}`;
  const incoming = friendRows.filter(f => f.status === 'pending' && f.requested_by !== uid);
  const outgoing = friendRows.filter(f => f.status === 'pending' && f.requested_by === uid);
  const other = f => f.user_a === uid ? f.user_b : f.user_a;
  const pl = id => { const p = people.get(id); return `<span>${esc(p?.display_name || '?')} <small>@${esc(p?.handle || '')}</small></span>`; };
  el.innerHTML = `<div class="friends">
    <section class="box"><h3>Invite friends</h3><p class="hint">Anyone who signs up with your link becomes your friend straight away.</p>
      <div class="linkrow"><input id="invLink" readonly value="${esc(link)}" aria-label="Your invite link"><button type="button" class="primary" id="invCopy">Copy link</button></div>
      <div class="linkrow">${navigator.share ? '<button type="button" class="ghost" id="invShare">Share…</button>' : ''}<button type="button" class="ghost" id="invReset">Make a new link</button></div></section>
    <section class="box"><h3>Add by handle</h3><form id="addForm" class="linkrow"><input id="addHandle" placeholder="@handle" autocomplete="off" aria-label="Friend's handle"><button type="submit" class="primary">Send request</button></form><p class="err" id="addErr" hidden></p>
      ${incoming.length ? `<h3 style="font-size:19px;margin-top:6px">Requests for you</h3><ul>${incoming.map(f => `<li>${pl(other(f))}<button type="button" class="primary" data-accept="${esc(other(f))}">Accept</button><button type="button" class="ghost" data-unfriend="${esc(other(f))}">Ignore</button></li>`).join('')}</ul>` : ''}
      ${outgoing.length ? `<h3 style="font-size:19px;margin-top:6px">Waiting for them</h3><ul>${outgoing.map(f => `<li>${pl(other(f))}<button type="button" class="ghost" data-unfriend="${esc(other(f))}">Cancel</button></li>`).join('')}</ul>` : ''}</section>
    <section class="box"><h3>Your friends (${friendIds().length})</h3>${friendIds().length ? `<ul>${friendIds().map(id => `<li>${pl(id)}<button type="button" class="ghost" data-person="${esc(id)}">See map</button><button type="button" class="ghost" data-unfriend="${esc(id)}" data-confirm="1">Remove</button></li>`).join('')}</ul>` : '<p class="hint">No friends yet.</p>'}</section>
    <section class="box"><h3>You</h3><p>${esc(me.display_name)} <span class="hint">@${esc(me.handle)}</span></p><p class="hint">Signed in as ${esc(signedInEmail)}</p></section>
  </div>`;
}

function renderPop(groups) {
  const pop = $('pop'), g = groups.find(x => x.iata === selected);
  if (!g) { pop.hidden = true; return; }
  const best = Math.max(...g.beers.map(b => b.rating));
  pop.innerHTML = `<button type="button" class="close" id="popClose" aria-label="Close">×</button>
    <h3 style="font-size:24px;padding-right:36px">${esc(g.iata)} · ${esc(g.ap[1])}</h3>
    <p class="hint">${esc(placeLine(g.ap))}</p>
    <p style="margin:8px 0 0">${g.beers.length} beer${g.beers.length > 1 ? 's' : ''} · best <span class="stars">${stars(best)}</span><br>${g.beers.slice(0, 3).map(b => esc(b.beer)).join(', ')}${g.beers.length > 3 ? '…' : ''}</p>`;
  pop.hidden = false;
}

function select(iata, fromList) {
  selected = iata && iata !== selected ? iata : (fromList ? iata : null);
  if (selected && view !== 'airports') view = 'airports';
  render();
  if (selected && !fromList) document.querySelector(`.ap[data-i="${CSS.escape(selected)}"]`)?.scrollIntoView({block: 'nearest', behavior: calm() ? 'auto' : 'smooth'});
  if (selected && fromList) {
    const g = groupsOf(shownEntries()).find(x => x.iata === selected);
    if (g) { const [x, y] = proj(g.ap[5], g.ap[4]); const w = Math.max(MINW, Math.min(vb.w, 160)), h = w * vb.h / vb.w; animateTo({x: x - w / 2, y: y - h / 2 - h * 0.08, w, h}); }
  }
}
function viewPerson(id) {
  viewing = id && id !== uid ? id : null; selected = null; view = 'airports';
  render(); fitShown();
  $('map').scrollIntoView({block: 'start', behavior: calm() ? 'auto' : 'smooth'});
}

$('pop').addEventListener('click', e => { if (e.target.id === 'popClose') select(null); });
$('viewing').addEventListener('click', e => { if (e.target.id === 'backMine') viewPerson(null); });
$('list').addEventListener('click', async e => {
  const t = e.target.closest('button,[data-i]'); if (!t) return;
  const d = t.dataset;
  if (d.cheer) return toggleCheer(d.cheer);
  if (d.uncomment) { const {error} = await sb.from('comments').delete().eq('id', d.uncomment); if (error) return toast(error.message); comments.set(d.on, (comments.get(d.on) || []).filter(c => c.id !== d.uncomment)); return render(); }
  if (d.edit) return openForm(entries.find(x => x.id === d.edit));
  if (d.del) return askDelete(entries.find(x => x.id === d.del));
  if (d.metric) { boardMetric = d.metric; return render(); }
  if (d.period) { boardPeriod = d.period; return render(); }
  if (d.person) return viewPerson(d.person);
  if (d.accept) { const [a, b] = [uid, d.accept].sort(); return friendAction(() => sb.from('friendships').update({status: 'accepted'}).eq('user_a', a).eq('user_b', b), 'You are now friends.'); }
  if (d.unfriend) {
    if (d.confirm) return askConfirm(`Remove ${nameOf(d.unfriend)}?`, 'You stop seeing each other\'s beers. They are not told.', 'Remove', () => unfriend(d.unfriend));
    return unfriend(d.unfriend);
  }
  if (t.id === 'invCopy') { try { await navigator.clipboard.writeText($('invLink').value); toast('Invite link copied.'); } catch { $('invLink').select(); toast('Select the link and copy it.'); } return; }
  if (t.id === 'invShare') { try { await navigator.share({title: 'Beer-high club', text: 'Join my Beer-high club and compare airport beers!', url: $('invLink').value}); } catch {} return; }
  if (t.id === 'invReset') return askConfirm('Make a new invite link?', 'Your old link stops working. Friends you already have stay.', 'Make new link', async () => {
    const {data, error} = await sb.rpc('reset_invite_code'); if (error) return toast(error.message);
    me.invite_code = data; render(); toast('New invite link ready.');
  });
  if (d.i && t.classList.contains('ap')) select(d.i, true);
});
$('list').addEventListener('submit', async e => {
  if (e.target.id !== 'addForm') return;
  e.preventDefault();
  const h = $('addHandle').value.trim(); if (!h) return;
  const {data, error} = await sb.rpc('request_friend', {target_handle: h});
  if (error) { $('addErr').textContent = error.message; $('addErr').hidden = false; return; }
  await loadSocial(); render(); toast(`Request sent to ${data?.[0]?.display_name || h}.`);
});
$('list').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.classList?.contains('ap')) select(e.target.dataset.i, true); });
$('filter').addEventListener('input', render);

async function friendAction(fn, msg) { const {error} = await fn(); if (error) return toast(error.message); await loadSocial(); try { await loadCheckins(); } catch {} render(); toast(msg); }
function unfriend(id) { const [a, b] = [uid, id].sort(); return friendAction(() => sb.from('friendships').delete().eq('user_a', a).eq('user_b', b), 'Done.'); }

// ---------- Form ----------
const dlg = $('dlg');
let editing = null, picked = null, rating = 4, photo = null;
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
$('rate').insertAdjacentHTML('beforeend', [1, 2, 3, 4, 5].map(n => `<input type="radio" name="rating" id="r${n}" value="${n}"><label for="r${n}" aria-label="${n} star${n > 1 ? 's' : ''}">★</label>`).join(''));
const paintRate = () => { $('rate').querySelectorAll('label').forEach((l, i) => l.classList.toggle('on', i < rating)); const r = $('r' + rating); if (r) r.checked = true; };
$('rate').addEventListener('change', e => { rating = +e.target.value; paintRate(); });
const paintVol = () => { const v = $('beerVol').value.trim().replace(',', '.'); $('volPick').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', v !== '' && +v === +b.dataset.cl)); };
$('beerVol').addEventListener('input', paintVol);
$('volPick').addEventListener('click', e => { const b = e.target.closest('[data-cl]'); if (!b) return; $('beerVol').value = b.getAttribute('aria-pressed') === 'true' ? '' : b.dataset.cl; paintVol(); });

function setPicked(ap) {
  picked = ap;
  $('apPicked').hidden = !ap; $('apSearch').hidden = !!ap; $('apList').hidden = true;
  if (ap) $('apPicked').innerHTML = `<span class="iata">${esc(ap[0])}</span><div><b>${esc(ap[1])}</b><br><small>${esc(placeLine(ap))}</small></div><button type="button" id="apChange">Change</button>`;
}
$('apPicked').addEventListener('click', e => { if (e.target.id === 'apChange') { setPicked(null); $('apSearch').value = ''; $('apSearch').focus(); } });

let results = [], active = 0;
function showResults() {
  const ul = $('apList');
  results = searchAirports($('apSearch').value); active = 0;
  ul.hidden = !$('apSearch').value.trim();
  $('apSearch').setAttribute('aria-expanded', !ul.hidden);
  ul.innerHTML = results.length ? results.map((a, i) => `<li role="option" id="opt${i}" data-k="${i}" aria-selected="${i === active}"><span class="iata">${esc(a[0])}</span><span>${esc(a[1])}<br><small>${esc(placeLine(a))}</small></span></li>`).join('')
    : '<li aria-disabled="true"><small>No airport found. Try the city or the 3-letter code.</small></li>';
}
$('apSearch').addEventListener('input', showResults);
$('apSearch').addEventListener('keydown', e => {
  if (!results.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault(); active = (active + (e.key === 'ArrowDown' ? 1 : results.length - 1)) % results.length;
    $('apList').querySelectorAll('li').forEach((li, i) => li.setAttribute('aria-selected', i === active));
    $('opt' + active)?.scrollIntoView({block: 'nearest'});
  } else if (e.key === 'Enter') { e.preventDefault(); setPicked(results[active]); $('beerName').focus(); }
});
$('apList').addEventListener('click', e => { const li = e.target.closest('li[data-k]'); if (li) { setPicked(results[+li.dataset.k]); $('beerName').focus(); } });

function openForm(entry) {
  if (viewing) viewPerson(null);
  editing = entry || null;
  $('formTitle').textContent = entry ? 'Edit beer' : 'Log a beer';
  $('formErr').hidden = true;
  $('apSearch').value = '';
  const ap = entry ? apOf(entry) : (selected ? byIata.get(selected) : null);
  setPicked(ap || null);
  $('beerName').value = entry?.beer || '';
  $('beerDate').value = entry?.date || today();
  $('beerPrice').value = entry?.price || '';
  $('beerVol').value = entry?.volumeMl ? +(entry.volumeMl / 10).toFixed(1) : ''; paintVol();
  $('beerNote').value = entry?.note || '';
  rating = entry?.rating || 4; paintRate();
  setPhoto(entry?.photo || null);
  dlg.showModal();
  (ap ? $('beerName') : $('apSearch')).focus();
}
const closeForm = () => dlg.close();
$('btnLog').addEventListener('click', () => openForm());
$('formClose').addEventListener('click', closeForm);
$('formCancel').addEventListener('click', closeForm);

function setPhoto(p) { photo = p; const src = safeImg(p); $('photoPrev').hidden = !src; if (src) $('photoPrev').src = src; else $('photoPrev').removeAttribute('src'); $('photoDel').hidden = !p; $('photoBtn').textContent = 'Upload photo'; }
$('photoBtn').addEventListener('click', () => $('photoIn').click());
$('photoDel').addEventListener('click', () => setPhoto(null));
$('photoIn').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try { setPhoto(await shrink(f, CLOUD ? 1080 : 720)); } catch { toast('Could not read that photo.'); }
});
function shrink(file, max) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
      res(c.toDataURL('image/jpeg', CLOUD ? 0.82 : 0.72));
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(); };
    img.src = url;
  });
}
// ---------- Cheers-shot: BeReal-style photo (back camera + selfie inset, or one side) ----------
// Phone browsers can't run both cameras at once, so "both" takes the beer first, then the selfie.
const cam = {mode: 'both', step: 0, stream: null, facing: 'environment', first: null};
const camDlg = $('dlgCam'), video = $('camVideo');
const canLive = () => !!navigator.mediaDevices?.getUserMedia;
function stopStream() { cam.stream?.getTracks().forEach(t => t.stop()); cam.stream = null; video.srcObject = null; }
async function startStream(facing) {
  stopStream(); cam.facing = facing;
  video.classList.toggle('mirror', facing === 'user');
  try {
    cam.stream = await navigator.mediaDevices.getUserMedia({video: {facingMode: {ideal: facing}, width: {ideal: 1440}, height: {ideal: 1920}}, audio: false});
    video.srcObject = cam.stream; await video.play().catch(() => {});
    $('camErr').hidden = true; return true;
  } catch {
    $('camErr').textContent = 'No camera access. Allow the camera for this site, or tap Snap to pick a photo instead.';
    $('camErr').hidden = false; return false;
  }
}
function camPaint() {
  $('camMode').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === cam.mode));
  $('camMode').hidden = cam.step > 0;
  const second = cam.mode === 'both' && cam.step === 1;
  $('camHint').textContent = second ? 'Now you! Smile for the selfie' : cam.mode === 'front' ? 'Selfie with your beer' : 'Point at your beer';
  $('camFirst').hidden = !second; if (second) $('camFirst').src = cam.first;
}
function facingFor() { return cam.mode === 'front' || (cam.mode === 'both' && cam.step === 1) ? 'user' : 'environment'; }
async function openCam() {
  cam.step = 0; cam.first = null; camPaint(); camDlg.showModal();
  if (canLive()) await startStream(facingFor());
  else { $('camErr').textContent = 'Live camera is not available here. Tap Snap to take or pick a photo.'; $('camErr').hidden = false; }
}
function closeCam() { stopStream(); if (camDlg.open) camDlg.close(); }
function grab() {
  const w = video.videoWidth, h = video.videoHeight; if (!w) return null;
  const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d');
  if (cam.facing === 'user') { g.translate(w, 0); g.scale(-1, 1); }
  g.drawImage(video, 0, 0); return c;
}
const fileToCanvas = f => new Promise((res, rej) => { const u = URL.createObjectURL(f), i = new Image(); i.onload = () => { const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; c.getContext('2d').drawImage(i, 0, 0); URL.revokeObjectURL(u); res(c); }; i.onerror = rej; i.src = u; });
function compose(main, inset) {
  // 3:4 portrait, main photo cropped to fill, selfie inset top-left with rounded white frame
  const W = 1080, H = 1440, c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d');
  const cover = (src, x, y, w, h) => { const k = Math.max(w / src.width, h / src.height), sw = w / k, sh = h / k; g.drawImage(src, (src.width - sw) / 2, (src.height - sh) / 2, sw, sh, x, y, w, h); };
  cover(main, 0, 0, W, H);
  if (inset) {
    const iw = W * 0.32, ih = iw * 4 / 3, x = 36, y = 36, r = 36;
    const path = (pad) => { g.beginPath(); g.roundRect(x - pad, y - pad, iw + pad * 2, ih + pad * 2, r + pad); };
    g.save(); g.shadowColor = '#0006'; g.shadowBlur = 24; path(8); g.fillStyle = '#fff'; g.fill(); g.restore();
    g.save(); path(0); g.clip(); cover(inset, x, y, iw, ih); g.restore();
  }
  return c.toDataURL('image/jpeg', 0.84);
}
async function snapped(canvas) {
  if (!canvas) return;
  if (cam.mode === 'both' && cam.step === 0) {
    cam.firstCanvas = canvas; cam.first = canvas.toDataURL('image/jpeg', 0.7); cam.step = 1; camPaint();
    if (canLive()) await startStream('user');
    return;
  }
  const out = cam.mode === 'both' ? compose(cam.firstCanvas, canvas) : compose(canvas, null);
  closeCam(); setPhoto(out); toast('Cheers-shot added!');
}
$('camBtn').addEventListener('click', openCam);
$('camClose').addEventListener('click', closeCam);
camDlg.addEventListener('close', stopStream);
$('camMode').addEventListener('click', async e => { const b = e.target.closest('[data-mode]'); if (!b) return; cam.mode = b.dataset.mode; camPaint(); if (canLive()) await startStream(facingFor()); });
$('camFlip').addEventListener('click', () => canLive() && startStream(cam.facing === 'user' ? 'environment' : 'user'));
$('camSnap').addEventListener('click', async () => {
  if (cam.stream && video.videoWidth) return snapped(grab());
  // fallback: the phone's own camera app via a file input
  const fi = $('camFile'); fi.setAttribute('capture', facingFor() === 'user' ? 'user' : 'environment'); fi.click();
});
$('camFile').addEventListener('change', async e => { const f = e.target.files[0]; e.target.value = ''; if (!f) return; try { await snapped(await fileToCanvas(f)); } catch { toast('Could not read that photo.'); } });

const NEAR_KM = 8; // airport reference points can sit a few km from the terminals
function distKm(a1, o1, a2, o2) {
  const r = Math.PI / 180, dA = (a2 - a1) * r, dO = (o2 - o1) * r;
  const h = Math.sin(dA / 2) ** 2 + Math.cos(a1 * r) * Math.cos(a2 * r) * Math.sin(dO / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
function locate() {
  return new Promise((res, rej) => {
    if (!navigator.geolocation) return rej(new Error('This browser can\'t share your location, so a beer for today can\'t be checked in.'));
    navigator.geolocation.getCurrentPosition(res, e => rej(new Error(e.code === 1
      ? 'Allow location for this site to check in. It is only used once to confirm you\'re at the airport, and only the airport is saved.'
      : 'Could not find your location. Try again in a moment.')), {enableHighAccuracy: true, timeout: 15000, maximumAge: 60000});
  });
}
const newId = () => crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); });
const saveEntry = (e, old) => CLOUD ? cloud.put(e, old) : local.put(e);

let saving = false;
$('form').addEventListener('submit', async e => {
  e.preventDefault();
  if (saving) return;
  const err = m => { $('formErr').textContent = m; $('formErr').hidden = false; };
  if (!picked) return err('Pick an airport first.');
  const beer = $('beerName').value.trim();
  if (!beer) return err('What beer was it?');
  const volText = $('beerVol').value.trim().replace(',', '.'), volumeMl = volText ? cleanMl(+volText * 10) : null;
  if (volText && !volumeMl) return err('Volume should be a number in cl between 1 and 500, e.g. 33 or 47.3.');
  const entry = {
    id: editing?.id || newId(), created: editing?.created || Date.now(), user: uid,
    iata: picked[0], apName: picked[1], apCity: picked[2], apCountry: picked[3], lat: picked[4], lon: picked[5],
    beer, rating, date: $('beerDate').value || today(), price: $('beerPrice').value.trim(), volumeMl, note: $('beerNote').value.trim(), photo,
    photoPath: editing?.photoPath || null
  };
  const isNewAirport = !entries.some(x => x.iata === entry.iata && x.id !== entry.id);
  const btn = $('form').querySelector('[type=submit]');
  const busy = (on, label = 'Saving…') => { saving = on; btn.textContent = on ? label : 'Save beer'; btn.disabled = on; };
  // Location proof: a beer logged for today must be logged at the airport. Older beers are back-dated and unverified.
  const sameSpot = editing && editing.iata === entry.iata;
  if (sameSpot) { entry.verified = editing.verified; entry.distanceKm = editing.distanceKm; }
  else if (entry.date >= today()) {
    busy(true, 'Checking location…');
    let pos;
    try { pos = await locate(); } catch (ex) { busy(false); return err(ex.message); }
    const km = distKm(pos.coords.latitude, pos.coords.longitude, entry.lat, entry.lon);
    if (km > NEAR_KM) { busy(false); return err(`You're ${km < 100 ? km.toFixed(1) : Math.round(km)} km from ${entry.iata}. Check in when you're at the airport, or set an earlier date to log an old beer.`); }
    entry.verified = true; entry.distanceKm = Math.round(km * 10) / 10;
  } else { entry.verified = false; entry.distanceKm = null; }
  busy(true);
  let saved;
  try { saved = await saveEntry(entry, editing); } catch (ex) { busy(false); return err(ex.message || 'Could not save.'); }
  busy(false);
  entries = entries.filter(x => x.id !== saved.id).concat(saved);
  closeForm();
  selected = saved.iata; view = 'airports';
  render();
  const [x, y] = proj(apOf(saved)[5], apOf(saved)[4]); const w = 160, h = w * vb.h / vb.w;
  animateTo({x: x - w / 2, y: y - h / 2 - h * 0.08, w, h});
  if (isNewAirport && !editing) { celebrate = saved.iata; clearTimeout(celebrateT); celebrateT = setTimeout(() => { celebrate = null; drawPins(); }, 4000); drawPins(); }
  toast(editing ? 'Saved.' : isNewAirport ? `New airport collected: ${saved.iata}!` : `Another beer at ${saved.iata}. Cheers!`);
});

// ---------- Confirm dialog ----------
let confirmFn = null;
function askConfirm(title, text, yes, fn) {
  $('dlgConfirm').querySelector('h2').textContent = title; $('confirmText').textContent = text; $('confYes').textContent = yes;
  confirmFn = fn; $('dlgConfirm').showModal();
}
function askDelete(e) {
  if (!e) return;
  askConfirm('Delete this beer?', `${e.beer} at ${e.iata} on ${fmtDate(e.date)}.`, 'Delete', async () => {
    try { CLOUD ? await cloud.del(e) : await local.del(e.id); } catch (ex) { return toast(ex.message); }
    entries = entries.filter(x => x.id !== e.id);
    if (selected && !entries.some(x => x.iata === selected)) selected = null;
    render(); toast('Deleted.');
  });
}
$('confNo').addEventListener('click', () => $('dlgConfirm').close());
$('confYes').addEventListener('click', async () => { $('dlgConfirm').close(); const f = confirmFn; confirmFn = null; if (f) await f(); });

// ---------- Backup / restore ----------
function openIO(mode) {
  $('ioErr').hidden = true;
  const acts = $('ioActs');
  if (mode === 'backup') {
    $('ioTitle').textContent = 'Back up';
    $('ioHint').textContent = CLOUD ? 'Your beers are saved in your account. This is an extra copy you can keep (without photos).' : 'This is your whole log, photos included. Copy it or download it, and keep it somewhere safe.';
    $('ioText').value = JSON.stringify({app: 'beer-high-club', version: 1, exported: new Date().toISOString(), entries: entries.map(({user, photoPath, ...e}) => CLOUD ? {...e, photo: null} : e)});
    acts.innerHTML = '<button type="button" class="ghost" id="ioDl">Download file</button><button type="button" class="primary" id="ioCopy">Copy</button>';
  } else {
    $('ioTitle').textContent = 'Restore';
    $('ioHint').textContent = 'Paste a backup, or open a backup file. Beers already in your log are kept; matching ones are updated.';
    $('ioText').value = '';
    acts.innerHTML = '<button type="button" class="ghost" id="ioFile">Open file</button><button type="button" class="primary" id="ioGo">Restore</button><input type="file" id="ioFileIn" accept=".json,application/json" hidden>';
  }
  $('dlgIO').showModal();
}
$('btnBackup').addEventListener('click', () => openIO('backup'));
$('btnRestore').addEventListener('click', () => openIO('restore'));
$('ioClose').addEventListener('click', () => $('dlgIO').close());
function cleanEntry(x) {
  if (!x || typeof x.id !== 'string' || typeof x.iata !== 'string' || typeof x.beer !== 'string') return null;
  const ap = byIata.get(x.iata.toUpperCase());
  return {id: x.id, created: +x.created || Date.now(), iata: x.iata.slice(0, 3).toUpperCase(),
    apName: String(x.apName || ap?.[1] || ''), apCity: String(x.apCity || ap?.[2] || ''), apCountry: /^[A-Z]{2}$/.test(x.apCountry) ? x.apCountry : (ap?.[3] || ''), lat: +x.lat || ap?.[4] || 0, lon: +x.lon || ap?.[5] || 0,
    beer: x.beer.slice(0, 120) || '?', rating: Math.min(5, Math.max(1, Math.round(+x.rating) || 3)), date: /^\d{4}-\d\d-\d\d$/.test(x.date) ? x.date : today(), price: String(x.price || '').slice(0, 30), volumeMl: cleanMl(x.volumeMl), note: String(x.note || '').slice(0, 500),
    photo: typeof x.photo === 'string' && x.photo.startsWith('data:image/') ? x.photo : null,
    verified: x.verified === true, distanceKm: Number.isFinite(+x.distanceKm) && x.distanceKm !== null ? +x.distanceKm : null};
}
async function importList(list, onProgress) {
  let n = 0, failed = 0;
  for (const x of list) {
    const c = cleanEntry(x); if (!c) continue;
    if (CLOUD && !/^[0-9a-f-]{36}$/i.test(c.id)) c.id = newId();
    try { const saved = await saveEntry(c, entries.find(y => y.id === c.id)); entries = entries.filter(y => y.id !== saved.id).concat(saved); n++; }
    catch { failed++; }
    onProgress?.(n + failed, list.length);
  }
  return {n, failed};
}
$('ioActs').addEventListener('click', async e => {
  const id = e.target.id;
  if (id === 'ioCopy') { try { await navigator.clipboard.writeText($('ioText').value); toast('Copied.'); } catch { $('ioText').select(); toast('Select all and copy it by hand.'); } }
  if (id === 'ioDl') {
    try { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([$('ioText').value], {type: 'application/json'})); a.download = `beer-high-club-${today()}.json`; document.body.appendChild(a); a.click(); a.remove(); }
    catch { toast('Download is blocked here. Use Copy instead.'); }
  }
  if (id === 'ioFile') $('ioFileIn').click();
  if (id === 'ioGo') {
    let data; try { data = JSON.parse($('ioText').value); } catch { $('ioErr').textContent = 'That does not look like a backup.'; $('ioErr').hidden = false; return; }
    const list = Array.isArray(data) ? data : data.entries;
    if (!Array.isArray(list)) { $('ioErr').textContent = 'No beers found in that backup.'; $('ioErr').hidden = false; return; }
    e.target.disabled = true; e.target.textContent = 'Restoring…';
    const {n, failed} = await importList(list);
    $('dlgIO').close(); render(); fitShown(); toast(`Restored ${n} beer${n === 1 ? '' : 's'}${failed ? `, ${failed} failed` : ''}.`);
  }
});
$('ioActs').addEventListener('change', async e => { if (e.target.id === 'ioFileIn' && e.target.files[0]) $('ioText').value = await e.target.files[0].text(); });

let tt;
function toast(m) { const t = $('toast'); t.textContent = m; t.hidden = false; clearTimeout(tt); tt = setTimeout(() => t.hidden = true, 3000); }

// ---------- Cloud: sign in, profile, friends ----------
const INVITE_KEY = 'bhc.invite';
const pendingInvite = () => { try { return localStorage.getItem(INVITE_KEY); } catch { return null; } };
{ // remember ?invite=CODE until signed in
  const code = new URLSearchParams(location.search).get('invite');
  if (code) { try { localStorage.setItem(INVITE_KEY, code); } catch {} history.replaceState(null, '', location.pathname + location.hash); }
}

function showAuth(html) { const b = $('authBox'); b.innerHTML = html; b.hidden = !html; }
function showSignIn(sent) {
  const inv = pendingInvite();
  showAuth(sent ? `<h2>Check your email</h2><p>We sent a sign-in link to <b>${esc(sent)}</b>. Open it on this device to get in.</p><form><button type="button" class="ghost" id="authBack">Use another email</button></form>`
    : `<h2>${inv ? "You're invited!" : 'Join the club'}</h2><p>${inv ? 'Sign in to join your friend in the Beer-high club and compare airport beers.' : 'Collect every airport you have a beer at, and compare maps with friends.'}</p>
      <form id="authForm"><label>Your email<input id="authEmail" type="email" autocomplete="email" required placeholder="you@example.com"></label>
      <button type="submit" class="primary">Email me a sign-in link</button><p class="err" id="authErr" hidden></p>
      <p class="hint">No password needed. We only use your email to sign you in.</p></form>`);
}
$('authBox').addEventListener('submit', async e => {
  e.preventDefault();
  if (e.target.id === 'authForm') {
    const email = $('authEmail').value.trim(); if (!email) return;
    const btn = e.target.querySelector('button'); btn.disabled = true; btn.textContent = 'Sending…';
    const {error} = await sb.auth.signInWithOtp({email, options: {emailRedirectTo: location.origin + location.pathname}});
    if (error) { btn.disabled = false; btn.textContent = 'Email me a sign-in link'; $('authErr').textContent = error.message; $('authErr').hidden = false; return; }
    showSignIn(email);
  }
  if (e.target.id === 'profForm') {
    const name = $('profName').value.trim(), handle = $('profHandle').value.trim().toLowerCase().replace(/^@/, '');
    const err = m => { $('profErr').textContent = m; $('profErr').hidden = false; };
    if (!name) return err('Pick a name your friends will recognise.');
    if (!/^[a-z0-9_]{3,20}$/.test(handle)) return err('Handles are 3–20 letters, numbers or _.');
    const {data, error} = await sb.from('profiles').insert({id: uid, display_name: name, handle}).select().single();
    if (error) return err(/duplicate|unique/i.test(error.message) ? 'That handle is taken. Try another.' : error.message);
    me = data; people.set(uid, me); showAuth('');
    await afterProfile();
  }
});
$('authBox').addEventListener('click', e => { if (e.target.id === 'authBack') showSignIn(); });

function showProfileSetup() {
  const guess = (signedInEmail.split('@')[0] || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
  showAuth(`<h2>Welcome aboard</h2><p>Pick how your friends will see you.</p>
    <form id="profForm"><label>Name<input id="profName" maxlength="40" autocomplete="nickname" placeholder="e.g. Casper"></label>
    <label>Handle<input id="profHandle" maxlength="21" autocomplete="off" value="${esc(guess)}" placeholder="e.g. casper"></label>
    <button type="submit" class="primary">Start collecting</button><p class="err" id="profErr" hidden></p></form>`);
}

async function loadSocial() {
  const {data: fr} = await sb.from('friendships').select('*');
  friendRows = fr || [];
  const ids = [...new Set(friendRows.flatMap(f => [f.user_a, f.user_b]))];
  if (ids.length) { const {data: ps} = await sb.from('profiles').select('id,handle,display_name').in('id', ids); (ps || []).forEach(p => people.set(p.id, p)); }
  if (me) people.set(uid, me);
}
async function loadCheckins() {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const {data, error} = await sb.from('checkins').select('*').order('created_at', {ascending: false}).range(from, from + 999);
    if (error) throw error;
    rows.push(...data); if (data.length < 1000) break;
  }
  const all = rows.map(fromRow);
  await signPhotos(all);
  entries = all.filter(e => e.user === uid);
  others = all.filter(e => e.user !== uid);
}
async function afterProfile() {
  const inv = pendingInvite();
  if (inv) {
    try { localStorage.removeItem(INVITE_KEY); } catch {}
    const {data, error} = await sb.rpc('accept_invite', {code: inv});
    if (error) toast(error.message);
    else if (data?.[0] && data[0].id !== uid) toast(`You and ${data[0].display_name} are now friends!`);
  }
  await loadSocial();
  try { await loadCheckins(); } catch (ex) { toast('Could not load beers: ' + ex.message); }
  try { await loadReactions(); } catch {}
  $('storeNote').textContent = `Signed in as ${me.display_name} (@${me.handle}).`;
  $('btnSignOut').hidden = false;
  render(); fitShown();
  offerLocalMove();
}
async function offerLocalMove() {
  let localList = [];
  try { localList = await local.all(); } catch {}
  const b = $('banner');
  if (!localList.length) { b.hidden = true; return; }
  b.innerHTML = `<p>${localList.length} beer${localList.length === 1 ? '' : 's'} saved on this device before you signed in. Move them to your account?</p><button type="button" class="primary" id="moveYes">Move them</button><button type="button" class="ghost" id="moveNo">Not now</button>`;
  b.hidden = false;
  b.onclick = async e => {
    if (e.target.id === 'moveNo') { b.hidden = true; return; }
    if (e.target.id !== 'moveYes') return;
    e.target.disabled = true;
    const {n, failed} = await importList(localList.map(x => ({...x, id: newId()})), (i, t) => { e.target.textContent = `Moving ${i}/${t}…`; });
    if (!failed) for (const x of localList) await local.del(x.id);
    b.hidden = true; render(); fitShown();
    toast(`Moved ${n} beer${n === 1 ? '' : 's'} to your account${failed ? `. ${failed} failed and stay on this device` : ''}.`);
  };
}
let handledSession = false;
async function onSession(session) {
  const newUid = session?.user?.id || null;
  if (handledSession && newUid === uid) return;
  handledSession = true; uid = newUid; signedInEmail = session?.user?.email || '';
  me = null; entries = []; others = []; cheers = new Map(); comments = new Map(); people = new Map(); friendRows = []; viewing = null; selected = null;
  if (!uid) { $('btnSignOut').hidden = true; $('banner').hidden = true; $('storeNote').textContent = 'Sign in to save your beers to your account.'; showSignIn(); render(); return; }
  showAuth('<h2>Loading…</h2>');
  const {data, error} = await sb.from('profiles').select('*').eq('id', uid).maybeSingle();
  if (error) { showAuth(`<h2>Something went wrong</h2><p>${esc(error.message)}</p>`); return; }
  if (!data) { render(); return showProfileSetup(); }
  me = data; people.set(uid, me); showAuth('');
  await afterProfile();
}
$('btnSignOut').addEventListener('click', async () => { await sb.auth.signOut(); });

function loadScript(src) {
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
}

addEventListener('claude:export', e => e.detail?.setRows?.('#list', [...entries].sort((a, b) => b.date.localeCompare(a.date)).map(x => {
  const ap = apOf(x);
  return {Date: x.date, Airport: x.iata, 'Airport name': ap[1], City: ap[2], Country: regionName(ap[3]), Beer: x.beer, Rating: x.rating, 'Volume (cl)': x.volumeMl ? x.volumeMl / 10 : '', Price: x.price || '', Note: x.note || ''};
})));

// ---------- Start ----------
setVB();
if (!CLOUD) {
  local.all().then(list => {
    entries = (list || []).filter(x => x && x.id && x.iata);
    if (local.mode === 'ls') $('storeNote').textContent = 'Your log is saved in this browser only (basic storage, keep photos few). Use Back up to keep a copy.';
    render(); fitShown(false);
  }).catch(() => { $('storeNote').textContent = 'This browser is not letting the app save. Your beers will be lost when you close the page.'; render(); });
} else {
  $('storeNote').textContent = 'Connecting…';
  render();
  loadScript(SUPABASE_JS).then(async () => {
    sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey);
    sb.auth.onAuthStateChange((_ev, session) => { setTimeout(() => onSession(session), 0); });
    const {data} = await sb.auth.getSession();
    await onSession(data.session);
  }).catch(() => { showAuth('<h2>Can\'t reach the club</h2><p>Check your internet connection and reload the page.</p>'); $('storeNote').textContent = ''; });
}
}
