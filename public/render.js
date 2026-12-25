// Shared by the maker page and the admin gallery: loads the deer frames,
// composites a "hole image" under them and encodes the GIF.
import { GIFEncoder, quantize, applyPalette } from './vendor/gifenc.esm.js';
import { Muxer, ArrayBufferTarget } from './vendor/mp4-muxer.mjs';

// Frame size of the deer animation (preview and MP4).
export const W = 1280;
export const H = 720;

// Output size for GIF downloads: sharp while staying friendly to Discord's 10 MB cap.
export const GIF_W = 960;
export const GIF_H = 540;

// Exact bounding box of every transparent pixel across the 16 opening frames.
// Whatever is drawn here shows through the hole, nothing outside it ever does.
export const HOLE = { x: 413, y: 17, w: 458, h: 703 };
// Previous 498x282 hole size, still supported for existing gallery creations.
const LEGACY_HOLE = { w: 173, h: 274 };
// Moving pictures are laid out as a grid so 56 frames stay under WebP/canvas size limits.
export const HOLE_GRID_COLS = 4;

// The source animation runs at 40 ms per intro frame and 80 ms per opening cel.
const INTRO_COUNT = 24;
const INTRO_DELAY = 40;
const OPEN_COUNT = 16;
const OPEN_DELAY = 80;

// A moving picture is kept as a grid of HOLE-sized tiles (or a 1-column strip for older
// creations), one frame per 80 ms of the animation. A single tile is a still picture.
// server/app.py keeps its own copy of these numbers and of timeline() below.
export const PIC_TICK = OPEN_DELAY;
export const MAX_PIC_FRAMES = 56;
export const MAX_HOLD = 3000;

function holeLayout(hole) {
  if (hole.width === LEGACY_HOLE.w && hole.height % LEGACY_HOLE.h === 0) {
    const rows = Math.max(1, Math.round(hole.height / LEGACY_HOLE.h));
    const count = hole.picFrames > 0 ? Math.min(hole.picFrames, rows) : rows;
    return { sw: LEGACY_HOLE.w, sh: LEGACY_HOLE.h, cols: 1, count };
  }
  if (hole.width % HOLE.w === 0 && hole.height % HOLE.h === 0) {
    const cols = Math.max(1, Math.round(hole.width / HOLE.w));
    const rows = Math.max(1, Math.round(hole.height / HOLE.h));
    const slots = cols * rows;
    const count = hole.picFrames > 0 ? Math.min(hole.picFrames, slots) : slots;
    return { sw: HOLE.w, sh: HOLE.h, cols, count };
  }
  const sh = Math.max(1, Math.round((hole.width * HOLE.h) / HOLE.w));
  const rows = Math.max(1, Math.round(hole.height / sh));
  const count = hole.picFrames > 0 ? Math.min(hole.picFrames, rows) : rows;
  return { sw: hole.width, sh, cols: 1, count };
}

// How many picture frames a hole image holds.
export const picCount = (hole) => holeLayout(hole).count;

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
    const url = (name) => new URL(`frames/${name}.webp?v=2`, import.meta.url).href;
    const intro = [];
    const open = [];
    for (let i = 0; i < INTRO_COUNT; i++) intro.push(loadImage(url(`intro-${pad(i)}`)));
    for (let i = 0; i < OPEN_COUNT; i++) open.push(loadImage(url(`open-${pad(i)}`)));
    framesPromise = Promise.all([Promise.all(intro), Promise.all(open)]).then(([a, b]) => ({ intro: a, open: b }));
  }
  return framesPromise;
}

// GIF delays count in 10 ms steps, and browsers slow anything under 20 ms down to 100 ms.
const scaled = (delay, speed) => Math.max(20, Math.round(delay / speed / 10) * 10);

// List of { frame, open, delay, pic } for one loop of the animation; pic is the picture frame
// to show (taken modulo the strip's length). pics is how many frames the picture has.
// speed 0.5-2 scales every delay; boomerang closes the head again at the end.
export function timeline(frames, { intro, hold, speed = 1, boomerang = false }, pics = 1) {
  const out = [];
  let pic = 0;
  const shut = (f) => out.push({ frame: f, open: false, delay: INTRO_DELAY, pic: 0 });
  const open = (f, delay) => out.push({ frame: f, open: true, delay, pic: pic++ });
  if (intro) frames.intro.forEach(shut);
  frames.open.forEach((f, i) => {
    // a still picture holds on one long frame; a moving one keeps moving through the pause
    open(f, OPEN_DELAY + (i === OPEN_COUNT - 1 && pics === 1 ? hold : 0));
  });
  if (pics > 1 && hold > 0) {
    const steps = Math.ceil(hold / PIC_TICK);
    for (let j = 0; j < steps; j++) open(frames.open[OPEN_COUNT - 1], j < steps - 1 ? PIC_TICK : hold - PIC_TICK * (steps - 1));
  }
  if (boomerang) {
    // back through the opening (and the fade-in), without repeating the frame the loop starts on
    for (let i = OPEN_COUNT - 2; i >= (intro ? 0 : 1); i--) open(frames.open[i], OPEN_DELAY);
    if (intro) for (let i = INTRO_COUNT - 1; i >= 1; i--) shut(frames.intro[i]);
  }
  for (const item of out) item.delay = scaled(item.delay, speed);
  return out;
}

