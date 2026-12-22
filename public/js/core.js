// The basics every part uses: the page's root and shared state, h() for building DOM, icons, pills, toasts, and api().

import { renderSignedOut } from './layout.js';

// Exectly UI: plain DOM, no build step. One page, with what's selected in the query:
//   /?org=<login>&repo=<id>&wf=<id>&show=scheduled&status=failed
// and pages that open in a modal over it:
//   /s/<id>       one schedule          /new?repo=<id>&workflow=<id>   a new schedule
//   /chain/<id>   one chain (/edit)     /chain/new, /notify

export const app = document.getElementById('app');
// The signed-out page, taken now: the app replaces it, and signing out brings it back.
export const landing = app.querySelector('.landing');

// actions: repo id → { data, at }, the live workflows and runs from GitHub.
// renderSeq counts page renders (a render that's been overtaken stops); quietSeq is the
// render that replaces the page only once its data is in.
export const state = { me: null, repos: null, actions: new Map(), renderSeq: 0, quietSeq: 0 };

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const kid of kids.flat(Infinity)) {
    if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  }
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'selected' || k === 'disabled') el[k] = Boolean(v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  return el;
}

// The owl mark, in dark ink on light themes and white ink on dark ones.
export function logo() {
  return h('span', { class: 'logo' }, h('img', { src: '/logo.png', alt: '' }));
}

export function avatar(url, size = 44) {
  if (!url) return null;
  return h('img', { src: url + (url.includes('?') ? '&' : '?') + 's=' + size, alt: '', loading: 'lazy' });
}

/**
 * Calls the Worker's API at `/api` + `path`, sending `body` as JSON when there is one.
 * @param {string} path
 * @param {{ method?: string, body?: unknown }} [opts]
 */
export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch('/api' + path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    state.me = null;
    renderSignedOut();
    throw new Error('Signed out');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export function toast(message, kind = '') {
  const el = h('div', { class: `toast ${kind}`, role: 'status' }, message);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), kind === 'bad' ? 7000 : 3500);
}

/** A run was started: say so, with a link to it on GitHub for whoever wants it (the page stays here). */
export function runStarted(text, url) {
  return url ? [text, ' · ', h('a', { href: url, target: '_blank', rel: 'noopener' }, 'View on GitHub')] : text;
}

export function pill(kind, text, title) {
  return h('span', { class: `pill ${kind}`, title }, text);
}

