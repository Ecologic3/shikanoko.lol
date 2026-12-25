import { W, H, loadFrames, timeline, drawFrame, encodeGif, player } from '/render.js';

const $ = (id) => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';
const fmt = new Intl.NumberFormat('en');
const regionName = new Intl.DisplayNames(['en'], { type: 'region' });

function countryName(cc) {
  if (!cc || cc === '??') return 'Unknown';
  try {
    return regionName.of(cc);
  } catch {
    return cc;
  }
}

function el(tag, attrs = {}, text) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text !== undefined) n.textContent = text;
  return n;
}

function svg(tag, attrs = {}) {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}

async function api(path, opts) {
  const r = await fetch(path, opts);
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
  return r.json();
}

const shortDay = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en', { month: 'short', day: 'numeric' });

// ---------- stats ----------

function tile(label, value, sub) {
  const t = el('div', { class: 'card tile' });
  t.append(el('div', { class: 'label' }, label), el('div', { class: 'value' }, fmt.format(value)));
  if (sub) t.append(el('div', { class: 'sub' }, sub));
  return t;
}

// Axis top split into 4 whole, round steps (counts never get 1.25 ticks).
function niceMax(v) {
  const raw = Math.max(1, v) / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5, 10]) {
    const step = m * p;
    if (step >= raw && Number.isInteger(step)) return step * 4;
  }
  return 40 * p;
}

// Single-series column chart with a hover tooltip on every day.
function columnChart(fig, rows, key, label, unit) {
  fig.querySelectorAll('svg, .tooltip').forEach((n) => n.remove());
  // drawn at the card's real width, so axis text stays at its true size
  const width = Math.max(260, Math.round(fig.clientWidth - 32));
  const height = 200;
  const left = 34;
  const bottom = 22;
  const plotW = width - left;
  const plotH = height - bottom - 6;
  const max = niceMax(Math.max(...rows.map((r) => r[key])));
  const root = svg('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `${label}, ${rows.length} days` });

  const grid = svg('g', { class: 'grid' });
  const axis = svg('g', { class: 'axis' });
  for (let i = 0; i <= 4; i++) {
    const v = (max / 4) * i;
    const y = 6 + plotH - (v / max) * plotH;
    grid.append(svg('line', { x1: left, x2: width, y1: y, y2: y }));
    const t = svg('text', { x: left - 6, y: y + 4, 'text-anchor': 'end' });
    t.textContent = fmt.format(v);
    axis.append(t);
  }
  root.append(grid, axis);

  const slot = plotW / rows.length;
  const barW = Math.max(1, Math.min(24, slot - 2));
  const labelEvery = Math.ceil(rows.length / Math.max(2, Math.floor(plotW / 70)));
  const tip = el('div', { class: 'tooltip', hidden: '' });

  rows.forEach((r, i) => {
    const x = left + slot * i + (slot - barW) / 2;
    const h = (r[key] / max) * plotH;
    const y = 6 + plotH - h;
    const hit = svg('rect', { class: 'hit', x: left + slot * i, y: 6, width: slot, height: plotH, tabindex: '0',
      'aria-label': `${shortDay(r.day)}: ${r[key]}` });
    const show = () => {
      tip.hidden = false;
      tip.textContent = `${shortDay(r.day)}: ${fmt.format(r[key])} ${unit}`;
      const box = root.getBoundingClientRect();
      const fbox = fig.getBoundingClientRect();
      const cx = box.left - fbox.left + ((x + barW / 2) / width) * box.width;
      const half = tip.offsetWidth / 2;
      tip.style.left = `${Math.min(fbox.width - half - 4, Math.max(half + 4, cx))}px`;
      tip.style.top = `${box.top - fbox.top + (Math.min(y, 6 + plotH - 4) / height) * box.height - 6}px`;
    };
    hit.addEventListener('mouseenter', show);
    hit.addEventListener('focus', show);
    hit.addEventListener('mouseleave', () => { tip.hidden = true; });
    hit.addEventListener('blur', () => { tip.hidden = true; });
    root.append(hit);
    if (h > 0) {
      // 4px rounded top, square at the baseline
      const rr = Math.min(4, barW / 2, h);
      const d = `M${x},${6 + plotH} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + barW - rr} Q${x + barW},${y} ${x + barW},${y + rr} V${6 + plotH} Z`;
      root.append(svg('path', { class: 'bar', d }));
    } else {
      root.append(svg('g'));
    }
    if (i % labelEvery === 0 || i === rows.length - 1) {
      if (i === rows.length - 1 && i % labelEvery !== 0 && i % labelEvery < labelEvery / 2) return;
      const t = svg('text', { x: left + slot * i + slot / 2, y: height - 4, 'text-anchor': 'middle' });
      t.textContent = rows.length === 1 ? 'Today' : shortDay(r.day);
      axis.append(t);
    }
  });
  fig.append(root, tip);
}

function dailyTable(rows) {
  const t = el('table');
  const head = el('tr');
  for (const h of ['Day', 'Visitors', 'Page views', 'GIFs made']) head.append(el('th', {}, h));
  t.append(head);
  for (const r of [...rows].reverse()) {
    const tr = el('tr');
    tr.append(el('td', {}, r.day));
    for (const k of ['visitors', 'views', 'creations']) tr.append(el('td', {}, fmt.format(r[k])));
    t.append(tr);
  }
  $('dailyTable').replaceChildren(t);
}

function topList(title, rows, nameFn = (n) => n) {
  const card = el('div', { class: 'card' });
  card.append(el('h3', {}, title));
  if (!rows.length) {
    card.append(el('p', { class: 'empty' }, 'No data yet.'));
    return card;
  }
  const max = rows[0].visitors || 1;
  for (const r of rows) {
    const row = el('div', { class: 'toprow', title: `${fmt.format(r.visitors)} visitors, ${fmt.format(r.views)} page views` });
    const track = el('div', { class: 'track' });
    const fill = el('div', { class: 'fill' });
    fill.style.width = `${(r.visitors / max) * 100}%`;
    track.append(fill);
    row.append(el('span', { class: 'name' }, nameFn(r.name)), el('span', { class: 'count' }, fmt.format(r.visitors)), track);
    card.append(row);
  }
  return card;
}

let lastStats = null;

function drawCharts() {
  if (!lastStats) return;
  columnChart($('viewsChart'), lastStats.daily, 'visitors', 'Visitors', 'visitors');
  columnChart($('creationsChart'), lastStats.daily, 'creations', 'GIFs made', 'GIFs');
}

let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(drawCharts, 150);
});

