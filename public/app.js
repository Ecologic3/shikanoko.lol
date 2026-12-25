import { GIF_W, GIF_H, HOLE, HOLE_GRID_COLS, PIC_TICK, MAX_PIC_FRAMES, loadFrames, encodeGif, encodeMp4, mp4Supported, player } from './render.js';
import { copyLink } from './social.js';

// Uploaded images are scaled down to this before use, plenty for the 720p hole.
const MAX_SOURCE_SIDE = 1600;
// Moving pictures keep one frame per PIC_TICK, so they are kept smaller.
const MAX_MOVING_SIDE = 720;
const MAX_SECONDS = ((MAX_PIC_FRAMES * PIC_TICK) / 1000).toFixed(1);

const $ = (id) => document.getElementById(id);
const els = {
  canvas: $('preview'),
  dropzone: $('dropzone'),
  stageHint: $('stageHint'),
  file: $('file'),
  fileName: $('fileName'),
  framing: $('framing'),
  zoom: $('zoom'),
  fitCover: $('fitCover'),
  fitContain: $('fitContain'),
  bg: $('bg'),
  clear: $('clear'),
  flip: $('flip'),
  rotate: $('rotate'),
  pause: $('pause'),
  speed: $('speed'),
  speedOut: $('speedOut'),
  boomerang: $('boomerang'),
  intro: $('intro'),
  public: $('public'),
  hold: $('hold'),
  holdOut: $('holdOut'),
  make: $('make'),
  progress: $('progress'),
  result: $('result'),
  resultImg: $('resultImg'),
  resultSize: $('resultSize'),
  downloadMp4: $('downloadMp4'),
  saved: $('saved'),
  savedText: $('savedText'),
  savedActions: $('savedActions'),
  copyLink: $('copyLink'),
  unpublish: $('unpublish'),
  download: $('download'),
  share: $('share'),
};

const state = {
  frames: null,
  player: null,
  source: null, // the user's picture: a list of canvases, one per PIC_TICK when it moves
  reading: 0, // counts files being read, so a slow one can't replace a newer one
  name: 'shikanoko',
  zoom: 0, // log2 multiplier on top of the "cover" scale
  offX: 0, // offset of the image centre from the hole centre, in frame pixels
  offY: 0,
  flip: false, // mirrored left to right
  turns: 0, // quarter turns clockwise
  dragging: null,
  resultUrl: null,
  resultFile: null,
  creation: null, // { id, key } of the last saved creation, the key only lives in this tab
  mp4: false,
  busy: false,
};

// The hole image: exactly what shows through the deer's head.
const hole = document.createElement('canvas');
hole.width = HOLE.w;
hole.height = HOLE.h;
const holeCtx = hole.getContext('2d');

// Before a picture is chosen the opening shows a fawn's dappled coat.
function drawPlaceholder() {
  holeCtx.fillStyle = '#b8783f';
  holeCtx.fillRect(0, 0, HOLE.w, HOLE.h);
  holeCtx.fillStyle = '#fbf3e4';
  const sx = HOLE.w / 173;
  const sy = HOLE.h / 274;
  const spots = [
    [30, 40, 9], [78, 26, 7], [126, 44, 10], [52, 88, 8], [104, 98, 11], [150, 92, 7],
    [24, 140, 10], [74, 150, 7], [128, 150, 9], [46, 200, 8], [98, 208, 10], [148, 200, 8],
    [28, 252, 7], [76, 258, 9], [124, 250, 7],
  ];
  for (const [x, y, r] of spots) {
    holeCtx.beginPath();
    holeCtx.ellipse(x * sx, y * sy, r * sx, r * sy * 0.8, 0.4, 0, Math.PI * 2);
    holeCtx.fill();
  }
}

// The picture's size as it sits in the hole, after the quarter turns.
function turned(img) {
  return state.turns % 2 ? { w: img.height, h: img.width } : { w: img.width, h: img.height };
}

function coverScale(img) {
  const { w, h } = turned(img);
  return Math.max(HOLE.w / w, HOLE.h / h);
}