// Line icons (24×24, drawn with the text colour).
const ICONS = {
  // The run flow's job and step statuses.
  'st-ok': '<circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/>',
  'st-bad': '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5l5 5M14.5 9.5l-5 5"/>',
  'st-wait': '<circle cx="12" cy="12" r="9" stroke-dasharray="2.6 3.2"/>',
  'st-skip': '<circle cx="12" cy="12" r="9"/><path d="M7.5 16.5l9-9"/>',
  'st-run': '<circle cx="12" cy="12" r="9" opacity="0.25"/><path d="M12 3a9 9 0 0 1 9 9"/>',
  'st-job': '<rect x="4" y="5" width="16" height="14" rx="3"/><path d="M8 10h8M8 14h5"/>',
  overview: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  workflows: '<rect x="3.5" y="4" width="7" height="6" rx="1.5"/><rect x="13.5" y="14" width="7" height="6" rx="1.5"/><path d="M7 10v3a3 3 0 0 0 3 3h3.5"/>',
  all: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>',
  // Workflow row buttons.
  run: '<path d="M8.5 5.5v13l10-6.5z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  dots: '<path d="M5 12h.01M12 12h.01M19 12h.01"/>',
  bolt: '<path d="M13 3v7h6l-8 11v-7H5l8-11z"/>',
  up: '<path d="M6 15l6-6 6 6"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  power: '<path d="M12 3.5v8"/><path d="M7.05 6.8a7 7 0 1 0 9.9 0"/>',
  schedule: '<circle cx="12" cy="13.5" r="7"/><path d="M12 13.5v-3.5"/><path d="M10 3h4"/><path d="M12 3v3.5"/><path d="M18.2 7.3l1.3-1.3"/>',
  // Another schedule for a workflow that has one: the schedule stopwatch with a plus in place of its hand.
  'schedule-add': '<circle cx="12" cy="13.5" r="7"/><path d="M12 10.5v6M9 13.5h6"/><path d="M10 3h4"/><path d="M12 3v3.5"/><path d="M18.2 7.3l1.3-1.3"/>',
  // A chain: two links. Chain it on a workflow that already starts one: the links with a plus.
  chain: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  'chain-add': '<path d="M8 12.5a3 3 0 0 0 4.24 0l2.12-2.12a3 3 0 0 0-4.24-4.24l-.7.7"/><path d="M11.36 8.38a3 3 0 0 0-4.24 0L5 10.5a3 3 0 0 0 4.24 4.24l.7-.7"/><path d="M18 14.5v6M15 17.5h6"/>',
  tag: '<path d="M3.5 12.2V4.5a1 1 0 0 1 1-1h7.7l8.3 8.3a1.5 1.5 0 0 1 0 2.1l-6.1 6.1a1.5 1.5 0 0 1-2.1 0z"/><circle cx="8" cy="8" r="1.4"/>',
  // A bolt: make GitHub's late cron run on time.
  move: '<path d="M13 3v7h6l-8 11v-7H5l8-11z"/>',
  trash: '<path d="M4.5 7h15"/><path d="M9.5 7V4.5h5V7"/><path d="M6.5 7l1 12.5h9l1-12.5"/><path d="M10 11v5"/><path d="M14 11v5"/>',
  // A schedule's settings.
  // A cog in the same strokes as the other row icons.
  gear: '<circle cx="12" cy="12" r="6.2"/><circle cx="12" cy="12" r="2.4"/><path d="M18.20 12.00L20.60 12.00M16.38 16.38L18.08 18.08M12.00 18.20L12.00 20.60M7.62 16.38L5.92 18.08M5.80 12.00L3.40 12.00M7.62 7.62L5.92 5.92M12.00 5.80L12.00 3.40M16.38 7.62L18.08 5.92"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.4-4.4"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 5v6h-6"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  // Notifications.
  bell: '<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  slack: '<path d="M9.5 3.5v17M14.5 3.5v17M3.5 9.5h17M3.5 14.5h17"/>',
  gchat: '<path d="M4.5 5.5h15v10h-8l-4 3.5v-3.5h-3z"/>',
  lock: '<rect x="5.5" y="10.5" width="13" height="9.5" rx="2"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>',
  edit: '<path d="M14.5 5.5l4 4L9 19H5v-4z"/><path d="M12.5 7.5l4 4"/>',
};

export function icon(name, cls = 'nav-icon') {
  const el = h('span', { class: cls, 'aria-hidden': 'true' });
  el.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
  return el;
}

/** How long an icon button's symbol glows after a click (see .glow in style.css). */
const GLOW_MS = 450;

// Icon buttons' symbols glow and fade when clicked.
document.addEventListener('click', (e) => {
  const b = /** @type {HTMLButtonElement | null} */ (/** @type {Element} */ (e.target).closest?.('.btn.icon-btn, .inline-icon, .row-icon'));
  if (!b || b.disabled) return;
  b.classList.remove('glow');
  void b.offsetWidth; // restart the animation on a quick second click
  b.classList.add('glow');
  setTimeout(() => b.classList.remove('glow'), GLOW_MS);
});

/** An (i) that shows its text when hovered, and to screen readers. Inside a label, clicking it toggles nothing. */
export function infoTip(text) {
  return h('span', { class: 'info-tip', title: text, role: 'img', 'aria-label': text, onclick: (e) => e.preventDefault() }, 'i');
}

export function listWords(words) {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}