async function loadStats(days) {
  const s = await api(`api/stats?days=${days}`);
  lastStats = s;
  // the server never goes back further than the first day with data
  const range = s.days === 1 ? 'today' : `last ${s.days} days`;
  const t = s.totals;
  const rate = t.visitors ? Math.round((t.creations / t.visitors) * 100) : 0;
  $('tiles').replaceChildren(
    tile('Visitors', t.visitors, `${range}, unique per day`),
    tile('Page views', t.views, `${fmt.format(t.all_time_views)} all time`),
    tile('GIFs made', t.creations, `${fmt.format(t.all_time_creations)} all time`),
    tile('GIFs per 100 visitors', rate, range),
  );
  drawCharts();
  dailyTable(s.daily);
  $('tops').replaceChildren(
    topList('Countries', s.countries, countryName),
    topList('Coming from', s.referrers),
    topList('Browsers', s.browsers),
    topList('Systems', s.systems),
    topList('Devices', s.devices),
  );
}

// ---------- gallery ----------

let frames = null;
let oldest = null;
const holes = new Map();

function loadHole(id) {
  if (!holes.has(id)) {
    holes.set(id, new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = `creations/${id}.webp`;
    }));
  }
  return holes.get(id);
}

const when = (ts) => new Date(ts * 1000).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' });
const REASONS = { sexual: 'sexual or violent', hateful: 'hateful', private: 'private photo', other: 'other' };

// "2 reports: sexual or violent, private photo"
function reportText(c) {
  if (!c.reports) return '';
  const reasons = [...new Set((c.reasons || '').split(','))].map((r) => REASONS[r] || r);
  return `${c.reports} ${c.reports === 1 ? 'report' : 'reports'}: ${reasons.join(', ')}`;
}

function captionText(c) {
  const likes = c.likes ? `, ${c.likes} ${c.likes === 1 ? 'like' : 'likes'}` : '';
  return `${when(c.ts)}, ${countryName(c.country)}${c.public ? ', in gallery' : ', private'}${likes}`;
}

// The same creation can show twice, under Reported and under Creations: id -> its cards
const shown = new Map();

function refreshCards(id) {
  for (const { c, card, caption, flagged } of shown.get(id) || []) {
    if (!card.isConnected) continue;
    caption.textContent = captionText(c);
    flagged.textContent = reportText(c);
    flagged.hidden = !c.reports;
  }
}

