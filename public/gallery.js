import { W, H, loadFrames, timeline, drawFrame, player } from './render.js';
import { likeButton, reportButton, copyLink, downloadButtons, closeOnClickOutside } from './social.js';

const $ = (id) => document.getElementById(id);
const PAGE = 36;

let frames = null;
let sort = 'new';
let cursor = null; // the oldest id shown for "new", how many are shown for "top"
let current = null;
const cards = new Map(); // id -> the like button on its card

function loadHole(id) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = `/gallery/${id}.webp`;
  });
}

function addCard(c) {
  const card = document.createElement('div');
  card.className = 'card';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'shot';
  btn.setAttribute('aria-label', `Play GIF #${c.id}`);
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  btn.append(canvas);
  const like = likeButton(c);
  cards.set(c.id, like);
  card.append(btn, like);
  $('gallery').append(card);

  const hole = loadHole(c.id);
  hole.then((img) => {
    if (c.frames) img.picFrames = c.frames;
    // the thumbnail is the fully open last frame
    const list = timeline(frames, { intro: false, hold: 0 });
    drawFrame(canvas.getContext('2d'), list[list.length - 1], img);
  }).catch(() => card.remove());
  btn.addEventListener('click', async () => {
    const img = await hole;
    if (c.frames) img.picFrames = c.frames;
    open(c, img);
  });
}

async function loadMore() {
  $('more').disabled = true;
  let q = `limit=${PAGE}&sort=${sort}`;
  if (cursor !== null) q += sort === 'top' ? `&offset=${cursor}` : `&before=${cursor}`;
  const r = await fetch(`/api/gallery?${q}`);
  const { creations, total } = await r.json();
  if (total) $('count').textContent = `${total} deer so far.`;
  creations.forEach(addCard);
  if (creations.length) cursor = sort === 'top' ? (cursor || 0) + creations.length : creations[creations.length - 1].id;
  $('more').hidden = creations.length < PAGE;
  $('more').disabled = false;
  $('empty').hidden = $('gallery').children.length > 0;
}

function setSort(next) {
  if (next === sort) return;
  sort = next;
  for (const b of document.querySelectorAll('.sort button')) b.setAttribute('aria-pressed', String(b.dataset.sort === sort));
  $('gallery').replaceChildren();
  cards.clear();
  cursor = null;
  loadMore();
}

function open(c, hole) {
  current?.player.stop();
  const settings = { intro: !!c.intro, hold: c.hold, speed: c.speed, boomerang: !!c.boomerang };
  current = { c, hole, settings, player: player($('viewerCanvas'), frames, () => hole, () => settings) };
  $('viewerMeta').textContent = `#${c.id}, made ${new Date(c.ts * 1000).toLocaleDateString('en', { dateStyle: 'medium' })}`;
  $('viewerLike').replaceChildren(reportButton(c), likeButton(c, () => cards.get(c.id)?.refresh()));
  $('viewerPage').href = `/g/${c.id}`;
  $('viewer').showModal();
}

$('viewer').addEventListener('close', () => {
  current?.player.stop();
  current = null;
});
$('viewerClose').addEventListener('click', () => $('viewer').close());
closeOnClickOutside($('viewer'));
$('viewerCopy').addEventListener('click', () => current && copyLink(current.c.id, $('viewerCopy')));
downloadButtons($('viewerDownload'), $('viewerMp4'), () => current && { id: current.c.id, frames, hole: current.hole, settings: current.settings });
for (const b of document.querySelectorAll('.sort button')) b.addEventListener('click', () => setSort(b.dataset.sort));
$('more').addEventListener('click', loadMore);
$('random').addEventListener('click', async () => {
  const r = await fetch('/api/gallery/random').catch(() => null);
  if (!r?.ok) return;
  const c = await r.json();
  const img = await loadHole(c.id);
  if (c.frames) img.picFrames = c.frames;
  open(c, img);
});

loadFrames().then((f) => {
  frames = f;
  loadMore();
});