// Draws one finished frame: picture frame item.pic of the hole image under the deer.
export function drawFrame(g, item, holeImage) {
  if (item.open) {
    g.clearRect(0, 0, W, H);
    const { sw, sh, cols, count } = holeLayout(holeImage);
    const idx = item.pic % count;
    const sx = (idx % cols) * sw;
    const sy = Math.floor(idx / cols) * sh;
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(holeImage, sx, sy, sw, sh, HOLE.x, HOLE.y, HOLE.w, HOLE.h);
  }
  g.drawImage(item.frame, 0, 0, W, H);
}

// The frame to hold while the picture is being moved: fully open.
const openedItem = (list) => list.find((it) => it.open && it.pic === OPEN_COUNT - 1) || list[list.length - 1];

const nextPaint = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

// GIF pixels are either fully see-through or not at all: below this alpha they become see-through.
const CLEAR_BELOW = 128;

// True when any active tile of the hole image is see-through (a transparent background or picture).
function hasClearPixels(holeImage) {
  const { sw, sh, cols, count } = holeLayout(holeImage);
  const c = document.createElement('canvas');
  c.width = sw;
  c.height = sh;
  const g = c.getContext('2d', { willReadFrequently: true });
  for (let i = 0; i < count; i++) {
    const sx = (i % cols) * sw;
    const sy = Math.floor(i / cols) * sh;
    g.clearRect(0, 0, sw, sh);
    g.drawImage(holeImage, sx, sy, sw, sh, 0, 0, sw, sh);
    const { data } = g.getImageData(0, 0, sw, sh);
    for (let p = 3; p < data.length; p += 4) if (data[p] < CLEAR_BELOW) return true;
  }
  return false;
}

// Encodes the whole loop to a GIF Blob at GIF_W x GIF_H. onProgress gets 0..1.
export async function encodeGif(frames, holeImage, settings, onProgress = () => {}) {
  const list = timeline(frames, settings, picCount(holeImage));
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d');
  const out = document.createElement('canvas');
  out.width = GIF_W;
  out.height = GIF_H;
  const og = out.getContext('2d', { willReadFrequently: true });
  og.imageSmoothingEnabled = true;
  og.imageSmoothingQuality = 'high';
  const gif = GIFEncoder();
  // With see-through pixels every frame is cleared before the next one is drawn,
  // otherwise the previous frame would show through the hole.
  const clear = hasClearPixels(holeImage);
  for (let i = 0; i < list.length; i++) {
    drawFrame(g, list[i], holeImage);
    og.clearRect(0, 0, GIF_W, GIF_H);
    og.drawImage(c, 0, 0, GIF_W, GIF_H);
    const { data } = og.getImageData(0, 0, GIF_W, GIF_H);
    if (!clear) {
      const palette = quantize(data, 256);
      gif.writeFrame(applyPalette(data, palette), GIF_W, GIF_H, { palette, delay: list[i].delay });
    } else {
      // 255 colours for the picture, the last palette slot for "see-through"
      const palette = quantize(data, 255);
      const index = applyPalette(data, palette);
      const transparentIndex = palette.length;
      palette.push([0, 0, 0]);
      for (let px = 0; px < index.length; px++) {
        if (data[px * 4 + 3] < CLEAR_BELOW) index[px] = transparentIndex;
      }
      gif.writeFrame(index, GIF_W, GIF_H, { palette, delay: list[i].delay, transparent: true, transparentIndex, dispose: 2 });
    }
    onProgress((i + 1) / list.length);
    if (i % 4 === 3) await nextPaint();
  }
  gif.finish();
  return new Blob([gif.bytesView()], { type: 'image/gif' });
}

