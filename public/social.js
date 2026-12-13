// Likes, links and downloads, shared by the gallery and the single creation page.
import { encodeGif, encodeMp4, mp4Supported } from './render.js';

const SVG = 'http://www.w3.org/2000/svg';

function heart() {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', 'M12 21s-7.5-4.6-9.6-9.3C.9 8.3 3 4.5 6.7 4.5c2.2 0 3.7 1.2 5.3 3.1 1.6-1.9 3.1-3.1 5.3-3.1 3.7 0 5.8 3.8 4.3 7.2C19.5 16.4 12 21 12 21z');
  svg.append(path);
  return svg;
}

// A like button bound to creation c ({ id, likes, liked }). Pressing it again takes the like back.
// Every button for the same creation stays in step through the onChange callback.
export function likeButton(c, onChange = () => {}) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'like';
  const count = document.createElement('span');
  b.append(heart(), count);
  const show = () => {
    count.textContent = String(c.likes);
    b.setAttribute('aria-pressed', String(!!c.liked));
    b.setAttribute('aria-label', `${c.liked ? 'Unlike' : 'Like'} number ${c.id}, ${c.likes} ${c.likes === 1 ? 'like' : 'likes'}`);
  };
  show();
  b.addEventListener('click', async (e) => {
    e.stopPropagation();
    b.disabled = true;
    const r = await fetch(`/api/creations/${c.id}/like`, { method: 'POST' }).catch(() => null);
    b.disabled = false;
    if (!r?.ok) {
      b.title = r?.status === 429 ? 'Too many likes for now, try again later' : 'That like did not go through';
      return;
    }
    const res = await r.json();
    c.liked = res.liked;
    c.likes = res.likes;
    b.title = '';
    show();
    onChange(c);
  });
  b.refresh = show;
  return b;
}

export function pageUrl(id) {
  return `${location.origin}/g/${id}`;
}

export async function copyLink(id, button) {
  const label = button.textContent;
  try {
    await navigator.clipboard.writeText(pageUrl(id));
    button.textContent = 'Link copied';
  } catch {
    button.textContent = 'Copy failed';
  }
  setTimeout(() => { button.textContent = label; }, 2000);
}

function save(blob, name) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// Wires a GIF and an MP4 download button. get() returns { id, frames, hole, settings } or null.
export function downloadButtons(gifButton, mp4Button, get) {
  mp4Supported().then((ok) => { mp4Button.hidden = !ok; });
  const run = (button, busyLabel, encode, ext) => async () => {
    const it = get();
    if (!it) return;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = busyLabel;
    try {
      save(await encode(it.frames, it.hole, it.settings), `shikanoko-${it.id}.${ext}`);
      button.textContent = label;
    } catch {
      button.textContent = 'Failed, try again';
      setTimeout(() => { button.textContent = label; }, 2500);
    }
    button.disabled = false;
  };
  gifButton.addEventListener('click', run(gifButton, 'Making GIF…', encodeGif, 'gif'));
  mp4Button.addEventListener('click', run(mp4Button, 'Making MP4…', encodeMp4, 'mp4'));
}