function drawHole() {
  const pics = state.source;
  if (!pics) {
    if (hole.width !== HOLE.w) hole.width = HOLE.w;
    if (hole.height !== HOLE.h) hole.height = HOLE.h;
    hole.picFrames = 1;
    drawPlaceholder();
    return;
  }
  // lay moving frames out in a grid so 56 HD tiles stay well below WebP/canvas size limits
  const cols = Math.min(pics.length, HOLE_GRID_COLS);
  const rows = Math.ceil(pics.length / cols);
  const targetW = HOLE.w * cols;
  const targetH = HOLE.h * rows;
  if (hole.width !== targetW) hole.width = targetW;
  if (hole.height !== targetH) hole.height = targetH;
  hole.picFrames = pics.length;
  if (els.clear.checked) {
    holeCtx.clearRect(0, 0, targetW, targetH);
  } else {
    holeCtx.fillStyle = els.bg.value;
    holeCtx.fillRect(0, 0, targetW, targetH);
  }
  const s = coverScale(pics[0]) * 2 ** state.zoom;
  pics.forEach((img, i) => {
    const left = (i % cols) * HOLE.w;
    const top = Math.floor(i / cols) * HOLE.h;
    holeCtx.save();
    holeCtx.beginPath();
    holeCtx.rect(left, top, HOLE.w, HOLE.h);
    holeCtx.clip();
    if (els.clear.checked) {
      holeCtx.clearRect(left, top, HOLE.w, HOLE.h);
    } else {
      holeCtx.fillStyle = els.bg.value;
      holeCtx.fillRect(left, top, HOLE.w, HOLE.h);
    }
    holeCtx.translate(left + HOLE.w / 2 + state.offX, top + HOLE.h / 2 + state.offY);
    holeCtx.scale(state.flip ? -1 : 1, 1); // before the turn, so it always mirrors left to right
    holeCtx.rotate((state.turns * Math.PI) / 2);
    holeCtx.imageSmoothingEnabled = true;
    holeCtx.imageSmoothingQuality = 'high';
    const w = img.width * s;
    const h = img.height * s;
    holeCtx.drawImage(img, -w / 2, -h / 2, w, h);
    holeCtx.restore();
  });
}

const settings = () => ({
  intro: els.intro.checked,
  hold: Number(els.hold.value),
  speed: Number(els.speed.value),
  boomerang: els.boomerang.checked,
  public: els.public.checked,
});

// Something changed: redraw the hole, rebuild the preview, drop the old result.
function changed() {
  drawHole();
  state.player?.update();
  els.result.hidden = true;
}

// ---------- user image ----------

const isPicture = (f) => f.type.startsWith('image/') || f.type.startsWith('video/');

// A copy of src (an image, video or decoded frame of width w and height h), at most maxSide.
function snapshot(src, w, h, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

async function readStill(file) {
  const bitmap = await createImageBitmap(file);
  const c = snapshot(bitmap, bitmap.width, bitmap.height, MAX_SOURCE_SIDE);
  bitmap.close();
  return [c];
}

// Frames of an animated GIF, WebP or PNG, one per PIC_TICK. Null when it doesn't move
// or this browser can't decode animations (Safari).
async function readAnimated(file) {
  if (!('ImageDecoder' in window) || !(await ImageDecoder.isTypeSupported(file.type).catch(() => false))) return null;
  const dec = new ImageDecoder({ data: await file.arrayBuffer(), type: file.type });
  try {
    await dec.tracks.ready;
    await dec.completed; // frameCount is final only once the whole file is read
    const track = dec.tracks.selectedTrack;
    if (!track || track.frameCount < 2) return null;
    const out = [];
    let end = 0;
    let i = 0;
    for (; i < track.frameCount && out.length < MAX_PIC_FRAMES; i++) {
      const { image } = await dec.decode({ frameIndex: i });
      // browsers show GIF frames of under 20 ms for 100 ms
      const ms = (image.duration ?? 0) / 1000;
      end += ms < 20 ? 100 : ms;
      while (out.length < MAX_PIC_FRAMES && out.length * PIC_TICK < end) {
        out.push(snapshot(image, image.displayWidth, image.displayHeight, MAX_MOVING_SIDE));
      }
      image.close();
    }
    return { frames: out, cut: i < track.frameCount || out.length * PIC_TICK < end };
  } finally {
    dec.close();
  }
}

function waitFor(el, ok, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const done = (fn) => (e) => {
      clearTimeout(timer);
      el.removeEventListener(ok, onOk);
      el.removeEventListener('error', onErr);
      fn(e);
    };
    const onOk = done(resolve);
    const onErr = done(() => reject(new Error('the video could not be read')));
    const timer = setTimeout(onErr, timeout);
    el.addEventListener(ok, onOk);
    el.addEventListener('error', onErr);
  });
}

