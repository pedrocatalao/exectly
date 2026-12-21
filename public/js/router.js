// The router (the page's own paths, see PAGES), sign-in state, and the periodic access check.

import { fillChainModal, fillEditChainModal, fillNewChainModal } from './chains.js';
import { api, app, h, state, toast } from './core.js';
import { connectLive, reconnectLive } from './data.js';
import { renderHome } from './home.js';
import { renderSignedOut, shell } from './layout.js';
import { fillNewModal, fillScheduleModal, syncModal } from './modals.js';
import { fillNotifyModal } from './notify.js';

// The page's own paths. Any other path is a file (served as it is) or the Worker's (/api, /auth,
// /webhooks); Cloudflare sends the page for a path that's neither (wrangler.jsonc), which shows
// "not found".
const PAGES = [/^\/$/, /^\/s\/\d+$/, /^\/new$/, /^\/chain\/new$/, /^\/chain\/\d+(\/edit)?$/, /^\/notify$/];

/** @param {string} path */
const isPage = (path) => PAGES.some((re) => re.test(path));

/** Where the page is: its path and query. */
export const here = () => location.pathname + location.search;

/** Go to `href`, one of the page's own paths, as a new history entry. */
export function navigate(href) {
  if (href === here()) return;
  history.pushState(null, '', href);
  route();
}

