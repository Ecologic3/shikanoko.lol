// Shared by the maker page and the admin gallery: loads the deer frames,
// composites a "hole image" under them and encodes the GIF.
import { GIFEncoder, quantize, applyPalette } from './vendor/gifenc.esm.js';
import { Muxer, ArrayBufferTarget } from './vendor/mp4-muxer.mjs';

// Frame size of the deer animation.
export const W = 498;
export const H = 282;

// Exact bounding box of every transparent pixel across the 16 opening frames.
// Whatever is drawn here shows through the hole, nothing outside it ever does.
export const HOLE = { x: 163, y: 8, w: 173, h: 274 };

// The source GIF runs at 40 ms per frame. The 16 opening frames were cut from
// every second source frame, so each of them lasts 80 ms.
const INTRO_COUNT = 24;
const INTRO_DELAY = 40;
const OPEN_COUNT = 16;
const OPEN_DELAY = 80;

const pad = (n) => String(n).padStart(2, '0');

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Could not load ${src}`));
    img.src = src;
  });
}

let framesPromise = null;

export function loadFrames() {
  if (!framesPromise) {
    const url = (name) => new URL(`frames/${name}.webp`, import.meta.url).href;
    const intro = [];
    const open = [];
    for (let i = 0; i < INTRO_COUNT; i++) intro.push(loadImage(url(`intro-${pad(i)}`)));
    for (let i = 0; i < OPEN_COUNT; i++) open.push(loadImage(url(`open-${pad(i)}`)));
    framesPromise = Promise.all([Promise.all(intro), Promise.all(open)]).then(([a, b]) => ({ intro: a, open: b }));
  }
  return framesPromise;
}

// List of { frame, open, delay } for one loop of the animation.
export function timeline(frames, { intro, hold }) {
  const out = [];
  if (intro) {
    for (const f of frames.intro) out.push({ frame: f, open: false, delay: INTRO_DELAY });
  }
  frames.open.forEach((f, i) => {
    out.push({ frame: f, open: true, delay: OPEN_DELAY + (i === OPEN_COUNT - 1 ? hold : 0) });
  });
  return out;
}

// Draws one finished frame: the hole image (HOLE.w x HOLE.h) under the deer.
export function drawFrame(g, item, holeImage) {
  if (item.open) {
    g.clearRect(0, 0, W, H);
    g.drawImage(holeImage, HOLE.x, HOLE.y, HOLE.w, HOLE.h);
  }
  g.drawImage(item.frame, 0, 0, W, H);
}

const nextPaint = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

// GIF pixels are either fully see-through or not at all: below this alpha they become see-through.
const CLEAR_BELOW = 128;

// True when some of the hole image is see-through (a transparent background or picture).
function hasClearPixels(holeImage) {
  const c = document.createElement('canvas');
  c.width = HOLE.w;
  c.height = HOLE.h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(holeImage, 0, 0, HOLE.w, HOLE.h);
  const { data } = g.getImageData(0, 0, HOLE.w, HOLE.h);
  for (let p = 3; p < data.length; p += 4) if (data[p] < CLEAR_BELOW) return true;
  return false;
}

// Encodes the whole loop to a GIF Blob. onProgress gets 0..1.
export async function encodeGif(frames, holeImage, settings, onProgress = () => {}) {
  const list = timeline(frames, settings);
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d', { willReadFrequently: true });
  const gif = GIFEncoder();
  // With see-through pixels every frame is cleared before the next one is drawn,
  // otherwise the previous frame would show through the hole.
  const clear = hasClearPixels(holeImage);
  for (let i = 0; i < list.length; i++) {
    drawFrame(g, list[i], holeImage);
    const { data } = g.getImageData(0, 0, W, H);
    if (!clear) {
      const palette = quantize(data, 256);
      gif.writeFrame(applyPalette(data, palette), W, H, { palette, delay: list[i].delay });
    } else {
      // 255 colours for the picture, the last palette slot for "see-through"
      const palette = quantize(data, 255);
      const index = applyPalette(data, palette);
      const transparentIndex = palette.length;
      palette.push([0, 0, 0]);
      for (let px = 0; px < index.length; px++) {
        if (data[px * 4 + 3] < CLEAR_BELOW) index[px] = transparentIndex;
      }
      gif.writeFrame(index, W, H, { palette, delay: list[i].delay, transparent: true, transparentIndex, dispose: 2 });
    }
    onProgress((i + 1) / list.length);
    if (i % 4 === 3) await nextPaint();
  }
  gif.finish();
  return new Blob([gif.bytesView()], { type: 'image/gif' });
}

// H.264 baseline, 498 x 282 (both even, as the format needs).
const MP4_CONFIG = { codec: 'avc1.42001f', width: W, height: H, bitrate: 2_500_000, framerate: 25 };

// True when this browser can encode MP4 (WebCodecs with H.264).
export async function mp4Supported() {
  if (!('VideoEncoder' in window)) return false;
  try {
    return (await VideoEncoder.isConfigSupported(MP4_CONFIG)).supported === true;
  } catch {
    return false;
  }
}

// Encodes the whole loop to an MP4 Blob, with the same frames and timing as the GIF.
export async function encodeMp4(frames, holeImage, settings, onProgress = () => {}) {
  const list = timeline(frames, settings);
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d');
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width: W, height: H },
    fastStart: 'in-memory',
  });
  let failure = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => { failure = e; },
  });
  encoder.configure(MP4_CONFIG);
  let t = 0; // microseconds
  for (let i = 0; i < list.length; i++) {
    drawFrame(g, list[i], holeImage);
    // MP4 has no see-through pixels: put black behind a transparent background
    g.globalCompositeOperation = 'destination-over';
    g.fillStyle = '#000';
    g.fillRect(0, 0, W, H);
    g.globalCompositeOperation = 'source-over';
    const duration = list[i].delay * 1000;
    const vf = new VideoFrame(c, { timestamp: t, duration });
    encoder.encode(vf, { keyFrame: i === 0 });
    vf.close();
    t += duration;
    onProgress((i + 1) / list.length);
    if (i % 4 === 3) await nextPaint();
  }
  // MP4 players time the last frame from the gap before it, not its own length, so the
  // end pause would get cut short. A repeat of the last frame just before the end keeps it.
  const tail = new VideoFrame(c, { timestamp: t - 40_000, duration: 40_000 });
  encoder.encode(tail);
  tail.close();
  await encoder.flush();
  encoder.close();
  if (failure) throw failure;
  muxer.finalize();
  return new Blob([muxer.target.buffer], { type: 'video/mp4' });
}

// Plays the animation on a canvas. getHole() is asked for the hole image on
// every open frame, so live edits show up straight away.
export function player(canvas, frames, getHole, getSettings) {
  const g = canvas.getContext('2d');
  let list = timeline(frames, getSettings());
  let index = 0;
  let shownAt = 0;
  let pinned = false;
  let paused = false;
  let raf = 0;

  const render = () => {
    drawFrame(g, pinned ? list[list.length - 1] : list[index], getHole());
  };
  const tick = (now) => {
    if (!pinned && !paused) {
      if (!shownAt) shownAt = now;
      if (now - shownAt >= list[index].delay) {
        shownAt = now;
        index = (index + 1) % list.length;
        render();
      }
    }
    raf = requestAnimationFrame(tick);
  };
  render();
  raf = requestAnimationFrame(tick);

  return {
    // settings changed: rebuild the timeline
    update() {
      list = timeline(frames, getSettings());
      if (index >= list.length) index = 0;
      render();
    },
    render,
    // hold the fully open frame (while the user drags the image)
    pin(on) {
      pinned = on;
      render();
    },
    // stop on the current frame, or play on from it
    pause(on) {
      paused = on;
      shownAt = 0;
    },
    stop() {
      cancelAnimationFrame(raf);
    },
  };
}