// Frames of a video, one per PIC_TICK from its start.
async function readVideo(file) {
  const url = URL.createObjectURL(file);
  const v = Object.assign(document.createElement('video'), { muted: true, playsInline: true, preload: 'auto' });
  try {
    const loaded = waitFor(v, 'loadeddata');
    v.src = url;
    await loaded;
    const seconds = Number.isFinite(v.duration) ? v.duration : MAX_PIC_FRAMES * PIC_TICK / 1000;
    const count = Math.max(1, Math.min(MAX_PIC_FRAMES, Math.ceil((seconds * 1000) / PIC_TICK)));
    const out = [];
    for (let k = 0; k < count; k++) {
      const seeked = waitFor(v, 'seeked');
      v.currentTime = (k * PIC_TICK) / 1000;
      await seeked;
      out.push(snapshot(v, v.videoWidth, v.videoHeight, MAX_MOVING_SIDE));
    }
    return { frames: out, cut: seconds * 1000 > count * PIC_TICK };
  } finally {
    v.removeAttribute('src');
    v.load();
    URL.revokeObjectURL(url);
  }
}

// The picture as a list of frames, plus a note for the hint below the preview.
async function readUserImage(file) {
  if (!file || !isPicture(file)) throw new Error('not a picture or video');
  const moving = file.type.startsWith('video/') ? await readVideo(file) : await readAnimated(file);
  if (moving && moving.frames.length > 1) {
    return { frames: moving.frames, note: moving.cut ? ` Only its first ${MAX_SECONDS} seconds are used.` : '' };
  }
  const frames = moving ? moving.frames : await readStill(file);
  const still = file.type === 'image/gif' && !('ImageDecoder' in window);
  return { frames, note: still ? ' This browser only shows the first frame of a GIF: Chrome or Firefox play it, or use a video.' : '' };
}

async function useFile(file) {
  const reading = ++state.reading;
  els.stageHint.textContent = 'Reading it…';
  els.stageHint.hidden = false;
  let picture;
  try {
    picture = await readUserImage(file);
  } catch (err) {
    if (reading !== state.reading) return;
    els.stageHint.textContent = `That file couldn't be opened (${err.message}). Try a JPG, PNG, WebP, GIF or a short video.`;
    return;
  }
  if (reading !== state.reading) return; // a newer file was picked meanwhile
  state.source = picture.frames;
  state.flip = false;
  state.turns = 0;
  const base = (file.name || 'image').replace(/\.[^.]*$/, '').replace(/[^\w-]+/g, '-').slice(0, 40);
  state.name = `shikanoko-${base || 'image'}`;
  els.fileName.textContent = file.name || 'Pasted picture';
  els.framing.disabled = false;
  els.make.disabled = false;
  els.dropzone.classList.add('has-image');
  els.stageHint.textContent = `Drag to move it, scroll or use the slider to zoom.${picture.note}`;
  fit('cover');
}

function fit(mode) {
  const pics = state.source;
  if (!pics) return;
  const { w, h } = turned(pics[0]);
  const contain = Math.min(HOLE.w / w, HOLE.h / h);
  state.zoom = mode === 'contain' ? Math.log2(contain / coverScale(pics[0])) : 0;
  state.offX = 0;
  state.offY = 0;
  if (state.zoom < Number(els.zoom.min)) els.zoom.min = String(Math.floor(state.zoom * 10) / 10);
  els.zoom.value = String(state.zoom);
  changed();
}

function setZoom(z) {
  state.zoom = Math.min(Number(els.zoom.max), Math.max(Number(els.zoom.min), z));
  els.zoom.value = String(state.zoom);
  changed();
}

// ---------- GIF ----------