async function addShot(c, into = $('gallery')) {
  const btn = el('button', { type: 'button', class: 'card shot', 'aria-label': `Creation from ${when(c.ts)}` });
  const canvas = el('canvas', { width: W, height: H });
  const caption = el('span', {}, captionText(c));
  const flagged = el('span', { class: 'flagged' }, reportText(c));
  flagged.hidden = !c.reports;
  btn.append(canvas, caption, flagged);
  if (!shown.has(c.id)) shown.set(c.id, []);
  shown.get(c.id).push({ c, card: btn, caption, flagged });
  btn.addEventListener('click', () => openViewer(c, btn));
  into.append(btn);
  const hole = await loadHole(c.id);
  if (c.frames) hole.picFrames = c.frames;
  const list = timeline(frames, { intro: false, hold: 0 });
  drawFrame(canvas.getContext('2d'), list[list.length - 1], hole);
}

async function loadReported() {
  const { creations } = await api('api/reported');
  $('reported').replaceChildren();
  for (const c of creations) addShot(c, $('reported'));
  $('reportedWrap').hidden = !creations.length;
}

// After a change to creation id: every card of it shows the new state, the Reported list is redone
function changedCreation(id, update) {
  for (const it of shown.get(id) || []) update(it.c);
  refreshCards(id);
  loadReported();
}

async function loadMore() {
  const q = oldest ? `&before=${oldest}` : '';
  const { creations } = await api(`api/creations?limit=48${q}`);
  for (const c of creations) addShot(c);
  if (creations.length) oldest = creations[creations.length - 1].id;
  $('more').hidden = creations.length < 48;
  $('galleryEmpty').hidden = !!$('gallery').children.length;
}

let current = null;

const viewerText = (c) => `Creation ${c.id}, made ${when(c.ts)} from ${countryName(c.country)}. ${c.intro ? 'With' : 'Without'} the fade-in, ${(c.hold / 1000).toFixed(1)} s pause at the end, ${c.speed}× speed${c.boomerang ? ', closes again' : ''}.${c.reports ? ` ${reportText(c)}.` : ''}`;

async function openViewer(c, card) {
  const hole = await loadHole(c.id);
  if (c.frames) hole.picFrames = c.frames;
  current?.player.stop();
  const settings = { intro: !!c.intro, hold: c.hold, speed: c.speed, boomerang: !!c.boomerang };
  current = { c, card, hole, settings, player: player($('viewerCanvas'), frames, () => hole, () => settings) };
  $('viewerMeta').textContent = viewerText(c);
  $('viewerPublic').textContent = c.public ? 'Hide from gallery' : 'Show in gallery';
  $('viewerDismiss').hidden = !c.reports;
  $('viewer').showModal();
}

$('viewer').addEventListener('close', () => {
  current?.player.stop();
  current = null;
});
$('viewerClose').addEventListener('click', () => $('viewer').close());
$('viewerDownload').addEventListener('click', async () => {
  if (!current) return;
  const b = $('viewerDownload');
  b.disabled = true;
  const blob = await encodeGif(frames, current.hole, current.settings);
  const a = el('a', { href: URL.createObjectURL(blob), download: `shikanoko-${current.c.id}.gif` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  b.disabled = false;
});
$('viewerDelete').addEventListener('click', async () => {
  if (!current || !confirm('Delete this creation for good?')) return;
  const { id } = current.c;
  await api(`api/creations/${id}`, { method: 'DELETE' });
  for (const { card } of shown.get(id) || []) card.remove();
  shown.delete(id);
  $('viewer').close();
  loadReported();
  $('galleryEmpty').hidden = !!$('gallery').children.length;
});
$('viewerPublic').addEventListener('click', async () => {
  if (!current) return;
  const { c } = current;
  const res = await api(`api/creations/${c.id}/public`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ public: !c.public }),
  });
  // hiding one clears its reports on the server too
  changedCreation(c.id, (x) => { x.public = res.public ? 1 : 0; if (!res.public) { x.reports = 0; x.reasons = null; } });
  $('viewerDismiss').hidden = !c.reports;
  $('viewerMeta').textContent = viewerText(c);
  $('viewerPublic').textContent = c.public ? 'Hide from gallery' : 'Show in gallery';
});
$('viewerDismiss').addEventListener('click', async () => {
  if (!current) return;
  const { c } = current;
  await api(`api/creations/${c.id}/reports`, { method: 'DELETE' });
  changedCreation(c.id, (x) => { x.reports = 0; x.reasons = null; });
  $('viewerDismiss').hidden = true;
  $('viewerMeta').textContent = viewerText(c);
});
$('more').addEventListener('click', loadMore);

// ---------- start ----------

let days = 30;
for (const b of document.querySelectorAll('.filters button')) {
  b.addEventListener('click', () => {
    days = Number(b.dataset.days);
    document.querySelectorAll('.filters button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    loadStats(days);
  });
}

loadStats(days);
loadFrames().then((f) => {
  frames = f;
  loadReported();
  loadMore();
});
