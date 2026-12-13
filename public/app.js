import { HOLE, loadFrames, encodeGif, encodeMp4, mp4Supported, player } from './render.js';
import { copyLink } from './social.js';

// Uploaded images are scaled down to this before use, plenty for the hole.
const MAX_SOURCE_SIDE = 1200;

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
  pause: $('pause'),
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
  source: null, // canvas holding the user's image
  name: 'shikanoko',
  zoom: 0, // log2 multiplier on top of the "cover" scale
  offX: 0, // offset of the image centre from the hole centre, in frame pixels
  offY: 0,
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
  const spots = [
    [30, 40, 9], [78, 26, 7], [126, 44, 10], [52, 88, 8], [104, 98, 11], [150, 92, 7],
    [24, 140, 10], [74, 150, 7], [128, 150, 9], [46, 200, 8], [98, 208, 10], [148, 200, 8],
    [28, 252, 7], [76, 258, 9], [124, 250, 7],
  ];
  for (const [x, y, r] of spots) {
    holeCtx.beginPath();
    holeCtx.ellipse(x, y, r, r * 0.8, 0.4, 0, Math.PI * 2);
    holeCtx.fill();
  }
}

function coverScale(img) {
  return Math.max(HOLE.w / img.width, HOLE.h / img.height);
}

function drawHole() {
  const img = state.source;
  if (!img) {
    drawPlaceholder();
    return;
  }
  if (els.clear.checked) {
    holeCtx.clearRect(0, 0, HOLE.w, HOLE.h);
  } else {
    holeCtx.fillStyle = els.bg.value;
    holeCtx.fillRect(0, 0, HOLE.w, HOLE.h);
  }
  const s = coverScale(img) * 2 ** state.zoom;
  const w = img.width * s;
  const h = img.height * s;
  holeCtx.imageSmoothingEnabled = true;
  holeCtx.imageSmoothingQuality = 'high';
  holeCtx.drawImage(img, HOLE.w / 2 + state.offX - w / 2, HOLE.h / 2 + state.offY - h / 2, w, h);
}

const settings = () => ({ intro: els.intro.checked, hold: Number(els.hold.value), public: els.public.checked });

// Something changed: redraw the hole, rebuild the preview, drop the old result.
function changed() {
  drawHole();
  state.player?.update();
  els.result.hidden = true;
}

// ---------- user image ----------

async function readUserImage(file) {
  if (!file || !file.type.startsWith('image/')) throw new Error('not a picture');
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SOURCE_SIDE / Math.max(bitmap.width, bitmap.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bitmap.width * scale));
  c.height = Math.max(1, Math.round(bitmap.height * scale));
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(bitmap, 0, 0, c.width, c.height);
  bitmap.close();
  return c;
}

async function useFile(file) {
  try {
    state.source = await readUserImage(file);
  } catch (err) {
    els.stageHint.textContent = `That file couldn't be opened (${err.message}). Try a JPG, PNG or WebP.`;
    els.stageHint.hidden = false;
    return;
  }
  const base = (file.name || 'image').replace(/\.[^.]*$/, '').replace(/[^\w-]+/g, '-').slice(0, 40);
  state.name = `shikanoko-${base || 'image'}`;
  els.fileName.textContent = file.name || 'Pasted picture';
  els.framing.disabled = false;
  els.make.disabled = false;
  els.dropzone.classList.add('has-image');
  els.stageHint.textContent = 'Drag the picture to move it. Scroll or use the zoom slider to resize it.';
  els.stageHint.hidden = false;
  fit('cover');
}

function fit(mode) {
  const img = state.source;
  if (!img) return;
  const contain = Math.min(HOLE.w / img.width, HOLE.h / img.height);
  state.zoom = mode === 'contain' ? Math.log2(contain / coverScale(img)) : 0;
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
  hole.toBlob((blob) => {
    if (!blob) return;
    const form = new FormData();
    form.append('image', blob, 'hole.png');
    form.append('settings', JSON.stringify(settings()));
    fetch('api/creations', { method: 'POST', body: form })
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        if (!res?.id) return;
        state.creation = { id: res.id, key: res.key };
        showSaved(res.public);
      })
      .catch(() => {});
  }, 'image/png');
}

function showSaved(isPublic) {
  const { id } = state.creation;
  els.savedText.replaceChildren();
  if (isPublic) {
    const link = Object.assign(document.createElement('a'), { href: `/g/${id}`, textContent: 'its own page' });
    els.savedText.append(`It's in the gallery as number ${id}, with `, link, '.');
  } else {
    els.savedText.textContent = `Saved privately as number ${id}. Quote it if you ever want it deleted.`;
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
  els.resultSize.textContent = `498 × 282 pixels, ${(blob.size / 1024 / 1024).toFixed(1)} MB`;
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
    els.savedText.textContent = `Removed from the gallery. It's still saved privately as number ${state.creation.id}.`;
    els.savedActions.hidden = true;
  } else {
    els.savedText.textContent = `That didn't work. Email the address in the terms with number ${state.creation.id} and it will be removed.`;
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
  const file = [...(e.dataTransfer?.files || [])].find((f) => f.type.startsWith('image/'));
  if (file) useFile(file);
  else noPicture('dropped');
});
window.addEventListener('paste', (e) => {
  if (e.target.closest?.('input[type="text"], textarea')) return;
  const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'));
  if (file) useFile(file);
  else noPicture('pasted');
});

// Pictures dragged out of another website arrive as a link, which this page can't open.
function noPicture(how) {
  els.stageHint.textContent = `What you ${how} wasn't a picture file. Save the picture to your device first, then use it here.`;
  els.stageHint.hidden = false;
}

// ---------- start ----------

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