// Saves the creation on the server. The GIF is already made, so a failure here
// only means there is no number or gallery link to show.
function saveCreation() {
  // a moving picture is a grid of frames: WebP keeps it small enough to upload
  const frames = hole.picFrames || 1;
  const moving = frames > 1;
  hole.toBlob((blob) => {
    if (!blob) return;
    const form = new FormData();
    form.append('image', blob, blob.type === 'image/webp' ? 'hole.webp' : 'hole.png');
    form.append('settings', JSON.stringify({ ...settings(), frames }));
    fetch('api/creations', { method: 'POST', body: form })
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        if (!res?.id) return;
        state.creation = { id: res.id, key: res.key };
        showSaved(res.public);
      })
      .catch(() => {});
  }, moving ? 'image/webp' : 'image/png', 0.85);
}

function showSaved(isPublic) {
  const { id } = state.creation;
  els.savedText.replaceChildren();
  if (isPublic) {
    const link = Object.assign(document.createElement('a'), { href: `/g/${id}`, textContent: 'its own page' });
    els.savedText.append(`It's in the gallery as #${id}, with `, link, '.');
  } else {
    els.savedText.textContent = `Saved privately as #${id}. Quote it if you ever want it deleted.`;
  }
  els.savedActions.hidden = !isPublic;
  els.saved.hidden = false;
}

async function makeGif() {
  if (state.busy || !state.source) return;
  state.busy = true;
  els.make.disabled = true;
  els.make.textContent = 'Making GIF…';
  els.progress.hidden = false;
  els.progress.value = 0;

  const blob = await encodeGif(state.frames, hole, settings(), (p) => {
    els.progress.value = p;
  });
  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  state.resultUrl = URL.createObjectURL(blob);
  state.resultFile = new File([blob], `${state.name}.gif`, { type: 'image/gif' });

  els.resultImg.src = state.resultUrl;
  els.download.href = state.resultUrl;
  els.download.download = state.resultFile.name;
  els.resultSize.textContent = `${GIF_W} × ${GIF_H} pixels, ${(blob.size / 1024 / 1024).toFixed(1)} MB`;
  els.share.hidden = !(navigator.canShare && navigator.canShare({ files: [state.resultFile] }));
  els.saved.hidden = true;
  els.downloadMp4.hidden = !state.mp4;
  state.creation = null;
  els.result.hidden = false;
  els.progress.hidden = true;
  els.make.textContent = 'Make GIF';
  els.make.disabled = false;
  state.busy = false;
  els.result.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  saveCreation();
}

// ---------- events ----------

els.file.addEventListener('change', () => {
  if (els.file.files[0]) useFile(els.file.files[0]);
  els.file.value = '';
});

