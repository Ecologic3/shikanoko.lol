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
    b.setAttribute('aria-label', `${c.liked ? 'Unlike' : 'Like'} GIF #${c.id}, ${c.likes} ${c.likes === 1 ? 'like' : 'likes'}`);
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

// Closes a modal dialog on a click outside it. Both the press and the release have to be
// outside, so dragging out of the dialog (selecting text, say) doesn't close it.
export function closeOnClickOutside(dialog) {
  const outside = (e) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => { pressedOutside = e.target === dialog && outside(e); });
  dialog.addEventListener('click', (e) => {
    if (pressedOutside && e.target === dialog && outside(e)) dialog.close();
    pressedOutside = false;
  });
}

// Must match REPORT_REASONS in server/app.py.
const REASONS = [
  ['sexual', 'Sexual or violent'],
  ['hateful', 'Hateful or bullying'],
  ['private', 'A photo of someone without their permission'],
  ['other', 'Something else that breaks the rules'],
];

function flag() {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', 'M5 21V4m0 0h11l-2 4 2 4H5');
  svg.append(path);
  return svg;
}

const make = (tag, props = {}, children = []) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children);
  return n;
};

// One dialog for the whole page, filled in for whichever creation is being reported.
let reportDialog = null;
let report = null; // its parts, and the creation it is open for

function openReport(c, onSent) {
  if (!reportDialog) {
    const form = make('form', { method: 'dialog' });
    const title = make('h2', { id: 'reportTitle' });
    const intro = make('p', { className: 'small', textContent: 'Reports are private and checked by hand before anything comes down.' });
    const choices = make('fieldset', {}, [make('legend', { className: 'visually-hidden', textContent: 'Reason' })]);
    for (const [value, label] of REASONS) {
      const input = make('input', { type: 'radio', name: 'reason', value });
      choices.append(make('label', { className: 'check' }, [input, make('span', { textContent: label })]));
    }
    const status = make('p', { className: 'small', role: 'status' });
    const send = make('button', { type: 'submit', className: 'solid', textContent: 'Send report' });
    const cancel = make('button', { type: 'button', textContent: 'Cancel' });
    form.append(title, intro, choices, status, make('div', { className: 'pair' }, [send, cancel]));
    reportDialog = make('dialog', { className: 'viewer report-dialog' }, [form]);
    reportDialog.setAttribute('aria-labelledby', 'reportTitle');
    document.body.append(reportDialog);
    cancel.addEventListener('click', () => reportDialog.close());
    closeOnClickOutside(reportDialog);
    report = { title, form, status, send };
    // Send stays off until a reason is picked, instead of the browser's own warning popup
    form.addEventListener('change', () => { send.disabled = !form.elements.reason.value; });
    form.addEventListener('submit', async (e) => {
      e.preventDefault(); // stay open until the server answers
      const { creation, done } = report;
      send.disabled = true;
      status.textContent = '';
      const r = await fetch(`/api/creations/${creation.id}/report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: form.elements.reason.value }),
      }).catch(() => null);
      send.disabled = false;
      if (!r?.ok) {
        status.textContent = r?.status === 429 ? 'Too many reports for now, try again later.' : "That report didn't go through, try again.";
        return;
      }
      creation.reported = 1;
      done();
      reportDialog.close();
    });
  }
  Object.assign(report, { creation: c, done: onSent });
  report.title.textContent = `Report #${c.id}`;
  report.form.reset();
  report.send.disabled = true;
  report.status.textContent = '';
  reportDialog.showModal();
}

// A quiet report button for creation c ({ id, reported }). Reporting again only changes the reason.
export function reportButton(c) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'report';
  const label = document.createElement('span');
  b.append(flag(), label);
  const show = () => {
    label.textContent = c.reported ? 'Reported' : 'Report';
    b.setAttribute('aria-pressed', String(!!c.reported));
    b.setAttribute('aria-label', c.reported ? `Reported GIF #${c.id}, thanks` : `Report GIF #${c.id}`);
  };
  show();
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    openReport(c, show);
  });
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
