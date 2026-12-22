// "New version": a page left open keeps running the code it was loaded with. When a newer page is live it
// says so and offers to reload; it never reloads by itself, so nothing being typed is lost.

import { h, icon, state } from './core.js';

const CHECK_MS = 5 * 60_000;

/** The live page's fingerprint, written at each deploy (scripts/page-version.mjs), or null without one (local dev). */
async function liveVersion() {
  try {
    const res = await fetch('/version.txt', { cache: 'no-store' });
    const text = res.ok ? (await res.text()).trim() : '';
    return /^[0-9a-f]{64}$/.test(text) ? text : null; // a missing file gets the page itself
  } catch {
    return null;
  }
}

/** What this page was loaded with, or the last one it told about. */
let known = null;
const loaded = liveVersion().then((v) => (known = v));
let lastCheck = Date.now();

async function check() {
  if (!state.me || document.visibilityState !== 'visible') return;
  lastCheck = Date.now();
  await loaded;
  const live = await liveVersion();
  if (!live || live === known) return;
  known = live;
  document.querySelector('.new-version')?.remove();
  const note = h(
    'div',
    { class: 'toast new-version', role: 'status' },
    h('span', {}, 'There’s a new version of Exectly.at'),
    h('button', { class: 'btn small', type: 'button', onclick: () => location.reload() }, 'Reload'),
    h('button', { class: 'note-close', type: 'button', 'aria-label': 'Not now', title: 'Not now', onclick: () => note.remove() }, icon('close', 'glyph')),
  );
  document.getElementById('toasts').append(note);
}

setInterval(check, CHECK_MS);
// Back on the tab, or in its window from another one (the tab may have stayed in view): at most once a minute.
const onReturn = () => Date.now() - lastCheck >= 60_000 && check();
document.addEventListener('visibilitychange', onReturn);
window.addEventListener('focus', onReturn);