// Links to the page's own paths change the page without loading it again. A link opened in a new
// tab, a file (/privacy) or an anchor within the page (#why-late) is left to the browser.
document.addEventListener('click', (ev) => {
  if (ev.defaultPrevented || ev.button || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
  const a = /** @type {HTMLAnchorElement | null} */ (/** @type {Element} */ (ev.target).closest?.('a[href]'));
  if (!a || a.target || a.hasAttribute('download')) return;
  const url = new URL(a.href);
  if (url.origin !== location.origin || url.hash || !isPage(url.pathname)) return;
  ev.preventDefault();
  navigate(url.pathname + url.search);
});

window.addEventListener('popstate', () => route());

export function route(opts) {
  const path = location.pathname;
  const params = new URLSearchParams(location.search);
  if (params.get('error')) {
    toast(params.get('error'), 'bad');
    params.delete('error');
    history.replaceState(null, '', path + (params.size ? '?' + params : ''));
  }
  window.dispatchEvent(new Event('exectly:route'));
  if (!state.me) return renderSignedOut();
  if (!isPage(path)) return notFound();

  let m;
  let modal = null;
  if ((m = /^\/s\/(\d+)$/.exec(path))) modal = { key: `s/${m[1]}`, open: (d) => fillScheduleModal(d, Number(m[1])) };
  else if (path === '/chain/new') modal = { key: `chain/new?${params}`, open: (d) => fillNewChainModal(d, params) };
  else if ((m = /^\/chain\/(\d+)$/.exec(path))) modal = { key: `chain/${m[1]}`, open: (d) => fillChainModal(d, Number(m[1])) };
  else if ((m = /^\/chain\/(\d+)\/edit$/.exec(path))) modal = { key: `chain/${m[1]}/edit`, open: (d) => fillEditChainModal(d, Number(m[1])) };
  else if (path === '/new') modal = { key: `new?${params}`, open: (d) => fillNewModal(d, params) };
  else if (path === '/notify') modal = { key: 'notify', open: (d) => fillNotifyModal(d, params) };
  // A modal opens over the page as it is; the page's own links set what's selected.
  const sel = modal ? state.home?.sel || selFrom(new URLSearchParams()) : selFrom(params);
  if (!modal) state.homeHref = here();
  const home = state.home;
  if (!opts?.quiet && home && home.seq === state.renderSeq && home.root.isConnected) home.select(sel);
  else {
    const seq = ++state.renderSeq;
    // A quiet redraw keeps the page as it is until the new one has its data.
    state.quietSeq = opts?.quiet ? seq : 0;
    renderHome(seq, sel).catch((e) => seq === state.renderSeq && e.message !== 'Signed out' && showError(e));
  }
  syncModal(modal);
}

/** A path that's none of the page's: say so, with the way back. */
function notFound() {
  ++state.renderSeq; // a page still loading doesn't draw over this
  state.home = null;
  syncModal(null);
  shell({}, h('div', { class: 'banner' }, 'There’s no page at this address. ', h('a', { href: '/' }, 'Go to the main page'), '.'));
}

/** What's selected, from the address's query. */
function selFrom(params) {
  const num = (k) => Number(params.get(k)) || null;
  return { org: params.get('org') || null, repo: num('repo'), wf: num('wf'), chain: num('chain'), show: { scheduled: 'scheduled', chained: 'chained', chains: 'chained' }[params.get('show')] || '', status: params.get('status') || 'all', q: params.get('q') || '', tag: params.get('tag') || '' };
}

export function homeHref(sel) {
  const q = new URLSearchParams();
  if (sel.org) q.set('org', sel.org);
  if (sel.repo) q.set('repo', sel.repo);
  if (sel.wf) q.set('wf', sel.wf);
  if (sel.show) q.set('show', sel.show);
  if (sel.chain) q.set('chain', sel.chain);
  if (sel.status && sel.status !== 'all') q.set('status', sel.status);
  if (sel.q) q.set('q', sel.q);
  if (sel.tag) q.set('tag', sel.tag);
  return '/' + (q.size ? '?' + q : '');
}

export function showError(e) {
  const main = app.querySelector('main');
  const box = h('div', { class: 'banner bad' }, e.message);
  if (main) main.replaceChildren(box);
  else app.replaceChildren(box);
}

export async function boot() {
  // GitHub sends people back here (the App's Setup URL) right after they
  // install it or change its repos: ask GitHub again instead of using the cache.
  const fromGitHub = /[?&](installation_id|setup_action)=/.test(location.search);
  if (fromGitHub) history.replaceState(null, '', location.pathname);
  try {
    state.me = await api(fromGitHub ? '/me?refresh=1' : '/me');
  } catch {
    state.me = null;
  }
  rememberSignedIn(Boolean(state.me));
  route();
  connectLive();
}


// The footer's star count, straight from GitHub's public API (60 requests an
// hour per visitor, so it's kept for the browser session). While the repo is
// private GitHub answers 404 and the count stays hidden.
const REPO_API = 'https://api.github.com/repos/pedrocatalao/exectly';

export async function showStars() {
  const el = /** @type {HTMLElement | null} */ (document.querySelector('.site-footer .stars'));
  if (!el) return;
  let stars = null;
  try {
    stars = JSON.parse(sessionStorage.getItem('exectly.stars') || 'null');
  } catch {
    // no storage: ask GitHub
  }
  if (stars === null) {
    try {
      const res = await fetch(REPO_API, { headers: { accept: 'application/vnd.github+json' } });
      if (!res.ok) return;
      stars = (await res.json()).stargazers_count;
      if (typeof stars !== 'number') return;
      sessionStorage.setItem('exectly.stars', JSON.stringify(stars));
    } catch {
      return;
    }
  }
  el.textContent = `★ ${stars.toLocaleString('en')}`;
  el.hidden = false;
}

/** index.html reads this before drawing, to skip the landing page for people who are signed in. */
export function rememberSignedIn(yes) {
  try {
    if (yes) localStorage.setItem('exectly.signedIn', '1');
    else localStorage.removeItem('exectly.signedIn');
  } catch {
    // storage unavailable: the landing page may flash before the app
  }
}

// Access is asked again every minute while the page is visible, and when the
// tab comes back after a minute or more (e.g. from installing the App in
// another tab). Whatever changed is loaded first and then drawn over the page
// in place, with no loading state; forms and open dialogs are left alone.
const ACCESS_CHECK_MS = 60_000;

let lastCheck = Date.now();

let checking = false;

async function checkAccess() {
  if (checking || !state.me || document.visibilityState !== 'visible') return;
  checking = true;
  lastCheck = Date.now();
  state.recheckAccess = false;
  try {
    const me = await fetch('/api/me?refresh=1').then((r) => (r.ok ? r.json() : null));
    if (!me || !state.me) return;
    const ids = (m) => m.accounts.map((a) => `${a.id}:${a.installation_id}`).join();
    const perms = (m) => m.accounts.map((a) => (a.missing_permissions || []).join('+')).join();
    const accountsChanged = ids(me) !== ids(state.me);
    const reposChanged = me.repos_key !== state.me.repos_key;
    const permsChanged = perms(me) !== perms(state.me);
    if (!accountsChanged && !reposChanged && !permsChanged) return;

    const repos = accountsChanged || reposChanged ? (await api('/repos')).repos : state.repos;
    if (!state.me) return;
    state.me = me;
    state.repos = repos;
    if (accountsChanged || reposChanged) reconnectLive();
    if (accountsChanged) toast('Your GitHub accounts changed');
    else if (permsChanged) toast(me.accounts.some((a) => a.missing_permissions?.length) ? 'Permissions updated' : 'Exectly can change workflow files now');
    redrawQuietly();
  } catch {
    // best-effort: try again next time
  } finally {
    checking = false;
  }
}

/** Draws the current page again without blanking it; skipped while someone is typing in a form or a dialog. */
function redrawQuietly() {
  const path = location.pathname;
  if (path === '/new' || /^\/s\//.test(path) || document.querySelector('dialog[open]')) return;
  route({ quiet: true });
}

setInterval(checkAccess, ACCESS_CHECK_MS);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !state.me) return;
  // Back from accepting permissions on GitHub: ask right away.
  if (state.recheckAccess || Date.now() - lastCheck >= ACCESS_CHECK_MS) checkAccess();
});