els.zoom.addEventListener('input', () => setZoom(Number(els.zoom.value)));
els.fitCover.addEventListener('click', () => fit('cover'));
els.fitContain.addEventListener('click', () => fit('contain'));
els.bg.addEventListener('input', changed);
els.clear.addEventListener('change', () => {
  els.bg.disabled = els.clear.checked;
  changed();
});
els.flip.addEventListener('click', () => {
  state.flip = !state.flip;
  changed();
});
els.rotate.addEventListener('click', () => {
  state.turns = (state.turns + 1) % 4;
  fit('cover');
});
els.speed.addEventListener('input', () => {
  els.speedOut.value = `${Number(els.speed.value)}×`;
  changed();
});
els.boomerang.addEventListener('change', changed);
els.pause.addEventListener('click', () => {
  const pausing = els.pause.textContent === 'Pause';
  state.player?.pause(pausing);
  els.pause.textContent = pausing ? 'Play' : 'Pause';
});
els.intro.addEventListener('change', changed);
els.hold.addEventListener('input', () => {
  els.holdOut.value = `${(Number(els.hold.value) / 1000).toFixed(1)} s`;
  changed();
});
els.make.addEventListener('click', makeGif);
els.downloadMp4.addEventListener('click', async () => {
  const b = els.downloadMp4;
  b.disabled = true;
  b.textContent = 'Making MP4…';
  try {
    const blob = await encodeMp4(state.frames, hole, settings());
    const a = Object.assign(document.createElement('a'), {
      href: URL.createObjectURL(blob),
      download: `${state.name}.mp4`,
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    b.textContent = 'Download MP4';
  } catch {
    b.textContent = 'MP4 failed, try the GIF';
  }
  b.disabled = false;
});
els.copyLink.addEventListener('click', () => state.creation && copyLink(state.creation.id, els.copyLink));
els.unpublish.addEventListener('click', async () => {
  if (!state.creation) return;
  els.unpublish.disabled = true;
  const r = await fetch(`api/creations/${state.creation.id}/unpublish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: state.creation.key }),
  }).catch(() => null);
  els.unpublish.disabled = false;
  if (r?.ok) {
    els.savedText.textContent = `Removed from the gallery. It's still saved privately as #${state.creation.id}.`;
    els.savedActions.hidden = true;
  } else {
    els.savedText.textContent = `That didn't work. Email the address in the terms with its link, ${location.origin}/g/${state.creation.id}, and it will be removed.`;
  }
});
els.share.addEventListener('click', () => {
  navigator.share({ files: [state.resultFile], title: 'Shikanoko' }).catch(() => {});
});

// Drag to move the image. While dragging the preview holds the fully open frame.
els.canvas.addEventListener('pointerdown', (e) => {
  if (!state.source || !state.player) return;
  els.canvas.setPointerCapture(e.pointerId);
  state.dragging = { x: e.clientX, y: e.clientY };
  els.dropzone.classList.add('dragging');
  state.player.pin(true);
});
els.canvas.addEventListener('pointermove', (e) => {
  if (!state.dragging) return;
  const k = els.canvas.width / els.canvas.getBoundingClientRect().width;
  state.offX += (e.clientX - state.dragging.x) * k;
  state.offY += (e.clientY - state.dragging.y) * k;
  state.dragging = { x: e.clientX, y: e.clientY };
  drawHole();
  state.player.render();
});
const endDrag = () => {
  if (!state.dragging) return;
  state.dragging = null;
  els.dropzone.classList.remove('dragging');
  state.player.pin(false);
  changed();
};
els.canvas.addEventListener('pointerup', endDrag);
els.canvas.addEventListener('pointercancel', endDrag);

els.canvas.addEventListener('wheel', (e) => {
  if (!state.source) return;
  e.preventDefault();
  setZoom(state.zoom - e.deltaY * 0.0015);
}, { passive: false });

// Drop anywhere on the page, paste from the clipboard.
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth++;
  els.dropzone.classList.add('drag-over');
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) els.dropzone.classList.remove('drag-over');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  els.dropzone.classList.remove('drag-over');
  const file = [...(e.dataTransfer?.files || [])].find(isPicture);
  if (file) useFile(file);
  else noPicture('dropped');
});
window.addEventListener('paste', (e) => {
  if (e.target.closest?.('input[type="text"], textarea')) return;
  const file = [...(e.clipboardData?.files || [])].find(isPicture);
  if (file) useFile(file);
  else noPicture('pasted');
});

// Pictures dragged out of another website arrive as a link, which this page can't open.
function noPicture(how) {
  els.stageHint.textContent = `What you ${how} wasn't a picture or video file. Save it to your device first, then use it here.`;
  els.stageHint.hidden = false;
}

// ---------- start ----------

// Counts this visit. Sent from here, not by the server when it sends the page, so scanners that
// only fetch the HTML don't count. A prerendered page waits until someone actually looks at it.
function countVisit() {
  const send = () => fetch('api/visit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ referrer: document.referrer }),
    keepalive: true,
  }).catch(() => {});
  if (document.prerendering) document.addEventListener('prerenderingchange', send, { once: true });
  else send();
}
countVisit();

drawHole();
mp4Supported().then((ok) => { state.mp4 = ok; });
loadFrames()
  .then((frames) => {
    state.frames = frames;
    state.player = player(els.canvas, frames, () => hole, settings);
    if (els.pause.textContent === 'Play') state.player.pause(true); // paused before the deer had loaded
  })
  .catch((err) => {
    els.stageHint.textContent = `The deer didn't load (${err.message}). Reload the page to try again.`;
    els.stageHint.hidden = false;
  });
