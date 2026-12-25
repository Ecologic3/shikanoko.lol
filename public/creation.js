import { loadFrames, player } from './render.js';
import { likeButton, reportButton, copyLink, downloadButtons } from './social.js';

const $ = (id) => document.getElementById(id);
const id = Number(document.body.dataset.id);
let it = null;

function loadHole() {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = `/gallery/${id}.webp`;
  });
}

Promise.all([loadFrames(), loadHole(), fetch(`/api/gallery/${id}`).then((r) => r.json())]).then(([frames, hole, c]) => {
  if (c.frames) hole.picFrames = c.frames;
  const settings = { intro: !!c.intro, hold: c.hold, speed: c.speed, boomerang: !!c.boomerang };
  it = { id, frames, hole, settings };
  player($('canvas'), frames, () => hole, () => settings);
  $('like').append(likeButton(c));
  $('report').append(reportButton(c));
  $('made').textContent = `Made ${new Date(c.ts * 1000).toLocaleDateString('en', { dateStyle: 'long' })}.`;
});

$('copy').addEventListener('click', () => copyLink(id, $('copy')));
downloadButtons($('download'), $('mp4'), () => it);