// H.264 720p (Level 3.1, High then Baseline), plays everywhere. Firefox has no
// H.264 encoder of its own: without Cisco's OpenH264 plugin it claims support and then fails.
// VP9 is royalty-free, so Firefox always has it; it is used only where H.264 really fails.
const MP4_CODECS = [
  { mux: 'avc', config: { codec: 'avc1.64001f', width: W, height: H, bitrate: 5_000_000, framerate: 25 } },
  { mux: 'avc', config: { codec: 'avc1.42001f', width: W, height: H, bitrate: 5_000_000, framerate: 25 } },
  { mux: 'vp9', config: { codec: 'vp09.00.31.08', width: W, height: H, bitrate: 5_000_000, framerate: 25 } },
];

// A strong colour to test with: a wrong colour matrix shifts it visibly.
const TEST_RGB = [230, 60, 40];
// BT.601, for encoders that convert with it while saying BT.709 (Firefox's VP9 does: its frames
// play back with red 15 levels too bright, and its own decoder ignores the label, so trying the
// two labels there gives the same colour).
// Off by more than this from TEST_RGB means the reported label is wrong.
const LABEL_WRONG = 12;
const BT601 = { primaries: 'bt709', transfer: 'bt709', matrix: 'smpte170m', fullRange: false };

// Draws a decoded frame and returns the distance of its colour from TEST_RGB.
async function colourError(chunk, decoderConfig, colorSpace) {
  let frame = null;
  const decoder = new VideoDecoder({ output: (f) => { frame = f; }, error: () => {} });
  decoder.configure({ ...decoderConfig, colorSpace });
  decoder.decode(chunk);
  await decoder.flush();
  decoder.close();
  if (!frame) return Infinity;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(frame, 0, 0, W, H);
  frame.close();
  const px = g.getImageData(W / 2, H / 2, 1, 1).data;
  return TEST_RGB.reduce((sum, v, i) => sum + Math.abs(v - px[i]), 0);
}

// Encodes one frame with config, to see that the browser can really do it, not just says so.
// Returns the colour space to write into the file (some encoders report the wrong one), or null.
async function tryEncode(config) {
  if (!(await VideoEncoder.isConfigSupported(config)).supported) return null;
  let chunk = null;
  let meta = null;
  let failed = false;
  const encoder = new VideoEncoder({ output: (ch, m) => { chunk = ch; meta = m; }, error: () => { failed = true; } });
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = `rgb(${TEST_RGB.join(',')})`;
  g.fillRect(0, 0, W, H);
  const frame = new VideoFrame(c, { timestamp: 0 });
  try {
    encoder.configure(config);
    encoder.encode(frame, { keyFrame: true });
    await encoder.flush();
  } catch {
    failed = true;
  }
  frame.close();
  if (encoder.state !== 'closed') encoder.close();
  if (failed || !chunk) return null;
  const reported = meta?.decoderConfig?.colorSpace || BT601;
  // play the frame back with what the encoder said; if that looks wrong, label it BT.601
  try {
    const decoderConfig = meta.decoderConfig;
    const asReported = await colourError(chunk, decoderConfig, reported);
    const as601 = await colourError(chunk, decoderConfig, BT601);
    return asReported > LABEL_WRONG && as601 <= asReported ? BT601 : reported;
  } catch {
    return reported;
  }
}

let mp4Codec = null;

// The first codec this browser can really make an MP4 with, or null.
function pickMp4Codec() {
  if (!mp4Codec) {
    mp4Codec = (async () => {
      if (!('VideoEncoder' in window)) return null;
      for (const codec of MP4_CODECS) {
        const colorSpace = await tryEncode(codec.config).catch(() => null);
        if (colorSpace) return { ...codec, colorSpace };
      }
      return null;
    })();
  }
  return mp4Codec;
}

// True when this browser can encode an MP4.
export async function mp4Supported() {
  return (await pickMp4Codec()) !== null;
}

// Encodes the whole loop to an MP4 Blob, with the same frames and timing as the GIF.
export async function encodeMp4(frames, holeImage, settings, onProgress = () => {}) {
  const list = timeline(frames, settings, picCount(holeImage));
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d');
  const codec = await pickMp4Codec();
  if (!codec) throw new Error('this browser cannot make MP4 files');
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: codec.mux, width: W, height: H },
    fastStart: 'in-memory',
  });
  let failure = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (meta?.decoderConfig) meta.decoderConfig = { ...meta.decoderConfig, colorSpace: codec.colorSpace };
      muxer.addVideoChunk(chunk, meta);
    },
    error: (e) => { failure = e; },
  });
  encoder.configure(codec.config);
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
  let list = timeline(frames, getSettings(), picCount(getHole()));
  let index = 0;
  let shownAt = 0;
  let pinned = false;
  let paused = false;
  let raf = 0;

  const render = () => {
    drawFrame(g, pinned ? openedItem(list) : list[index], getHole());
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
      list = timeline(frames, getSettings(), picCount(getHole()));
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
