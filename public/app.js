'use strict';

// Exectly UI: plain DOM, no build step. One page, with what's selected in the hash:
//   #/?org=<login>&repo=<id>&wf=<id>&show=scheduled&status=failed
// and two pages that open in a modal over it:
//   #/s/<id>      one schedule          #/new?repo=<id>&workflow=<id>   a new schedule
// Older links (#/workflows, #/a/<login>) still lead to the same page.

const app = document.getElementById('app');
// actions: repo id → { data, at }, the live workflows and runs from GitHub.
const state = { me: null, repos: null, actions: new Map() };
let renderSeq = 0;
let quietSeq = 0; // the render that replaces the page only once its data is in
const ACTIONS_TTL_MS = 30_000;

// ---------- helpers ----------

function h(tag, props, ...kids) {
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

// ---------- dropdowns ----------
// Every <select> gets a styled button and option list in front of it. The
// select stays (hidden) as the source of truth: code reads and sets its value
// and options as before, forms submit it, and the button follows along.

const selectValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
const selectIndex = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');

function enhanceSelect(sel) {
  if (sel._dd) return;
  const text = h('span', { class: 'dd-text' });
  const btn = h('button', { type: 'button', class: 'dd-btn', 'aria-haspopup': 'listbox', 'aria-expanded': 'false' }, text, h('span', { class: 'dd-chev', 'aria-hidden': 'true' }));
  const wrap = h('span', { class: 'dd' });
  sel.replaceWith(wrap);
  wrap.append(btn, sel); // the button first: a click on the field's label opens it
  sel.tabIndex = -1;
  sel.setAttribute('aria-hidden', 'true');
  const sync = () => {
    const o = sel.selectedOptions[0];
    text.textContent = o ? o.textContent : sel.dataset.placeholder || '—';
    btn.disabled = sel.disabled;
    btn.classList.toggle('placeholder', !o || o.value === '');
  };
  // Code sets .value and .selectedIndex directly; keep the button in step.
  Object.defineProperty(sel, 'value', { configurable: true, get: () => selectValue.get.call(sel), set: (v) => (selectValue.set.call(sel, v), sync()) });
  Object.defineProperty(sel, 'selectedIndex', { configurable: true, get: () => selectIndex.get.call(sel), set: (v) => (selectIndex.set.call(sel, v), sync()) });
  new MutationObserver(sync).observe(sel, { childList: true, subtree: true, attributes: true, characterData: true });
  sel.addEventListener('change', sync);
  sel._dd = { sync };
  sync();
  btn.addEventListener('click', () => openDropdown(sel, btn));
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      openDropdown(sel, btn);
    }
  });
}

let openDd = null;
function closeDropdown(focusBack = false) {
  if (!openDd) return;
  const { pop, btn, cleanup } = openDd;
  openDd = null;
  cleanup();
  pop.remove();
  btn.setAttribute('aria-expanded', 'false');
  if (focusBack) btn.focus();
}

function openDropdown(sel, btn) {
  if (openDd?.sel === sel) return closeDropdown(true);
  closeDropdown();
  const options = [...sel.options];
  // Long lists (time zones) get a box to type in.
  const filter = options.length > 12 ? h('input', { type: 'text', class: 'dd-filter', placeholder: 'Type to filter…', 'aria-label': 'Filter' }) : null;
  const list = h('div', { class: 'dd-list', role: 'listbox', tabindex: '-1' });
  const pop = h('div', { class: 'dd-pop', popover: 'manual' }, filter, list);
  let shown = [];
  let active = -1;
  const setActive = (i) => {
    shown[active]?.el.classList.remove('active');
    active = Math.max(0, Math.min(i, shown.length - 1));
    const item = shown[active];
    if (!item) return;
    item.el.classList.add('active');
    item.el.scrollIntoView({ block: 'nearest' });
  };
  const choose = (opt) => {
    if (opt.disabled) return;
    if (sel.value !== opt.value) {
      sel.value = opt.value;
      sel.dispatchEvent(new Event('input', { bubbles: true }));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    closeDropdown(true);
  };
  const render = () => {
    const q = filter?.value.trim().toLowerCase() || '';
    shown = options
      .filter((o) => !q || o.textContent.toLowerCase().includes(q))
      .map((o) => ({
        opt: o,
        el: h('div', { class: `dd-opt${o.selected ? ' selected' : ''}${o.disabled ? ' disabled' : ''}`, role: 'option', 'aria-selected': String(o.selected), onpointerdown: (e) => e.preventDefault(), onclick: () => choose(o) }, o.textContent),
      }));
    list.replaceChildren(...(shown.length ? shown.map((x) => x.el) : [h('div', { class: 'dd-empty' }, 'No matches')]));
    active = -1;
    setActive(Math.max(0, shown.findIndex((x) => x.opt.selected)));
  };
  // Type-ahead without a filter box: jump to the first option starting with what was typed.
  let typed = '';
  let typedAt = 0;
  const onKey = (e) => {
    if (e.key === 'ArrowDown') (e.preventDefault(), setActive(active + 1));
    else if (e.key === 'ArrowUp') (e.preventDefault(), setActive(active - 1));
    else if (e.key === 'Home' && !filter) (e.preventDefault(), setActive(0));
    else if (e.key === 'End' && !filter) (e.preventDefault(), setActive(shown.length - 1));
    else if (e.key === 'Enter' || (e.key === ' ' && !filter)) {
      e.preventDefault();
      if (shown[active]) choose(shown[active].opt);
    } else if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), closeDropdown(true));
    else if (e.key === 'Tab') closeDropdown();
    else if (!filter && e.key.length === 1) {
      typed = Date.now() - typedAt < 700 ? typed + e.key.toLowerCase() : e.key.toLowerCase();
      typedAt = Date.now();
      const i = shown.findIndex((x) => x.opt.textContent.toLowerCase().startsWith(typed));
      if (i >= 0) setActive(i);
    }
  };
  (filter || list).addEventListener('keydown', onKey);
  filter?.addEventListener('input', render);

  // In a dialog, the list goes inside it, so it isn't behind it or inert.
  (btn.closest('dialog') || document.body).append(pop);
  const place = () => {
    const r = btn.getBoundingClientRect();
    const room = window.innerHeight - r.bottom - 12;
    const up = room < 220 && r.top > room;
    pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - Math.max(r.width, 200) - 8))}px`;
    pop.style.minWidth = `${r.width}px`;
    pop.style.maxHeight = `${Math.min(340, (up ? r.top : window.innerHeight - r.bottom) - 16)}px`;
    if (up) (pop.style.top = 'auto'), (pop.style.bottom = `${window.innerHeight - r.top + 4}px`);
    else (pop.style.bottom = 'auto'), (pop.style.top = `${r.bottom + 4}px`);
  };
  pop.showPopover?.();
  place();
  render();
  btn.setAttribute('aria-expanded', 'true');
  (filter || list).focus();

  const onDown = (e) => {
    if (!pop.contains(e.target) && !btn.contains(e.target)) closeDropdown();
  };
  const onScroll = (e) => {
    if (!pop.contains(e.target)) place();
  };
  document.addEventListener('pointerdown', onDown, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', place);
  openDd = {
    sel,
    btn,
    pop,
    cleanup: () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', place);
    },
  };
}

// Selects are made in many places; style each as it reaches the page.
new MutationObserver((records) => {
  for (const r of records)
    for (const n of r.addedNodes) {
      if (n.nodeType !== 1) continue;
      if (n.tagName === 'SELECT') enhanceSelect(n);
      else n.querySelectorAll?.('select').forEach(enhanceSelect);
    }
}).observe(document.documentElement, { childList: true, subtree: true });
// A page change while a list is open: close it.
window.addEventListener('hashchange', () => closeDropdown());

// The owl mark, in dark ink on light themes and white ink on dark ones.
function logo() {
  return h('span', { class: 'logo' }, h('img', { src: '/logo.png', alt: '' }));
}

function avatar(url, size = 44) {
  if (!url) return null;
  return h('img', { src: url + (url.includes('?') ? '&' : '?') + 's=' + size, alt: '', loading: 'lazy' });
}

async function api(path, { method = 'GET', body } = {}) {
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

function toast(message, kind = '') {
  const el = h('div', { class: `toast ${kind}`, role: 'status' }, message);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), kind === 'bad' ? 7000 : 3500);
}

/** A run was started: say so, with a link to it on GitHub for whoever wants it (the page stays here). */
function runStarted(text, url) {
  return url ? [text, ' · ', h('a', { href: url, target: '_blank', rel: 'noopener' }, 'View on GitHub')] : text;
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function rel(t) {
  const s = Math.round((t - Date.now()) / 1000);
  const a = Math.abs(s);
  if (a < 45) return s >= 0 ? 'in a moment' : 'just now';
  if (a < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (a < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  return rtf.format(Math.round(s / 86400), 'day');
}
function absTime(t, timeZone) {
  return new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone });
}
function when(t, timeZone) {
  if (!t) return h('span', { class: 'muted' }, '—');
  return h('time', { datetime: new Date(t).toISOString(), title: absTime(t, timeZone) }, rel(t));
}
/** "47 min", "2 h 5 min": how late GitHub started a scheduled run. */
function lateBy(ms) {
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m} min`;
  const hrs = Math.floor(m / 60);
  return m % 60 ? `${hrs} h ${m % 60} min` : `${hrs} h`;
}

function delay(ms) {
  if (ms == null) return '—';
  const s = Math.max(0, ms) / 1000;
  if (s < 60) return `+${s < 10 ? s.toFixed(1) : Math.round(s)}s`;
  if (s < 3600) return `+${Math.round(s / 60)}m`;
  return `+${(s / 3600).toFixed(1)}h`;
}

function pill(kind, text, title) {
  return h('span', { class: `pill ${kind}`, title }, text);
}
function runPill(r) {
  if (!r) return pill('muted', 'never run');
  let p;
  if (r.error) p = pill('bad', 'dispatch failed', r.error);
  else if (r.conclusion === 'success') p = pill('good', 'success');
  else if (r.conclusion === 'cancelled' || r.conclusion === 'skipped') p = pill('muted', r.conclusion);
  else if (r.conclusion) p = pill('bad', r.conclusion.replace(/_/g, ' '));
  else if (r.status === 'in_progress') p = pill('warn', 'running');
  else p = pill('info', 'dispatched');
  if (!r.html_url) return p;
  const a = h('a', { href: r.html_url, target: '_blank', rel: 'noopener', title: 'Open on GitHub' });
  a.append(p);
  return a;
}

function timeZones() {
  const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return zones.includes('UTC') ? zones : ['UTC', ...zones];
}
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

// ---------- routing ----------

function route(opts) {
  const [path, query] = (location.hash.slice(1) || '/').split('?');
  const params = new URLSearchParams(query || '');
  if (params.get('error')) {
    toast(params.get('error'), 'bad');
    params.delete('error');
    history.replaceState(null, '', path === '/' && !params.size ? '/' : `#${path}${params.size ? '?' + params : ''}`);
  }
  if (!state.me) return renderSignedOut();
  let m;
  // Older links: the same page, with that organization and filter.
  if ((m = /^\/a\/([^/]+)$/.exec(path))) return goQuietly(homeHref({ org: decodeURIComponent(m[1]), status: params.get('status') }));
  if (path === '/workflows') return goQuietly(homeHref({ org: params.get('account'), show: params.get('show') }));

  let modal = null;
  if ((m = /^\/s\/(\d+)$/.exec(path))) modal = { key: `s/${m[1]}`, open: (d) => fillScheduleModal(d, Number(m[1])) };
  else if (path === '/chain/new') modal = { key: `chain/new?${params}`, open: (d) => fillNewChainModal(d, params) };
  else if ((m = /^\/chain\/(\d+)$/.exec(path))) modal = { key: `chain/${m[1]}`, open: (d) => fillChainModal(d, Number(m[1])) };
  else if ((m = /^\/chain\/(\d+)\/edit$/.exec(path))) modal = { key: `chain/${m[1]}/edit`, open: (d) => fillEditChainModal(d, Number(m[1])) };
  else if (path === '/new') modal = { key: `new?${params}`, open: (d) => fillNewModal(d, params) };
  else if (path === '/notify') modal = { key: 'notify', open: (d) => fillNotifyModal(d, params) };
  // A modal opens over the page as it is; the page's own links set what's selected.
  const sel = modal ? state.home?.sel || selFrom(new URLSearchParams()) : selFrom(params);
  if (!modal) state.homeHref = location.hash || '#/';
  const home = state.home;
  if (!opts?.quiet && home && home.seq === renderSeq && home.root.isConnected) home.select(sel);
  else {
    const seq = ++renderSeq;
    // A quiet redraw keeps the page as it is until the new one has its data.
    quietSeq = opts?.quiet ? seq : 0;
    renderHome(seq, sel).catch((e) => seq === renderSeq && e.message !== 'Signed out' && showError(e));
  }
  syncModal(modal);
}

/** Swap the address for `href` (no new history entry) and show it. */
function goQuietly(href) {
  history.replaceState(null, '', href);
  route();
}

/** What's selected, from the hash's query. */
function selFrom(params) {
  const num = (k) => Number(params.get(k)) || null;
  return { org: params.get('org') || null, repo: num('repo'), wf: num('wf'), chain: num('chain'), show: { scheduled: 'scheduled', chained: 'chained', chains: 'chained' }[params.get('show')] || '', status: params.get('status') || 'all', q: params.get('q') || '', tag: params.get('tag') || '' };
}

function homeHref(sel) {
  const q = new URLSearchParams();
  if (sel.org) q.set('org', sel.org);
  if (sel.repo) q.set('repo', sel.repo);
  if (sel.wf) q.set('wf', sel.wf);
  if (sel.show) q.set('show', sel.show);
  if (sel.chain) q.set('chain', sel.chain);
  if (sel.status && sel.status !== 'all') q.set('status', sel.status);
  if (sel.q) q.set('q', sel.q);
  if (sel.tag) q.set('tag', sel.tag);
  return '#/' + (q.size ? '?' + q : '');
}

function showError(e) {
  const main = app.querySelector('main');
  const box = h('div', { class: 'banner bad' }, e.message);
  if (main) main.replaceChildren(box);
  else app.replaceChildren(box);
}

async function boot() {
  // GitHub sends people back here (the App's Setup URL) right after they
  // install it or change its repos: ask GitHub again instead of using the cache.
  const fromGitHub = /[?&](installation_id|setup_action)=/.test(location.search);
  if (fromGitHub) history.replaceState(null, '', '/' + location.hash);
  try {
    state.me = await api(fromGitHub ? '/me?refresh=1' : '/me');
  } catch {
    state.me = null;
  }
  rememberSignedIn(Boolean(state.me));
  route();
  connectLive();
}
window.addEventListener('hashchange', () => route());

// The footer's star count, straight from GitHub's public API (60 requests an
// hour per visitor, so it's kept for the browser session). While the repo is
// private GitHub answers 404 and the count stays hidden.
const REPO_API = 'https://api.github.com/repos/pedrocatalao/exectly';
async function showStars() {
  const el = document.querySelector('.site-footer .stars');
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
showStars();

/** index.html reads this before drawing, to skip the landing page for people who are signed in. */
function rememberSignedIn(yes) {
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
  const path = (location.hash.slice(1) || '/').split('?')[0];
  if (path === '/new' || /^\/s\//.test(path) || document.querySelector('dialog[open]')) return;
  route({ quiet: true });
}

setInterval(checkAccess, ACCESS_CHECK_MS);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !state.me) return;
  // Back from accepting permissions on GitHub: ask right away.
  if (state.recheckAccess || Date.now() - lastCheck >= ACCESS_CHECK_MS) checkAccess();
});

// ---------- layout ----------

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
function icon(name, cls = 'nav-icon') {
  const el = h('span', { class: cls, 'aria-hidden': 'true' });
  el.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
  return el;
}

/**
 * Page frame: the top bar, with `status` (when the page last updated, and its
 * refresh button) next to the account, and the content below.
 */
function shell({ status, search } = {}, ...content) {
  const quiet = quietSeq === renderSeq && app.querySelector('main');
  if (quiet && content.length === 1 && content[0]?.classList?.contains('loading')) return;
  const me = state.me;
  const scrollY = window.scrollY;
  app.replaceChildren(
    h(
      'header',
      { class: `top${search ? ' with-search' : ''}` },
      h('a', { class: 'brand', href: '#/' }, logo(), h('span', { class: 'brand-name' }, 'Exectly.at')),
      search || h('div', { class: 'spacer' }),
      h(
        'div',
        { class: 'top-right' },
        status,
        h(
          'button',
          { class: 'user', type: 'button', title: 'Your account', onclick: () => accountDialog(me.user) },
          avatar(me.user.avatar_url),
          h('span', {}, me.user.login),
        ),
        h('form', { method: 'post', action: '/auth/logout', onsubmit: forgetActions }, h('button', { class: 'btn ghost small' }, 'Sign out')),
      ),
    ),
    h('div', { class: 'layout' }, h('main', {}, permissionBanners(null), content)),
  );
  if (quiet) window.scrollTo(0, scrollY);
}

// ---------- signed out ----------

// The landing page is plain HTML in index.html, so search engines and AI
// crawlers read it without running this script. It's kept here to show again
// whenever nobody is signed in.
const landing = app.querySelector('.landing');

function renderSignedOut() {
  rememberSignedIn(false);
  document.documentElement.classList.remove('signed-in');
  if (landing) app.replaceChildren(landing);
}

// ---------- the page ----------

/** Narrow screens show one pane at a time (see .home[data-level] in style.css). */
const narrowScreen = matchMedia('(max-width: 1099px)');
// Crossing into or out of one pane at a time shows rows again, which restarts their wave.
narrowScreen.addEventListener('change', () => state.home && requestAnimationFrame(() => syncWaves(state.home.root)));

/**
 * Everything on one page: the figures on top, then three panes. On the left
 * the organizations, and their repositories that have workflows; in the middle
 * the workflows of the repository picked (or of all); on the right the runs of
 * the workflow picked (or of all), with Exectly's delay where Exectly started
 * them. Each repo's workflows and runs come from GitHub (see loadOverview),
 * Exectly's schedules and dispatches from its database. Picking something
 * changes the hash, and the page redraws in place from what it has.
 */
/** Put every selected row's wave on one clock (the page's), so a redraw that
 * re-inserts the row carries on the wave instead of restarting it. */
function syncWaves(root) {
  for (const el of root.querySelectorAll('.wf-item.on, .nav-item.on, tr.kbd-cursor')) {
    for (const a of el.getAnimations()) if (a.animationName === 'selected-wave' && a.startTime !== 0) a.startTime = 0;
  }
}

/** Mark the search's matches in the workflows' names and repo/file lines. */
function markMatches(items, needle) {
  if (!window.CSS?.highlights || typeof Highlight === 'undefined') return;
  const ranges = [];
  if (needle) {
    for (const it of items) {
      for (const el of it.querySelectorAll('.name, .wf-info > .sub')) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const text = n.data.toLowerCase();
          for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
            const r = new Range();
            r.setStart(n, at);
            r.setEnd(n, at + needle.length);
            ranges.push(r);
          }
        }
      }
    }
  }
  CSS.highlights.set('search', new Highlight(...ranges));
}

// The page's keyboard: Tab between panes, arrows within them, typing goes to the search.
// A modal keeps the browser's own keys (Tab through its fields, Esc closes it).
document.addEventListener('keydown', (ev) => {
  if (!state.home?.root.isConnected || document.querySelector('dialog[open]')) return;
  state.home.onKey(ev);
});

async function renderHome(seq, sel, force = false) {
  state.home = null;
  if (!state.me.accounts.length) return shell({}, onboarding());
  const updated = h('span', { class: 'updated' });
  // Loading the repos shows here in place of when the page last heard from GitHub.
  const progress = progressMeter();
  // The selected organization's Slack and Google Chat channels.
  const notifyLink = h('a', { class: 'btn icon-btn notify-btn', href: '#/notify', 'aria-label': 'Notifications', title: 'Notifications: Slack and Google Chat' }, icon('bell', 'glyph'));
  const refreshButton = h(
    'button',
    {
      class: 'btn icon-btn',
      type: 'button',
      'aria-label': 'Refresh',
      title: 'Load everything again',
      onclick: () => {
        // Once the page is up, everything is read again in place: what's selected, open or scrolled stays put.
        if (shown && shown === state.home && seq === renderSeq) return shown.refresh();
        const again = ++renderSeq;
        quietSeq = again;
        renderHome(again, sel, true).catch((e) => again === renderSeq && e.message !== 'Signed out' && showError(e));
      },
    },
    icon('refresh', 'glyph'),
  );
  let shown = null; // this page's `home`, once it's up
  // Left of the search: when the page last heard from GitHub (or the repos loading), then refresh.
  const status = h('div', { class: 'top-status' }, h('span', { class: 'top-note' }, updated, progress), refreshButton);
  shell({ status }, h('div', { class: 'loading' }, 'Loading…'));
  const [{ schedules: firstSchedules }, { runs: firstOurs, chain_steps: firstSteps }, { chains: firstChains }] = await Promise.all([
    api('/schedules'),
    api('/runs?limit=100'),
    api('/chains'),
    loadRepos(),
  ]);
  if (seq !== renderSeq) return;
  const alive = () => seq === renderSeq;

  let schedules, scheduleFor, scheduleById, ourRun, refused, stepByRun, chainRuns;
  let schedVersion = 0;
  let chains = [];
  let chainsFor = new Map(); // workflow id → [{ a, i }]: the chains it's a step of
  const takeChains = (list) => {
    chains = list;
    state.chains = list;
    chainsFor = new Map();
    for (const a of list) a.steps.forEach((st, i) => chainsFor.set(st.workflow_id, [...(chainsFor.get(st.workflow_id) || []), { a, i }]));
    schedVersion++;
  };
  takeChains(firstChains);
  const takeSchedules = (list, ours, steps = []) => {
    // GitHub runs that were chain steps, by GitHub run id: Activity says which chain started them.
    stepByRun = new Map(steps.filter((x) => !x.triggered).map((x) => [x.workflow_run_id, x]));
    // Every GitHub run that was part of a chain, its trigger included: what Activity shows under Chained.
    chainRuns = new Map();
    for (const x of steps) chainRuns.set(x.workflow_run_id, [...(chainRuns.get(x.workflow_run_id) || []), x.chain_id]);
    schedules = list;
    // A workflow can have several schedules (say one per server, told apart by inputs or tags).
    scheduleFor = new Map();
    for (const s of list) scheduleFor.set(s.workflow_id, [...(scheduleFor.get(s.workflow_id) || []), s]);
    state.schedules = list; // for the tags the schedule form suggests
    scheduleById = new Map(list.map((s) => [s.id, s]));
    // Exectly's record of each run it started, by GitHub run id: that's where the delay is.
    ourRun = new Map(ours.filter((r) => r.workflow_run_id).map((r) => [r.workflow_run_id, r]));
    // Dispatches GitHub refused never became GitHub runs; they're listed from Exectly's side.
    refused = ours.filter((r) => r.error);
    schedVersion++;
  };
  takeSchedules(firstSchedules, firstOurs, firstSteps);
  let lastRead = JSON.stringify([firstSchedules, firstOurs, firstSteps, firstChains]); // what reloadSchedules last took

  let filters = applyRepoFilters(state.repos);
  const dataFor = new Map(); // repo id → GitHub's workflows and runs
  const errors = new Map();
  // "Show older" reads further back, a page per repo at a time, and shows 100 more rows.
  const olderByRepo = new Map();
  const noOlder = new Set(); // repos read back to their first run
  let limit = 100;

  const norm = (x) => {
    const acct = x.org ? state.me.accounts.find((a) => a.login === x.org) : null;
    const repo = x.repo ? filters.shown.find((r) => r.id === x.repo && (!acct || r.account_id === acct.id)) : null;
    return { org: acct ? acct.login : null, repo: repo ? repo.id : null, wf: x.wf || null, chain: x.chain || null, show: x.show || '', status: x.status || 'all', q: x.q || '', tag: x.tag || '' };
  };
  sel = norm(sel);
  const acctOf = () => (sel.org ? state.me.accounts.find((a) => a.login === sel.org) : null);
  const allInOrg = () => {
    const a = acctOf();
    return state.repos.filter((r) => !a || r.account_id === a.id);
  };
  const inOrg = () => {
    const a = acctOf();
    return filters.shown.filter((r) => !a || r.account_id === a.id);
  };
  const repoOf = () => (sel.repo ? filters.shown.find((r) => r.id === sel.repo) : null);
  const shownRepos = () => (repoOf() ? [repoOf()] : inOrg());
  // The search, over what each workflow shows: its name, org/repo and file.
  const needle = () => sel.q.trim().toLowerCase();
  const itemMatches = (it) => !needle() || it.dataset.find.includes(needle());
  let matchedWfs = null; // the workflows the search leaves, for the runs pane
  // Typing arms the search's own pick: when one workflow is left, it's selected (autoWf),
  // and unselected again once the search leaves more. A click disarms it.
  let armed = false;
  let autoWf = null;
  // A repo is listed once it's known to have workflows, so the list grows as GitHub answers rather than
  // starting with every repo and shrinking. Until then only a scheduled, picked or failed repo shows.
  const hasWorkflows = (r) =>
    dataFor.has(r.id) ? dataFor.get(r.id).workflows.length > 0 || schedules.some((s) => s.repo_id === r.id) : schedules.some((s) => s.repo_id === r.id) || sel.repo === r.id || errors.has(r.id);
  const wfName = (id) => {
    for (const d of dataFor.values()) {
      const w = d.workflows.find((x) => x.id === id);
      if (w) return w.name;
    }
    return scheduleFor.get(id)?.[0].workflow_name || null;
  };

  // Narrow screens: the pane showing, and the one a click moves to.
  let level = sel.wf ? 'runs' : sel.repo ? 'wfs' : 'nav';
  let pendingLevel = null;
  const setLevel = (l) => {
    level = l;
    root.dataset.level = l;
    root.querySelector(`.${l}-pane .pane-scroll`)?.scrollTo?.(0, 0);
  };
  const go = (next, lvl) => {
    armed = false;
    if ('wf' in next) autoWf = null;
    const href = homeHref(norm({ ...sel, ...next }));
    if (href === (location.hash || '#/')) return void (lvl && setLevel(lvl));
    pendingLevel = lvl || null;
    location.hash = href;
  };
  const link = (next, lvl, cls, ...kids) =>
    h(
      'a',
      {
        class: cls,
        href: homeHref(norm({ ...sel, ...next })),
        onclick: (ev) => {
          if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return;
          ev.preventDefault();
          go(next, lvl);
        },
      },
      ...kids,
    );
  /** Show `next` without a new history entry (typing, and the search's own pick). */
  const quietSelect = (next) => {
    const href = homeHref(norm(next));
    history.replaceState(null, '', href);
    state.homeHref = href;
    pendingLevel = level; // a narrow screen keeps the pane it shows
    home.select(next);
  };
  // --- the keyboard ---
  let activePane = null; // 'nav' | 'wfs' | 'runs', once a key picks one
  let navCol = 'orgs'; // the left pane's column the arrows move in
  let runKey = null; // the run picked in the activity table, by the arrows or a click (it waves like a selection)
  let clicked = null; // { el, key, pane }: the entry a click landed on, shown whole once the click is done
  let hashAtDown = ''; // the hash when it was pressed: a click that changes it picks through the hash, later
  /** Select from a key: no history entry. */
  const kbSelect = (next) => {
    armed = false;
    if ('wf' in next) autoWf = null;
    quietSelect({ ...sel, ...next });
    requestAnimationFrame(showCursor);
  };
  const paneEls = () => ({ nav: navPane, wfs: wfPane, runs: runPane });
  /** Draw the active pane and its cursor; from a key, also scroll the cursor into view. */
  const showCursor = (scroll = true) => {
    for (const [name, el] of Object.entries(paneEls())) el.classList.toggle('kbd-active', name === activePane);
    for (const col of navPane.querySelectorAll('.col')) col.classList.toggle('kbd-col', col.classList.contains(navCol));
    for (const tr of tbody.children) tr.classList.toggle('kbd-cursor', tr.dataset.key === runKey);
    updateFlow();
    const el =
      activePane === 'nav' ? navPane.querySelector(`.col.${navCol} .nav-item.on`) : activePane === 'wfs' ? wfList.querySelector('.wf-item.on') : activePane === 'runs' ? tbody.querySelector('tr.kbd-cursor') : null;
    if (!scroll) return;
    // At once, not smoothly: a held arrow key moves the cursor faster than a smooth scroll can follow.
    if (el) showWhole(el);
  };
  const entryKey = (el) => el.dataset.key || el.getAttribute('href') || '';
  /** The entry a click landed on, shown whole: its list scrolls up or down just enough, nothing else moves. */
  const showClicked = () => {
    const c = clicked;
    clicked = null;
    if (!c) return;
    showCursor(false);
    // Drawn again since the click? The same entry, by its key.
    const el = c.el.isConnected ? c.el : [...c.pane.querySelectorAll(ENTRY)].find((x) => entryKey(x) === c.key);
    if (el) showWhole(el);
  };
  const activate = (pane) => {
    root.classList.add('kbd');
    if (pane === 'nav' && activePane !== 'nav') navCol = sel.repo ? 'repos' : 'orgs';
    activePane = pane;
    if (narrowScreen.matches) setLevel(pane);
    showCursor();
  };
  const step = (list, current, d) => {
    const i = list.indexOf(current);
    return list[i < 0 ? (d > 0 ? 0 : list.length - 1) : Math.min(list.length - 1, Math.max(0, i + d))];
  };
  const arrow = (key) => {
    const d = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1;
    const across = key === 'ArrowLeft' || key === 'ArrowRight';
    if (activePane === 'nav') {
      if (across) return ((navCol = d > 0 ? 'repos' : 'orgs'), showCursor());
      if (navCol === 'orgs') {
        const org = step([null, ...state.me.accounts.map((a) => a.login)], sel.org, d);
        if (org !== sel.org) kbSelect({ org, repo: null, wf: null });
      } else {
        const repo = step([null, ...inOrg().filter(hasWorkflows).map((r) => r.id)], sel.repo, d);
        if (repo !== sel.repo) kbSelect({ repo, wf: null });
      }
    } else if (activePane === 'wfs') {
      if (across) return setShow(step(['', 'scheduled', 'chained'], sel.show, d));
      // Each workflow is a stop, and so is each chain on a line under it (its flow opens below).
      const stops = [...wfList.children].flatMap((it) => {
        const wf = Number(it.dataset.wf);
        return [`${wf}:`, ...[...it.querySelectorAll('.sched-line [data-chain]')].map((c) => `${wf}:${c.dataset.chain}`)];
      });
      const onLine = sel.chain && wfList.querySelector(`.sched-line [data-chain="${sel.chain}"]`);
      const next = step(stops, `${sel.wf}:${onLine ? sel.chain : ''}`, d);
      if (next) {
        const [wf, chain] = next.split(':').map((x) => Number(x) || null);
        if (wf !== sel.wf || chain !== (onLine ? sel.chain : null)) kbSelect({ wf, chain });
      }
    } else if (activePane === 'runs') {
      if (across) return setStatus(step(RUN_FILTERS.map(([k]) => k), sel.status, d));
      const key = step([...tbody.children].map((tr) => tr.dataset.key), runKey, d);
      if (key) ((runKey = key), showCursor());
    }
  };
  const enter = () => {
    if (activePane === 'wfs') {
      // Its schedule, or a new one (as its Schedule button would).
      const item = wfList.querySelector('.wf-item.on');
      const a = item?.querySelector('a[href^="#/s/"]') || item?.querySelector('a[href^="#/new"]');
      if (a) location.hash = a.getAttribute('href');
    } else if (activePane === 'runs') {
      const tr = tbody.querySelector('tr.kbd-cursor');
      const gh = tr?.querySelector('a[target="_blank"]');
      const ours = tr?.querySelector('a[href^="#/s/"]');
      if (gh) window.open(gh.href, '_blank', 'noopener');
      else if (ours) location.hash = ours.getAttribute('href');
    }
  };
  /** Esc: the search, then the chain, then the workflow, then the repo. */
  const back = () => {
    if (flowJob) return closeSteps();
    if (search.value) {
      search.value = '';
      search.dispatchEvent(new Event('input'));
    } else if (sel.chain) kbSelect({ chain: null });
    else if (sel.wf) kbSelect({ wf: null });
    else if (sel.repo) kbSelect({ repo: null });
  };
  const onKey = (ev) => {
    if (ev.defaultPrevented || ev.target === search || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.target.closest?.('input, textarea, select, [contenteditable]')) return;
    const k = ev.key;
    if (k === 'Tab') {
      ev.preventDefault();
      const order = ['nav', 'wfs', 'runs'];
      return activate(activePane ? order[(order.indexOf(activePane) + (ev.shiftKey ? 2 : 1)) % 3] : 'wfs');
    }
    if (k.startsWith('Arrow')) {
      ev.preventDefault();
      if (!activePane) return activate('wfs');
      root.classList.add('kbd');
      return arrow(k);
    }
    if (k === 'Escape') return void (ev.preventDefault(), back());
    if (k === 'Enter') {
      if (!activePane || ev.target.closest('a, button')) return;
      return void (ev.preventDefault(), enter());
    }
    if (k === '/') return void (ev.preventDefault(), search.focus());
    // Typing anywhere goes to the search, the first letter included.
    if (k.length === 1 && k !== ' ') {
      ev.preventDefault();
      search.focus();
      search.value += k;
      search.dispatchEvent(new Event('input'));
    }
  };
  // A click makes its pane the active one, shown as the keyboard shows it, with the cursor
  // where it landed: the arrows go on from there.
  const onPointer = (ev) => {
    const pane = ev.target.closest?.('.pane');
    if (!pane) return;
    root.classList.add('kbd');
    activePane = pane === navPane ? 'nav' : pane === wfPane ? 'wfs' : 'runs';
    if (activePane === 'nav') navCol = ev.target.closest('.col.repos') ? 'repos' : 'orgs';
    const tr = activePane === 'runs' && ev.target.closest('tbody tr[data-key]');
    if (tr) runKey = tr.dataset.key;
    // No scrolling here: the old cursor scrolled into view would move the list under the pointer
    // before the click lands, and the click would pick whatever moved there. Once it has landed and
    // picked an entry, that entry scrolls fully into view (a switch, a button or a link scrolls nothing).
    const control = ev.target.closest('a:not(.nav-item), button, input, select, label');
    const entry = !control && ev.target.closest(ENTRY);
    clicked = entry ? { el: entry, key: entryKey(entry), pane } : null;
    hashAtDown = location.hash;
    showCursor(false);
  };
  const onClickDone = () => {
    // A click that changed the hash is picked a moment later, and select() reveals it then: scrolling
    // now would go to the old cursor. One that didn't (a run row, or what was picked already) is here now.
    if (!clicked || location.hash !== hashAtDown) return;
    requestAnimationFrame(showClicked);
  };
  const autoPick = (items) => {
    if (!armed || !needle()) return;
    const only = items.length === 1 ? Number(items[0].dataset.wf) || null : null;
    let wf = sel.wf;
    if (only && (!sel.wf || sel.wf === autoWf)) wf = only;
    else if (!only && sel.wf && sel.wf === autoWf) wf = null;
    if (wf === sel.wf) return;
    autoWf = wf;
    queueMicrotask(() => alive() && quietSelect({ ...sel, wf }));
  };
  const search = h('input', { type: 'search', class: 'search', placeholder: 'Search workflows', 'aria-label': 'Search workflows by name, organization, repository or file', autocomplete: 'off', spellcheck: 'false' });
  search.addEventListener('input', () => {
    armed = true;
    // The search's own pick goes; it comes back if the new search still leaves one workflow.
    const wf = sel.wf && sel.wf === autoWf ? null : sel.wf;
    autoWf = null;
    quietSelect({ ...sel, q: search.value, wf });
    // On a narrow screen, show the workflows it filters.
    if (narrowScreen.matches && level === 'nav') setLevel('wfs');
  });
  search.addEventListener('keydown', (ev) => {
    if (ev.key === 'Tab') {
      ev.preventDefault();
      search.blur();
      return activate(activePane || 'wfs');
    }
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    if (!search.value) return search.blur();
    search.value = '';
    search.dispatchEvent(new Event('input'));
  });
  const backTo = (lvl, label) => h('button', { class: 'btn icon-btn back', type: 'button', 'aria-label': label, title: label, onclick: () => setLevel(lvl) }, icon('back', 'glyph'));

  // --- left: organizations and repositories ---
  const orgList = h('div', { class: 'nav-list' });
  const repoList = h('div', { class: 'nav-list' });
  const toggles = h('span', { class: 'chips tight' }); // Forks
  const navPane = h(
    'section',
    { class: 'pane nav-pane', 'aria-label': 'Organizations and repositories' },
    // One title across both columns, from the pane's left edge, like the other panes'.
    h(
      'div',
      { class: 'col-title' },
      h('span', {}, 'Repositories'),
      h(
        'span',
        { class: 'chips tight' },
        h('a', { class: 'chip org-add', href: state.me.install_url, target: '_blank', rel: 'noopener', title: 'Add an organization or account: install the GitHub App on it' }, 'Add org'),
        toggles,
      ),
    ),
    h(
      'div',
      { class: 'nav-cols' },
      h('div', { class: 'col orgs', 'aria-label': 'Organizations' }, orgList),
      h('div', { class: 'col repos' }, repoList),
    ),
  );
  const searchBox = h('label', { class: 'search-box top-search' }, icon('search', 'glyph'), search);
  const drawNav = (animate = false) => {
    drawToggles(); // the forks count follows the organization
    notifyLink.href = sel.org ? `#/notify?org=${encodeURIComponent(sel.org)}` : '#/notify';
    orgList.replaceChildren(
      link({ org: null, repo: null, wf: null }, null, `nav-item${sel.org ? '' : ' on'}`, icon('all'), h('span', { class: 'label' }, 'All')),
      ...state.me.accounts.map((a) => link({ org: a.login, repo: null, wf: null }, null, `nav-item${sel.org === a.login ? ' on' : ''}`, avatar(a.avatar_url), h('span', { class: 'label', title: a.login }, a.login))),
    );
    if (search.value !== sel.q) search.value = sel.q;
    const repos = inOrg().filter(hasWorkflows);
    const keyed = (key, el) => ((el.dataset.key = key), el);
    // Keyed, so a filter or another organization slides the list like the workflows and runs.
    syncRows(
      repoList,
      [
        keyed('all', link({ repo: null, wf: null }, 'wfs', `nav-item${sel.repo ? '' : ' on'}`, h('span', { class: 'label' }, 'All repositories'))),
        ...repos.map((r) =>
          keyed(
            String(r.id),
            link({ repo: r.id, wf: null }, 'wfs', `nav-item${sel.repo === r.id ? ' on' : ''}`, h('span', { class: 'label repo-name', title: r.full_name }, h('span', { class: 'owner' }, `${r.owner}/`), r.name)),
          ),
        ),
        ...(!repos.length
          ? [keyed('empty', h('p', { class: 'muted small pane-empty' }, progress.busy ? 'Looking for workflows…' : allInOrg().length ? 'No repositories with workflows here.' : 'No repositories here yet.'))]
          : []),
      ],
      animate,
    );
  };
  // Forks in the organization picked, shown or not.
  const drawToggles = () => toggles.replaceChildren(...repoFilterToggles(filters, onToggle, { forks: allInOrg().filter((r) => r.fork).length }));

  // --- middle: workflows ---
  const scheduledCount = h('span', { class: 'count' });
  const chainCount = h('span', { class: 'count' });
  const showChips = [
    ['', 'All'],
    ['scheduled', 'Scheduled', scheduledCount],
    ['chained', 'Chained', chainCount],
  ].map(([k, label, extra]) =>
    h('a', { class: 'chip', href: '#/', 'data-show': k, onclick: (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return;
      ev.preventDefault();
      setShow(k);
    } }, label, extra),
  );
  const setShow = (k) => {
    if (sel.show === k && !sel.tag) return;
    sel = { ...sel, show: k, tag: '' };
    home.sel = sel;
    history.replaceState(null, '', homeHref(sel));
    state.homeHref = homeHref(sel);
    drawWorkflows(true);
    // Under Chained, Activity shows chain runs; elsewhere, the workflows' runs.
    drawRuns(true);
  };
  /** Show only the schedules with this tag ('' for all again), and the runs of their workflows. */
  const setTag = (t) => {
    if (t === sel.tag) return;
    sel = { ...sel, tag: t };
    home.sel = sel;
    history.replaceState(null, '', homeHref(sel));
    state.homeHref = homeHref(sel);
    drawWorkflows(true);
    drawRuns(true);
  };
  /** A tag on a schedule's line: a click shows only the schedules that have it, a second click all again. */
  const tagLink = (t) =>
    h('a', {
      class: `stag${sameTag(t, sel.tag) ? ' on' : ''}`,
      href: homeHref({ ...sel, tag: t }),
      title: sameTag(t, sel.tag) ? 'Show every schedule again' : `Show only the schedules tagged “${t}”`,
      onclick: (ev) => {
        if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return;
        ev.preventDefault();
        setTag(sameTag(t, sel.tag) ? '' : t);
      },
    }, t);
  // The tag picked, next to All and Scheduled, with how many schedules have it; a click clears it.
  const tagChip = h('a', { class: 'chip on tag-filter', href: '#/', onclick: (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return;
    ev.preventDefault();
    setTag('');
  } });
  const drawTagChip = (count) => {
    tagChip.hidden = !sel.tag;
    if (!sel.tag) return;
    tagChip.href = homeHref({ ...sel, tag: '' });
    tagChip.title = 'Show every schedule again';
    tagChip.replaceChildren(icon('tag', 'glyph'), sel.tag, h('span', { class: 'count' }, String(count)), h('span', { class: 'x', 'aria-hidden': 'true' }, '×'));
  };
  const wfList = h('div', { class: 'wf-list' });
  const wfBody = h('div', {}, wfList);
  const chainHead = h('div', { class: 'flow-head' });
  const chainBody = h('div', { class: 'flow-body' });
  const chainGrip = h('div', { class: 'flow-grip', title: 'Drag to resize', 'aria-hidden': 'true' });
  const chainPanel = h('div', { class: 'flow-panel chain-flow', hidden: true }, chainGrip, chainHead, chainBody);
  const wfProblems = h('div', {});
  const wfPane = h(
    'section',
    { class: 'pane wfs-pane', 'aria-label': 'Workflows' },
    h(
      'div',
      { class: 'pane-head' },
      backTo('nav', 'Back to repositories'),
      h('div', { class: 'pane-title' }, h('span', { class: 'ttl' }, 'Workflows')),
      h('div', { class: 'chips filters' }, showChips, tagChip),
    ),
    h('div', { class: 'pane-scroll' }, wfProblems, wfBody),
  );

  // --- the chain flow, under Activity in place of a workflow's jobs: the picked chain's steps, and a run's path ---
  let chainShown = null; // { id, a, runId }: what the panel shows; runId null is the latest run
  let chainTimer = 0;
  let chainSeq = 0;
  const drawAutoPanel = () => {
    const a = sel.chain ? chains.find((x) => x.id === sel.chain) : null;
    if (a && chainPanel.hidden) chainPanel.style.height = flowHeight();
    chainPanel.hidden = !a;
    if (!a) {
      clearTimeout(chainTimer);
      chainShown = null;
      return;
    }
    if (chainShown?.id !== a.id) chainShown = { id: a.id, a, runId: null };
    else chainShown.a = a;
    const runs = chainShown.a.runs.filter((r) => r.status !== 'skipped');
    const run = (chainShown.runId && runs.find((r) => r.id === chainShown.runId)) || runs[0] || null;
    const pick = (r) => {
      chainShown.runId = r.id;
      drawAutoPanel();
    };
    // replaceChildren would print a false or null as text: only what's there goes in.
    chainHead.replaceChildren(...[
      h('span', { class: 'flow-ttl' }, a.name),
      run && pill(...chainRunPill(run)),
      h('span', { class: 'sub' }, run ? [when(run.started_at), ' · ', [run.kind === 'manual' ? `Run now${run.started_by ? ` by ${run.started_by}` : ''}` : `${run.steps[0]?.workflow_name} finished`, run.completed_at && run.completed_at - run.started_at >= 1000 ? `took ${spanOf(run.started_at, run.completed_at, 'completed')}` : ''].filter(Boolean).join(' · ')] : `${chainTrigger(a)} · no runs yet`),
      runs.length > 1 &&
        h(
          'span',
          { class: 'run-dots flow-runs', 'aria-label': 'Pick a run' },
          runs.slice(0, 8).reverse().map((r) => h('button', { type: 'button', class: `run-dot ${chainRunState(r)[0]}${r === run ? ' picked' : ''}`, title: `${chainRunState(r)[1]} · ${rel(r.started_at)}`, 'aria-label': `Show the run from ${rel(r.started_at)}`, onclick: () => pick(r) })),
        ),
      h('a', { class: 'flow-gh', href: `#/chain/${a.id}` }, 'Details'),
    ].filter(Boolean));
    const keepX = chainBody.scrollLeft;
    chainBody.replaceChildren(chainFlow(run ? run.steps : a.steps, run?.status || null));
    chainBody.scrollLeft = keepX;
    // A run going is followed until it's done.
    clearTimeout(chainTimer);
    if (run?.status === 'running') {
      const mine = ++chainSeq;
      chainTimer = setTimeout(async () => {
        if (mine !== chainSeq || !alive() || chainPanel.hidden) return;
        try {
          const { chain } = await api(`/chains/${a.id}`);
          if (mine !== chainSeq || !alive()) return;
          const i = chains.findIndex((x) => x.id === chain.id);
          if (i >= 0) chains[i] = chain;
          if (chain.runs[0]?.status !== 'running') return home.reloadSchedules();
        } catch {
          // read again on the next change
        }
        drawAutoPanel();
      }, 5000);
    }
  };
  /** The chains whose trigger is in the repos shown: what Chained counts. */
  const chainsShown = () => {
    const repos = shownRepos();
    return chains.filter((x) => repos.some((r) => r.id === x.steps[0]?.repo_id));
  };
  // Built items per repo, kept until its data, the schedules or the filter change,
  // so an update elsewhere doesn't rebuild (and unfocus) every item.
  const built = new Map();
  const itemsOf = (repo) => {
    const data = dataFor.get(repo.id);
    const key = `${sel.show}|${sel.tag}|${!sel.repo}|${schedVersion}`;
    const hit = built.get(repo.id);
    if (hit && hit.data === data && hit.key === key) return hit.items;
    const showRepo = !sel.repo;
    // With a tag picked, only the schedules that have it (and the workflows they're of).
    const tagged = (s) => !sel.tag || (s.tags || []).some((t) => sameTag(t, sel.tag));
    const mine = schedules.filter((s) => s.repo_id === repo.id && tagged(s));
    const schedsOf = (id) => (scheduleFor.get(id) || []).filter(tagged);
    let items;
    if (!data) items = sel.show === 'chained' ? [] : mine.map((s) => scheduledItem(repo, s, 'loading…', showRepo, tagLink));
    else {
      const known = new Set(data.workflows.map((w) => w.id));
      const startsChain = (w) => (chainsFor.get(w.id) || []).some((x) => x.i === 0 && x.a.steps[0].repo_id === repo.id);
      const workflows =
        sel.show === 'chained' ? data.workflows.filter(startsChain) : sel.show === 'scheduled' || sel.tag ? data.workflows.filter((w) => schedsOf(w.id).length) : data.workflows;
      items = [
        ...workflows.map((w) => workflowItem(repo, w, schedsOf(w.id), showRepo, data.runs, tagLink, chainsFor.get(w.id) || [])),
        // A schedule whose workflow GitHub no longer lists (deleted or renamed) stays reachable.
        ...(sel.show === 'chained' ? [] : mine.filter((s) => !known.has(s.workflow_id)).map((s) => scheduledItem(repo, s, 'GitHub no longer lists this workflow', showRepo, tagLink))),
      ];
    }
    for (const it of items) {
      const w = data?.workflows.find((x) => x.id === Number(it.dataset.wf));
      const scs = it.dataset.key.startsWith('s-') ? mine.filter((s) => `s-${s.id}` === it.dataset.key) : schedsOf(Number(it.dataset.wf));
      const sc = scs[0];
      it.dataset.find = [
        w?.name || sc?.workflow_name,
        repo.full_name,
        (w?.path || sc?.workflow_path || '').replace('.github/workflows/', ''),
        // Its schedules' tags and inputs, so "prod" or "eu-2" finds them.
        ...scs.flatMap((x) => [...(x.tags || []), ...inputPairs(x)]),
      ]
        .join(' ')
        .toLowerCase();
      // When it last ran, for the order: GitHub's latest run, or before GitHub answers, Exectly's last dispatch.
      it.dataset.last = String((w ? w.last_run?.created_at : Math.max(0, ...scs.map((x) => x.last_run?.dispatched_at || 0))) || 0);
    }
    built.set(repo.id, { data, key, items });
    return items;
  };
  const drawWorkflows = (animate = false) => {
    for (const c of showChips) {
      c.classList.toggle('on', !sel.tag && c.dataset.show === sel.show);
      c.href = homeHref({ ...sel, show: c.dataset.show, tag: '' });
    }
    const repos = shownRepos();
    const inRepos = schedules.filter((s) => repos.some((r) => r.id === s.repo_id));
    scheduledCount.textContent = String(inRepos.length);
    chainCount.textContent = String(chainsShown().length);
    drawTagChip(inRepos.filter((s) => (s.tags || []).some((t) => sameTag(t, sel.tag))).length);
    const shownErrors = repos.filter((r) => errors.has(r.id));
    wfProblems.replaceChildren(shownErrors.length ? h('div', { class: 'banner warn' }, `Could not read ${shownErrors.length} ${shownErrors.length === 1 ? 'repository' : 'repositories'}: ${errors.get(shownErrors[0].id)}`) : '');
    if (!repos.length) {
      matchedWfs = needle() || sel.tag ? new Set() : null;
      autoPick([]);
      return wfBody.replaceChildren(noReposCard(allInOrg()));
    }
    // The latest run first; workflows that never ran keep their order, at the end.
    const items = repos
      .flatMap(itemsOf)
      .filter(itemMatches)
      .sort((a, b) => Number(b.dataset.last) - Number(a.dataset.last));
    matchedWfs = needle() || sel.tag ? new Set(items.map((it) => Number(it.dataset.wf))) : null;
    for (const it of items) {
      it.classList.toggle('on', Number(it.dataset.wf) === sel.wf);
      for (const c of it.querySelectorAll('[data-chain]')) c.classList.toggle('on', Number(c.dataset.chain) === sel.chain);
    }
    autoPick(items);
    if (!items.length) {
      wfList.replaceChildren();
      return wfBody.replaceChildren(
        h('p', { class: 'muted pane-empty' }, needle() ? `No workflows match “${sel.q.trim()}”.` : sel.tag ? `No schedule here is tagged “${sel.tag}”.` : progress.busy ? 'Loading workflows…' : sel.show === 'scheduled' ? ['Nothing is scheduled here yet. Click ', h('strong', {}, 'Schedule'), ' next to a workflow under ', h('a', { href: homeHref({ ...sel, show: '' }) }, 'All'), '.'] : sel.show === 'chained' ? ['No workflow here starts a chain yet. Click ', h('strong', {}, 'Chain it'), ' next to a workflow under ', h('a', { href: homeHref({ ...sel, show: '' }) }, 'All'), '.'] : 'No workflows here.'),
      );
    }
    if (!wfBody.contains(wfList)) {
      wfBody.replaceChildren(wfList);
      animate = false;
    }
    const placed = syncRows(wfList, items, animate);
    // After the items are in place: moving a node drops the ranges inside it.
    // An animated update places them only after the fade-out, so mark again then.
    const gen = wfList._gen;
    markMatches(items, needle());
    placed.then(() => alive() && gen === wfList._gen && markMatches(items, needle()));
  };
  /** A chain on a workflow's row: its flow opens under Activity, and its row is picked, the cursor on it.
   * Under Chained, Activity shows the chain's runs, not the workflow's. A click always picks: Esc goes back. */
  const pickChain = (el) => {
    const id = Number(el.dataset.chain);
    const wf = Number(el.closest('.wf-item')?.dataset.wf) || null;
    go({ chain: id, wf }, 'runs');
  };
  const pickWorkflow = (item) => {
    const id = Number(item.dataset.wf);
    // A click always picks it (Esc goes back to all runs). A chain's flow open below closes: the row is the workflow, not the chain.
    go({ wf: id, chain: null }, 'runs');
  };
  wfList.addEventListener('click', (ev) => {
    if (ev.target.closest('a, button, input, select, label')) return;
    const item = ev.target.closest('.wf-item');
    // A chain's line picks it wherever it's clicked, from dashed line to dashed line and edge to edge:
    // the area its cursor covers, the row's side padding included.
    const line = item && [...item.querySelectorAll('.sched-line')].find((l) => {
      const r = l.getBoundingClientRect();
      return ev.clientY >= r.top && ev.clientY < r.bottom;
    });
    const chain = line ? line.querySelector('[data-chain]') : ev.target.closest('[data-chain]');
    if (chain) pickChain(chain);
    else if (item) pickWorkflow(item);
  });
  wfList.addEventListener('keydown', (ev) => {
    if (ev.key === ' ' && ev.target.classList.contains('wf-item')) {
      ev.preventDefault();
      pickWorkflow(ev.target);
    }
  });

  // --- right: runs ---
  const runTitle = h('div', { class: 'pane-title' });
  const statusChips = RUN_FILTERS.map(([k, label]) =>
    h('a', { class: 'chip', href: '#/', 'data-status': k, onclick: (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return;
      ev.preventDefault();
      setStatus(k);
    } }, label),
  );
  const setStatus = (k) => {
    if (sel.status === k) return;
    sel = { ...sel, status: k };
    home.sel = sel;
    history.replaceState(null, '', homeHref(sel));
    state.homeHref = homeHref(sel);
    drawRuns(true);
  };
  const tbody = h('tbody', {});
  const table = activityTable(tbody);
  const runBanner = h('div', {});
  const runBody = h('div', {}, h('div', { class: 'loading' }, 'Loading runs…'));
  const more = h('button', { class: 'btn more-btn', type: 'button', onclick: () => showOlder() }, 'Show older');
  const moreRow = h('div', { class: 'more-row' }, more);
  // The run flow, under the runs: the selected workflow's jobs, and a picked run's progress.
  const flowHead = h('div', { class: 'flow-head' });
  const flowBody = h('div', { class: 'flow-body' });
  const flowGrip = h('div', { class: 'flow-grip', title: 'Drag to resize', 'aria-hidden': 'true' });
  const flowPanel = h('div', { class: 'flow-panel', hidden: true }, flowGrip, flowHead, flowBody);
  const runPane = h(
    'section',
    { class: 'pane runs-pane', 'aria-label': 'Runs' },
    h('div', { class: 'pane-head' }, backTo('wfs', 'Back to workflows'), runTitle, h('div', { class: 'chips filters' }, statusChips)),
    h('div', { class: 'pane-scroll' }, runBanner, runBody),
    flowPanel,
    chainPanel,
  );
  // One height for both: the bottom of Activity shows a workflow's jobs, or a chain picked in Workflows.
  resizablePanel(flowPanel, flowGrip, runPane, 'flowHeight');
  resizablePanel(chainPanel, chainGrip, runPane, 'flowHeight');
  const runsOf = (repo) => {
    const recent = dataFor.get(repo.id)?.runs || [];
    const older = olderByRepo.get(repo.id) || [];
    if (!older.length) return recent;
    const seen = new Set(recent.map((r) => r.id));
    return [...recent, ...older.filter((r) => !seen.has(r.id))];
  };
  const showOlder = async () => {
    more.disabled = true;
    more.textContent = 'Loading…';
    limit += 100;
    const want = shownRepos().filter((r) => !noOlder.has(r.id) && dataFor.has(r.id));
    await Promise.all(
      want.map(async (repo) => {
        const mine = runsOf(repo);
        const before = mine.length ? Math.min(...mine.map((r) => r.created_at)) : Date.now();
        try {
          const page = await api(`/repos/${repo.id}/runs?before=${before}`);
          olderByRepo.set(repo.id, [...(olderByRepo.get(repo.id) || []), ...page.runs]);
          if (!page.more) noOlder.add(repo.id);
        } catch (e) {
          toast(`${repo.full_name}: ${e.message}`, 'bad');
        }
      }),
    );
    if (!alive()) return;
    more.disabled = false;
    more.textContent = 'Show older';
    drawRuns();
  };
  // A run's row, kept while nothing it shows has changed: rebuilt, it would lose the pointer's hover.
  // "2 hours ago" and the like are written again once a minute.
  const rowMemo = new WeakMap();
  const rowOf = (x) => {
    const minute = Math.floor(Date.now() / 60_000);
    const hit = rowMemo.get(x.run || x.refused);
    if (hit && hit.repo === x.repo && hit.ours === x.ours && hit.step === x.step && hit.minute === minute) return hit.tr;
    const tr = activityRow(x);
    rowMemo.set(x.run || x.refused, { repo: x.repo, ours: x.ours, step: x.step, minute, tr });
    return tr;
  };
  const drawRuns = (animate = false) => {
    for (const c of statusChips) {
      c.classList.toggle('on', c.dataset.status === sel.status);
      c.href = homeHref({ ...sel, status: c.dataset.status });
    }
    const chained = sel.show === 'chained';
    const pickedChain = chained && sel.chain ? chains.find((x) => x.id === sel.chain) || null : null;
    const wf = pickedChain ? null : sel.wf;
    runPane.classList.toggle('one-wf', Boolean(wf));
    const acct = acctOf();
    const repo = repoOf();
    runTitle.replaceChildren(
      ...(pickedChain
        ? [h('span', { class: 'ttl' }, pickedChain.name), h('button', { class: 'btn icon-btn clear', type: 'button', 'aria-label': 'Show every chain’s runs', title: 'Show every chain’s runs', onclick: () => go({ chain: null }) }, icon('close', 'glyph'))]
        : wf
        ? [h('span', { class: 'ttl' }, wfName(wf) || 'Workflow'), h('button', { class: 'btn icon-btn clear', type: 'button', 'aria-label': 'Show every workflow’s runs', title: 'Show every workflow’s runs', onclick: () => go({ wf: null }) }, icon('close', 'glyph'))]
        : [h('span', { class: 'ttl' }, 'Activity'), h('span', { class: 'muted scope' }, `${chained ? 'chains · ' : ''}${repo ? repo.full_name : acct ? acct.login : 'all repositories'}${needle() ? ` · “${sel.q.trim()}”` : ''}`)]),
    );
    const repos = shownRepos();
    const shownErrors = repos.filter((r) => errors.has(r.id) && !dataFor.has(r.id));
    runBanner.replaceChildren(shownErrors.length ? h('div', { class: 'banner warn' }, `Could not read ${shownErrors.length} ${shownErrors.length === 1 ? 'repository' : 'repositories'}: ${errors.get(shownErrors[0].id)}`) : '');
    if (!repos.length) {
      tbody.replaceChildren();
      return runBody.replaceChildren(h('p', { class: 'muted pane-empty' }, 'No repositories here.'));
    }
    // Nothing picked, a search on: the runs of the workflows it leaves.
    const wanted = (id) => (wf ? id === wf : !matchedWfs || matchedWfs.has(id));
    // Under Chained: only runs that were part of a chain (the picked one's, across its workflows).
    const inChains = (run) => !chained || (pickedChain ? (chainRuns.get(run.id) || []).includes(pickedChain.id) : chainRuns.has(run.id));
    const all = repos.flatMap((r) => runsOf(r).filter((run) => (pickedChain || wanted(run.workflow_id)) && inChains(run)).map((run) => ({ repo: r, run, ours: ourRun.get(run.id), step: stepByRun.get(run.id) })));
    const byName = new Map(repos.map((r) => [r.full_name, r]));
    const failedDispatches = !chained && (sel.status === 'all' || sel.status === 'failed')
      ? refused
          .filter((r) => byName.has(`${r.owner}/${r.repo}`) && wanted(scheduleById.get(r.schedule_id)?.workflow_id))
          .map((r) => ({ repo: byName.get(`${r.owner}/${r.repo}`), refused: r, at: r.dispatched_at }))
      : [];
    // Running (and queued) runs first, then the newest.
    const matching = [...all.filter((x) => runMatches(x.run, sel.status)).map((x) => ({ ...x, at: x.run.created_at, live: x.run.status !== 'completed' })), ...failedDispatches].sort(
      (a, b) => Number(Boolean(b.live)) - Number(Boolean(a.live)) || b.at - a.at,
    );
    const rows = matching.slice(0, limit);
    // More to show: rows past the limit, or a repo not yet read back to its first run.
    moreRow.hidden = !(matching.length > limit || repos.some((r) => dataFor.has(r.id) && !noOlder.has(r.id)));
    if (!rows.length) {
      tbody.replaceChildren();
      return runBody.replaceChildren(h('p', { class: 'muted pane-empty' }, progress.busy ? 'Loading runs…' : 'No runs match.'), moreRow);
    }
    if (!runBody.contains(table)) {
      runBody.replaceChildren(table, moreRow);
      animate = false;
    }
    const trs = rows.map(rowOf);
    for (const tr of trs) tr.classList.toggle('kbd-cursor', tr.dataset.key === runKey);
    syncRows(tbody, trs, animate);
    updateFlow();
  };

  // --- the run flow ---
  let flowKey = null; // what the panel shows: a run (and its attempt) or a workflow file
  let flowCtx = null; // { repo, w, run }
  let flowData = null; // the server's answer: { path, jobs, run?, run_jobs? }
  let flowError = null;
  let flowJob = null; // the box whose steps are open
  let flowSeq = 0;
  let flowTimer = 0;
  /** The selected workflow, and the repo it's in. */
  const wfIn = (id) => {
    for (const repo of filters.shown) {
      const w = dataFor.get(repo.id)?.workflows.find((x) => x.id === id);
      if (w) return { repo, w };
    }
    return null;
  };
  /** Show what's selected: the picked run, or the workflow's own jobs. Fetches only when that changes. */
  const updateFlow = () => {
    // A chain picked shows its own flow here instead.
    const found = sel.wf && !sel.chain ? wfIn(sel.wf) : null;
    if (found && flowPanel.hidden) flowPanel.style.height = flowHeight();
    flowPanel.hidden = !found;
    if (!found) {
      clearTimeout(flowTimer);
      flowKey = flowCtx = flowData = flowJob = null;
      return;
    }
    const { repo, w } = found;
    const run = runKey?.startsWith('run-') ? runsOf(repo).find((r) => `run-${r.id}` === runKey && r.workflow_id === w.id) || null : null;
    const key = run ? `${repo.id}:run:${run.id}:${run.attempt}` : `${repo.id}:file:${w.path}`;
    // A live run that has moved on (the runs list heard it) is read again at once.
    const moved = run && flowData?.run && flowData.run.id === run.id && run.status !== flowData.run.status;
    if (key === flowKey && !moved) return;
    if (key !== flowKey) {
      flowKey = key;
      flowJob = null;
      flowData = null;
    }
    flowCtx = { repo, w, run };
    flowError = null;
    loadFlow();
  };
  const loadFlow = async () => {
    clearTimeout(flowTimer);
    const mine = ++flowSeq;
    const { repo, w, run } = flowCtx;
    drawFlow();
    try {
      const data = await api(run ? `/repos/${repo.id}/runs/${run.id}/flow?attempt=${run.attempt}` : `/repos/${repo.id}/flow?path=${encodeURIComponent(w.path)}`);
      if (mine !== flowSeq || !alive()) return;
      flowData = data;
    } catch (e) {
      if (mine !== flowSeq || !alive()) return;
      if (e.message === 'Signed out') return;
      flowError = e.message;
    }
    drawFlow();
    // A run still going is followed until it's done, while the panel shows it.
    if (run && flowData?.run && flowData.run.status !== 'completed') {
      flowTimer = setTimeout(() => mine === flowSeq && alive() && root.isConnected && !flowPanel.hidden && loadFlow(), 5000);
    }
  };
  const closeSteps = () => {
    flowJob = null;
    drawFlow();
  };
  const drawFlow = () => {
    if (!flowCtx) return;
    const { repo, w } = flowCtx;
    const run = flowData?.run || flowCtx.run;
    const file = w.path.replace('.github/workflows/', '');
    flowHead.replaceChildren(
      ...(run
        ? [
            h('span', { class: 'flow-ttl' }, `Run #${run.number}`),
            ghRunPill(run, stepByRun?.get(run.id)?.chain_id),
            h('span', { class: 'sub' }, [run.title, run.branch, runTime(run)].filter(Boolean).join(' · ')),
            h('a', { class: 'flow-gh', href: run.html_url, target: '_blank', rel: 'noopener' }, 'Open on GitHub ↗'),
          ]
        : [
            h('span', { class: 'flow-ttl' }, 'Jobs'),
            h('span', { class: 'sub' }, `${file} on ${repo.default_branch || 'the default branch'} · pick a run to see how it went`),
          ]),
    );
    if (flowError) return flowBody.replaceChildren(h('p', { class: 'muted flow-empty' }, `Could not read the flow: ${flowError}`));
    if (!flowData) return flowBody.replaceChildren(h('p', { class: 'muted flow-empty' }, 'Loading…'));
    const nodes = flowNodes(flowData.jobs, flowData.run ? flowData.run_jobs : null, flowData.run);
    if (!nodes.length) return flowBody.replaceChildren(h('p', { class: 'muted flow-empty' }, 'No jobs to show for this workflow.'));
    const open = flowJob && nodes.find((n) => n.key === flowJob);
    if (!open) flowJob = null;
    const keepX = flowBody.scrollLeft;
    const keepY = flowBody.scrollTop;
    flowBody.replaceChildren(open ? stepsView(open) : flowGraph(nodes, (n) => ((flowJob = n.key), drawFlow())));
    if (!open) [flowBody.scrollLeft, flowBody.scrollTop] = [keepX, keepY];
  };
  const stepsView = (n) => {
    const steps = n.rj
      ? n.rj.steps.map((st) =>
          h(
            'li',
            { class: `flow-step ${flowState(st)}${/^(Set up job|Complete job|Post )/.test(st.name) ? ' chore' : ''}` },
            icon(`st-${flowState(st)}`, 'st'),
            h('a', { class: 'name', href: `${n.rj.html_url}#step:${st.number}:1`, target: '_blank', rel: 'noopener', title: 'Open its log on GitHub' }, st.name),
            h('span', { class: 'sub' }, spanOf(st.started_at, st.completed_at, st.status)),
          ),
        )
      : (n.job?.steps || []).map((name) => h('li', { class: 'flow-step idle' }, icon('st-wait', 'st'), h('span', { class: 'name' }, name)));
    const note = !steps.length && h('p', { class: 'muted flow-empty' }, n.job?.uses ? `Calls ${n.job.uses}: its jobs show as their own boxes when it runs.` : n.rj ? 'Waiting for a runner…' : 'No steps listed.');
    return h(
      'div',
      { class: 'flow-steps' },
      h(
        'div',
        { class: 'flow-crumb' },
        h('button', { class: 'btn ghost small', type: 'button', onclick: closeSteps }, '← All jobs'),
        h('span', { class: 'name' }, n.label),
        h('span', { class: 'sub' }, n.rj ? spanOf(n.rj.started_at, n.rj.completed_at, n.rj.status) : ''),
      ),
      steps.length ? h('ol', { class: 'flow-step-list' }, steps) : note,
    );
  };

  // --- figures, for what's selected: every org, one org, or one repo ---
  const tilesSlot = h('div', { class: 'tiles-slot' });
  const upNext = h('div', { class: 'tile up-next' });
  /** The organization and repo the figures are for (the workflow picked and the filters don't narrow them). */
  const statsScope = () => {
    const a = acctOf();
    return { accountId: a ? a.id : null, repoId: sel.repo };
  };
  const inStatsScope = (accountId, repoId) => {
    const sc = statsScope();
    return (!sc.repoId || repoId === sc.repoId) && (!sc.accountId || accountId === sc.accountId);
  };
  /** The next run due among the selection's schedules, and how many of its runs are going right now. */
  let refreshedFor = null; // the overdue time a fresh read of the schedules was asked for
  const drawUpNext = () => {
    const now = Date.now();
    const due = schedules.filter((x) => x.enabled && x.next_run_at && inStatsScope(x.account_id, x.repo_id)).sort((a, b) => a.next_run_at - b.next_run_at);
    const first = due[0];
    // The schedules were read when the page loaded. Once the first one's time has passed, the
    // server has moved it on: read them again, once per overdue time, and show "now" meanwhile.
    if (first && first.next_run_at < now - 30_000 && refreshedFor !== first.next_run_at) {
      refreshedFor = first.next_run_at;
      home.reloadSchedules().catch(() => {});
    }
    let running = 0;
    for (const repo of filters.shown) if (inStatsScope(repo.account_id, repo.id)) running += (dataFor.get(repo.id)?.runs || []).filter((r) => r.status !== 'completed').length;
    const badge =
      running > 0 &&
      h(
        'button',
        {
          class: 'running-badge',
          type: 'button',
          title: sel.repo ? 'Show what’s running in this repo' : sel.org ? `Show what’s running in ${sel.org}` : 'Show what’s running, in every repo',
          onclick: () => {
            location.hash = homeHref(norm({ ...sel, wf: null, status: 'running' }));
          },
        },
        h('i', { 'aria-hidden': 'true' }),
        `${running} running`,
      );
    const repoName = first && state.repos.find((r) => r.id === first.repo_id)?.full_name;
    upNext.replaceChildren(
      h('div', { class: 'k tagged' }, h('span', { class: 'win fits' }, h('span', { class: 'ttl' }, 'Up next')), badge),
      h('div', { class: 'v' }, first ? (first.next_run_at <= now ? 'now' : when(first.next_run_at, first.timezone)) : '—'),
      h(
        'div',
        { class: 's', title: first ? `${wfName(first.workflow_id) || first.description} · ${repoName || ''} · ${absTime(first.next_run_at, first.timezone)}` : '' },
        first ? [wfName(first.workflow_id) || first.description, repoName && ` · ${repoName}`] : 'nothing scheduled',
      ),
    );
  };
  let statsSeq = 0;
  let statsKey = null; // the scope the figures shown are for
  let statsTimer = 0;
  const loadStats = async () => {
    const { accountId, repoId } = statsScope();
    const q = repoId ? `?repo_id=${repoId}` : accountId ? `?account_id=${accountId}` : '';
    if (q === statsKey) return;
    statsKey = q;
    const mine = ++statsSeq;
    const current = () => mine === statsSeq && alive();
    try {
      const stats = await api('/stats' + q);
      if (!current()) return;
      const tiles = statTiles(stats, upNext);
      tilesSlot.replaceChildren(tiles);
      // GitHub's own cron figures need GitHub, so they come after.
      api('/stats/github' + q).then(({ github, days }) => current() && githubTurns(tiles, github, days), () => {});
    } catch (e) {
      if (current() && e.message !== 'Signed out') toast(e.message, 'bad');
    }
  };

  const root = h('div', { class: 'home' }, tilesSlot, h('div', { class: 'panes' }, navPane, wfPane, runPane));

  let drawQueued = false;
  const drawAll = (animate = false) => {
    drawNav(animate);
    drawWorkflows(animate);
    drawRuns(animate);
    drawUpNext();
  };
  const drawSoon = () => {
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(() => {
      drawQueued = false;
      if (alive()) drawAll();
    });
  };

  // When the page last heard from GitHub, in the top bar.
  let updatedAt = null;
  const showUpdated = () => {
    updated.textContent = progress.busy || !updatedAt ? 'updating…' : Date.now() - updatedAt < 45_000 ? 'updated just now' : `updated ${rel(updatedAt)}`;
    updated.title = updatedAt ? absTime(updatedAt) : '';
  };
  const ticker = setInterval(() => (alive() && root.isConnected ? (showUpdated(), drawUpNext()) : clearInterval(ticker)), 15_000);

  const onData = (repo, data, err) => {
    if (!alive()) return;
    if (err) {
      if (!dataFor.has(repo.id)) errors.set(repo.id, `${repo.full_name}: ${err.message}`);
    } else {
      errors.delete(repo.id);
      // Read again and unchanged: keep the old copy, so its rows on screen aren't built again.
      const prev = dataFor.get(repo.id);
      dataFor.set(repo.id, prev && sameActions(prev, data) ? prev : data);
    }
    drawSoon();
  };
  const loadAll = async (repos, opts = {}) => {
    showUpdated();
    await loadOverview(repos, { ...opts, progress, alive }, onData);
    if (!alive()) return;
    updatedAt = Date.now();
    showUpdated();
    drawAll();
  };
  const onToggle = () => {
    filters = applyRepoFilters(state.repos);
    drawToggles();
    sel = norm(sel);
    home.sel = sel;
    const unloaded = filters.shown.filter((r) => !dataFor.has(r.id) && !errors.has(r.id));
    goLive(seq, filters.shown, onData);
    drawAll(true);
    if (unloaded.length) loadAll(unloaded);
  };

  const home = {
    seq,
    root,
    sel,
    /** Show what `next` picks (from the hash). */
    select(next) {
      const prev = sel;
      sel = norm(next);
      home.sel = sel;
      const lvl = pendingLevel;
      pendingLevel = null;
      setLevel(lvl || (sel.wf ? 'runs' : sel.repo ? 'wfs' : 'nav'));
      const scope = prev.org !== sel.org || prev.repo !== sel.repo || prev.wf !== sel.wf;
      const searched = prev.q !== sel.q;
      drawNav(prev.org !== sel.org);
      const retagged = prev.tag !== sel.tag;
      drawWorkflows(scope || searched || retagged || prev.show !== sel.show);
      if (prev.chain !== sel.chain || prev.show !== sel.show) {
        drawWorkflows();
        drawAutoPanel();
      }
      drawRuns(scope || searched || retagged || prev.status !== sel.status || prev.chain !== sel.chain || prev.show !== sel.show);
      if (clicked) requestAnimationFrame(showClicked);
      // The figures follow the org and repo; arrow keys can step through several, so they wait a moment.
      if (prev.org !== sel.org || prev.repo !== sel.repo) {
        drawUpNext();
        clearTimeout(statsTimer);
        statsTimer = setTimeout(loadStats, 250);
      }
    },
    /** A schedule's modal opened: pick its workflow underneath, for when it closes. */
    reveal(s) {
      const next = { ...sel, org: sel.org && sel.org !== s.account ? null : sel.org, repo: sel.repo && sel.repo !== s.repo_id ? s.repo_id : sel.repo, wf: s.workflow_id };
      state.homeHref = homeHref(norm(next));
      pendingLevel = 'runs';
      home.select(next);
    },
    /** Schedules changed here: read them (and Exectly's runs) again. */
    async reloadSchedules() {
      const [{ schedules: list }, { runs, chain_steps }, { chains: chainList }] = await Promise.all([api('/schedules'), api('/runs?limit=100'), api('/chains')]);
      if (!alive()) return;
      const read = JSON.stringify([list, runs, chain_steps, chainList]);
      if (read !== lastRead) {
        lastRead = read;
        takeChains(chainList);
        takeSchedules(list, runs, chain_steps);
        drawAutoPanel();
      }
      statsKey = null; // read the figures again
      loadStats();
      drawAll();
    },
    /** The refresh button: schedules, Exectly's runs, the figures and every repo's workflows and runs, read again. */
    async refresh() {
      if (refreshing) return;
      refreshing = true;
      try {
        await Promise.all([
          home.reloadSchedules().catch((e) => e.message !== 'Signed out' && toast(e.message, 'bad')),
          loadAll(filters.shown, { force: true }),
        ]);
      } finally {
        refreshing = false;
      }
    },
    workflowName: wfName,
    onKey,
  };
  let refreshing = false;
  root.addEventListener('pointerdown', onPointer);
  root.addEventListener('click', onClickDone);
  // A row that's re-inserted, or shown again (another pane on a narrow screen), starts its animation over.
  let waveQueued = false;
  const waveSoon = () => {
    if (waveQueued) return;
    waveQueued = true;
    requestAnimationFrame(() => ((waveQueued = false), syncWaves(root)));
  };
  new MutationObserver(waveSoon).observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'data-level'] });

  drawToggles();
  drawAll();
  drawAutoPanel();
  setLevel(level);
  await loadStats();
  if (!alive()) return;
  // Notifications sits just left of the search, the two centred together.
  // Refresh sits left of the search, notifications right of it.
  shell({ status: notifyLink, search: h('div', { class: 'top-find' }, status, searchBox) }, root);
  state.home = home;
  shown = home;
  if (state.pendingReveal) {
    home.reveal(state.pendingReveal);
    state.pendingReveal = null;
  }
  goLive(seq, filters.shown, onData);
  await loadAll(filters.shown, { force });
}

/** A panel under a pane's list whose top edge drags to resize it; its height is kept for next time. */
/** The height last dragged for the panel under Activity (a workflow's jobs, or a chain's flow). */
const flowHeight = () => `${Number(localStorage.getItem('flowHeight')) || 260}px`;

function resizablePanel(panel, grip, pane, key) {
  const MIN = 120;
  panel.style.height = `${Number(localStorage.getItem(key)) || 260}px`;
  grip.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    const startY = ev.clientY;
    const startH = panel.offsetHeight;
    grip.setPointerCapture(ev.pointerId);
    const move = (e) => {
      const max = Math.max(MIN, pane.clientHeight - 140);
      panel.style.height = `${Math.max(MIN, Math.min(max, startH - (e.clientY - startY)))}px`;
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      localStorage.setItem(key, String(panel.offsetHeight));
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
  });
}

/** A workflow in the middle pane: its name and buttons, then its repo, file and schedule, and its last run. */
function wfItem({ key, wf }, title, buttons, info, last, lines = null) {
  return h(
    'div',
    { class: 'wf-item', 'data-key': key, 'data-wf': wf, tabindex: '0' },
    h('div', { class: 'wf-top' }, h('div', { class: 'wf-title' }, title), buttons),
    h('div', { class: 'wf-bot' }, h('div', { class: 'wf-info' }, info), h('div', { class: 'wf-last' }, last)),
    lines,
  );
}

/** A workflow's controls in five fixed places, so each kind lines up down the list: the on/off
 * switch, settings, schedule (another one, once it has one), chain it, then run, against the right edge.
 * A row without one keeps its place empty. */
function itemButtons(onOff, settings, schedule, chain, run) {
  const slots = [onOff, settings, schedule, chain, run];
  return slots.some(Boolean) ? h('div', { class: 'slots' }, slots.map((b) => b || h('span'))) : null;
}

/** Delete a schedule or chain from its line: the same question as its window's Delete. */
function trashButton(x, kind) {
  const chain = kind === 'chain';
  return h('button', {
    class: 'row-icon danger',
    type: 'button',
    disabled: !x.can_write,
    'aria-label': chain ? 'Delete chain' : 'Delete schedule',
    title: x.can_write ? `Delete this ${kind}` : 'You need write access',
    onclick: () => (chain ? deleteChain(x) : deleteSchedule(x)),
  }, icon('trash', 'glyph'));
}

/**
 * Ask in a dialog, with a button per answer; resolves to the key of the one picked, or null.
 * `buttons`: [{ key, label, cls }], the last one first in reading order of importance (it's on the right).
 */
function ask({ title, body, buttons, dismiss = 'Cancel' }) {
  return new Promise((resolve) => {
    let answer = null;
    const dialog = h(
      'dialog',
      { class: 'dialog ask' },
      h(
        'form',
        { method: 'dialog', onsubmit: (ev) => ev.preventDefault() },
        h('h2', {}, title),
        body,
        h(
          'div',
          { class: 'form-foot' },
          h('button', { class: 'btn ghost', type: 'button', onclick: () => dialog.close() }, dismiss),
          buttons.map((b) => h('button', { class: `btn ${b.cls || ''}`, type: 'button', onclick: () => ((answer = b.key), dialog.close()) }, b.label)),
        ),
      ),
    );
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(answer);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

/** Who's signed in: their GitHub profile, what Exectly keeps about them, and "Delete my data". */
async function accountDialog(user) {
  const answer = await ask({
    title: 'Your account',
    body: [
      h('p', { class: 'account-who' }, avatar(user.avatar_url), h('strong', {}, user.login), ' · ', h('a', { href: `https://github.com/${user.login}`, target: '_blank', rel: 'noopener' }, 'GitHub profile ↗')),
      h('p', { class: 'muted' }, 'Exectly keeps your GitHub login, name and avatar, and your sign-in while it lasts. ', h('a', { href: '/privacy' }, 'What Exectly keeps, and for how long'), '.'),
    ],
    buttons: [{ key: 'delete', label: 'Delete my data', cls: 'danger' }],
    dismiss: 'Close',
  });
  if (answer !== 'delete') return;
  const sure = await ask({
    title: 'Delete your data?',
    body: [
      h('p', {}, 'Exectly forgets you and signs you out everywhere, and takes back the access you gave it on GitHub.'),
      h('p', { class: 'muted' }, 'Schedules, chains and channels belong to their GitHub account, not to you, so they stay. To delete those, uninstall the App from the account: they go 30 days later.'),
    ],
    buttons: [{ key: 'delete', label: 'Delete my data', cls: 'danger' }],
  });
  if (sure !== 'delete') return;
  try {
    await api('/me', { method: 'DELETE' });
  } catch (e) {
    toast(e.message, 'bad');
    return;
  }
  forgetActions();
  rememberSignedIn(false);
  location.href = '/';
}

/** Delete a chain, after asking. Calls `gone` once it's deleted. */
async function deleteChain(a, gone = null) {
  const answer = await ask({
    title: 'Delete this chain?',
    body: [h('p', {}, h('strong', {}, a.name)), h('p', { class: 'muted' }, 'Its run history goes with it. The workflows it runs stay as they are.')],
    buttons: [{ key: 'delete', label: 'Delete', cls: 'danger' }],
  });
  if (answer !== 'delete') return;
  try {
    await api(`/chains/${a.id}`, { method: 'DELETE' });
    toast('Chain deleted');
    scheduleChanged();
    gone?.();
  } catch (e) {
    toast(e.message, 'bad');
  }
}

/**
 * Delete a schedule, after asking. With "Also move it back to GitHub's cron" on, its cron is first
 * committed into the workflow file, and the schedule is deleted once that's in. If the branch only
 * takes pull requests, one is opened and the schedule keeps running here until it's merged.
 * Calls `gone` once it's deleted.
 */
async function deleteSchedule(s, gone = null) {
  const repo = state.repos?.find((r) => r.id === s.repo_id);
  const file = (s.workflow_path || '').replace('.github/workflows/', '');
  const canMove = Boolean(repo?.can_write && s.workflow_path?.startsWith('.github/workflows/'));
  // What GitHub's cron can't do the way this schedule does: another branch, or inputs of its own.
  const lost = [
    repo && s.ref && s.ref !== repo.default_branch && `the ${s.ref} branch`,
    inputPairs(s).length > 0 && `its inputs (${inputPairs(s).join(', ')})`,
  ].filter(Boolean);
  const move = h('input', { type: 'checkbox' });
  const answer = await ask({
    title: 'Delete this schedule?',
    body: [
      h('p', {}, h('strong', {}, s.description), h('span', { class: 'muted' }, ` · ${s.workflow_name}`)),
      h('p', { class: 'muted' }, 'Its run history goes with it.'),
      canMove &&
        h(
          'div',
          { class: 'ask-alt' },
          h('label', { class: 'check' }, move, 'Also move it back to GitHub’s cron'),
          h('p', { class: 'muted small' }, 'Commits ', h('code', {}, toGithubCronText(s.cron)), s.timezone === 'UTC' ? '' : ` (${s.timezone})`, ' to ', h('code', {}, file), ' on ', h('code', {}, repo.default_branch), ', so GitHub runs it at those times, as late as GitHub’s cron runs.'),
          lost.length > 0 && h('p', { class: 'warn-text small' }, `GitHub’s cron runs it on ${repo.default_branch} with its default inputs, so ${listWords(lost)} won’t carry over.`),
        ),
    ],
    buttons: [{ key: 'delete', label: 'Delete', cls: 'danger' }],
  });
  if (answer !== 'delete') return;
  try {
    if (move.checked) {
      const edit = (body) => api(`/repos/${repo.id}/workflows/${s.workflow_id}/edit`, { method: 'POST', body: { change: 'add_schedule', cron: s.cron, timezone: s.timezone, ...body } });
      const preview = await edit({ preview: true });
      const r = await edit({ mode: 'commit', base_sha: preview.sha });
      refreshRepo(repo);
      if (r.mode === 'pr') {
        // Nothing runs it from GitHub until that's merged, so it stays here till then.
        toast(`${preview.branch} only takes pull requests, so one was opened. The schedule keeps running here: delete it once that’s merged.`);
        window.open(r.html_url, '_blank', 'noopener');
        return;
      }
    }
    await api(`/schedules/${s.id}`, { method: 'DELETE' });
    toast(move.checked ? 'Moved to GitHub’s cron' : 'Schedule deleted');
    scheduleChanged();
    gone?.();
  } catch (e) {
    toast(e.message, 'bad');
  }
}

/** A cron as GitHub's `schedule:` would read it (see toGithubCron on the server), for showing. */
function toGithubCronText(cron) {
  const macros = { '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *' };
  const src = cron.trim().replace(/\s+/g, ' ');
  const parts = (macros[src.toLowerCase()] ?? src).split(' ');
  if (parts.length !== 5) return src;
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  parts[3] = parts[3].replace(/[a-z]{3}/gi, (n) => String(months.indexOf(n.toLowerCase()) + 1));
  parts[4] = parts[4].replace(/[a-z]{3}/gi, (n) => String(days.indexOf(n.toLowerCase())));
  return parts.join(' ');
}

function gearLink(s) {
  return h('a', { class: 'row-icon', href: `#/s/${s.id}`, 'aria-label': 'Schedule settings', title: 'This schedule: settings, runs and delays' }, icon('gear', 'glyph'));
}

function workflowItem(repo, w, scheds, showRepo, runs = [], tagLink = null, chainList = []) {
  // Readable files in .github/workflows that this person can push to.
  const canEdit = repo.can_write && w.state === 'active' && w.path.startsWith('.github/workflows/') && w.events.length > 0;
  // Without workflow_dispatch, Run now and Schedule add it first (see withDispatch).
  const canRun = repo.can_write && w.state === 'active' && (w.dispatchable || canEdit);
  const ghCron = w.crons.length ? w.crons[0] : null;
  const file = w.path.replace('.github/workflows/', '');
  // What starts it, from Exectly: its schedules, then the chains it's the trigger of, each on a line of
  // its own below, even when it's the only one, with its switch, settings and delete in the row's last
  // three places (under schedule, chain it and run). A chain it's a later step of gets a note.
  const starts = [...new Set(chainList.filter((x) => x.i === 0).map((x) => x.a))];
  const stepOf = chainList.filter((x) => x.i > 0);
  const lines = scheds.length + starts.length > 0;
  // Its first schedule can move GitHub's cron over; later ones start from scratch.
  const move = ghCron && !scheds.length;
  const add =
    canRun &&
    h('a', {
      class: 'row-icon',
      'aria-label': move ? 'Move GitHub’s cron to Exectly' : scheds.length ? 'Add another schedule' : 'Schedule',
      href: newScheduleHref(repo, w, move ? ghCron : null),
      onclick: (ev) => {
        if (w.dispatchable) return;
        ev.preventDefault();
        withDispatch(repo, w, 'Schedule', () => (location.hash = newScheduleHref(repo, w, move ? ghCron : null)));
      },
      title: move ? `Move GitHub’s cron to Exectly: schedule it here, prefilled with ${ghCron.cron} (${ghCron.timezone})` : scheds.length ? 'Add another schedule for this workflow, say with other inputs' : 'Schedule it',
    }, icon(move ? 'move' : scheds.length ? 'schedule-add' : 'schedule', 'glyph'));
  const run = canRun && h('button', { class: 'row-icon', type: 'button', 'aria-label': 'Run now', title: 'Run now, on a branch you pick', onclick: () => withDispatch(repo, w, 'Run now', (wf) => openRunDialog(repo, wf)) }, icon('run', 'glyph'));
  // A chain needs only the trigger to finish, so any workflow can start one.
  const chainIt =
    repo.can_write &&
    w.state === 'active' &&
    h('a', {
      class: 'row-icon',
      href: `#/chain/new?repo=${repo.id}&workflow=${w.id}`,
      'aria-label': starts.length ? 'Add another chain' : 'Chain it',
      title: starts.length ? 'Another chain that starts when this workflow finishes' : 'Chain it: run other workflows when this one finishes',
    }, icon(starts.length ? 'chain-add' : 'chain', 'glyph'));
  const removeCron = canEdit && w.dispatchable && (() => openEditDialog(repo, w, 'remove_schedule'));
  const where = h(
    'span',
    { class: 'sub' },
    showRepo && [h('a', { class: 'repo-link', href: `https://github.com/${repo.full_name}/actions`, target: '_blank', rel: 'noopener' }, repo.full_name), ' · '],
    h('a', { class: 'repo-link', href: workflowsHref(repo, w), target: '_blank', rel: 'noopener', title: 'Open on GitHub' }, file),
  );
  return wfItem(
    { key: `w-${w.id}`, wf: w.id },
    [h('span', { class: 'name', title: w.name }, w.name), w.state !== 'active' && pill('muted', w.state.replace(/_/g, ' '))],
    itemButtons(null, null, add, chainIt, run),
    // With schedules, GitHub's cron warning goes on the first one's line. Without, GitHub's cron (or that
    // it can't be started from outside) stays here; the "—" for nothing only when nothing starts it.
    [
      where,
      !scheds.length && (w.crons.length || !starts.length || (!w.dispatchable && !canRun)) && scheduleCell(w, null, canRun, removeCron, tagLink),
      stepOf.length > 0 && chainNote(stepOf),
    ],
    [runDots(lastRuns(w, runs)), w.last_run && h('span', { class: 'sub' }, when(w.last_run.created_at), ` · ${eventLabel(w.last_run.event)}`)],
    lines &&
      h(
        'div',
        { class: 'sched-lines' },
        scheds.map((s, i) =>
          h('div', { class: 'sched-line' }, h('div', { class: 'wf-info' }, scheduleCell(i === 0 ? w : null, s, canRun, i === 0 && removeCron, tagLink)), itemButtons(null, null, enabledSwitch(s), gearLink(s), trashButton(s, 'schedule'))),
        ),
        starts.map((a) => h('div', { class: 'sched-line' }, h('div', { class: 'wf-info' }, chainCell(a)), itemButtons(null, null, enabledSwitch(a, `/chains/${a.id}`, 'chain'), chainGear(a), trashButton(a, 'chain')))),
      ),
  );
}

function scheduledItem(repo, s, why, showRepo, tagLink = null) {
  return wfItem(
    { key: `s-${s.id}`, wf: s.workflow_id },
    h('span', { class: 'name', title: s.workflow_name }, s.workflow_name),
    itemButtons(enabledSwitch(s), gearLink(s), null, null, null),
    [h('span', { class: 'sub' }, showRepo ? `${repo.full_name} · ${why}` : why), scheduleCell(null, s, false, null, tagLink)],
    runPill(s.last_run),
  );
}

/** A schedule changed (paused, saved, created, deleted): show it so everywhere. */
function scheduleChanged() {
  if (state.home && state.home.seq === renderSeq) state.home.reloadSchedules().catch(() => {});
  modalState?.refresh?.();
}

// ---------- modals ----------
// A schedule, or a new one, opens over the page; its address is in the hash,
// so links and Back open and close it. Closing it puts back the page's address.

let modalState = null; // { key, dialog, refresh }

function syncModal(modal) {
  if (modalState && modalState.key === modal?.key) return;
  if (modalState) {
    const { dialog } = modalState;
    modalState = null;
    dialog.close();
  }
  if (!modal) return;
  // The body takes the focus first, so no button starts out highlighted.
  const body = h('div', { class: 'modal-body', tabindex: '-1', autofocus: true }, h('div', { class: 'loading' }, 'Loading…'));
  const dialog = h('dialog', { class: 'dialog page-modal' });
  dialog.append(h('button', { class: 'btn icon-btn modal-close', type: 'button', 'aria-label': 'Close', title: 'Close', onclick: () => dialog.close() }, icon('close', 'glyph')), body);
  // A click on the backdrop (outside the body) closes it.
  dialog.addEventListener('click', (ev) => ev.target === dialog && dialog.close());
  const entry = { key: modal.key, dialog };
  modalState = entry;
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (modalState !== entry) return; // closed by a page change
    modalState = null;
    history.replaceState(null, '', state.homeHref || '#/');
  });
  document.body.append(dialog);
  dialog.showModal();
  modal.open(dialog).catch((e) => dialog.open && e.message !== 'Signed out' && body.replaceChildren(h('div', { class: 'banner bad' }, e.message)));
}

async function fillScheduleModal(dialog, id) {
  const body = dialog.querySelector('.modal-body');
  const [{ schedule: s, runs, github }] = await Promise.all([api(`/schedules/${id}`), loadRepos()]);
  if (!dialog.isConnected) return;
  if (modalState?.dialog === dialog) {
    modalState.refresh = async () => {
      const top = dialog.scrollTop;
      await fillScheduleModal(dialog, id);
      dialog.scrollTop = top;
    };
  }
  // The workflow is picked underneath, so its runs are there when this closes.
  if (state.home && state.home.seq === renderSeq) {
    if (state.home.sel.wf !== s.workflow_id) state.home.reveal(s);
  } else state.pendingReveal = s;
  body.replaceChildren(...scheduleView(s, runs, github, dialog).filter((x) => x != null && x !== false));
}

async function fillNewModal(dialog, params) {
  const body = dialog.querySelector('.modal-body');
  await loadRepos();
  if (!dialog.isConnected) return;
  // From a workflow's Schedule button: repo, workflow and maybe GitHub's cron are known.
  const prefill = {
    repoId: Number(params.get('repo')) || null,
    workflowId: Number(params.get('workflow')) || null,
    cron: params.get('cron'),
    timezone: params.get('tz'),
  };
  const repo = prefill.repoId ? state.repos.find((r) => r.id === prefill.repoId) : null;
  const account = repo ? accountOf(repo)?.login : params.get('account') || state.home?.sel.org;
  const fixed = Boolean(repo?.can_write && prefill.workflowId);
  const name = fixed ? state.home?.workflowName(prefill.workflowId) : null;
  body.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h('div', {}, fixed && h('div', { class: 'crumbs' }, repo.full_name), h('h1', {}, fixed ? `Schedule ${name || 'this workflow'}` : 'New schedule')),
    ),
    prefill.cron ? h('div', { class: 'banner info' }, 'Prefilled with the cron from this workflow’s ', h('code', {}, 'on: schedule'), ` (GitHub runs it in ${prefill.timezone || 'UTC'}).`) : '',
    h('div', { class: 'card' }, scheduleForm({ account, prefill, fixed, onCancel: () => dialog.close() })),
  );
}

// ---------- notifications ----------
// Slack and Google Chat channels, per account. Each schedule picks its own in
// its settings, and what it posts there.

const KINDS = { slack: 'Slack', gchat: 'Google Chat' };
const NOTIFY_EVENTS = [
  ['started', 'Started'],
  ['succeeded', 'Succeeded'],
  ['failed', 'Failed'],
];
const KIND_HELP = {
  slack: 'In Slack, add an incoming webhook to the channel (an app with Incoming Webhooks turned on) and paste its URL.',
  gchat: 'In Google Chat, open the space, then Apps & integrations → Webhooks → Add webhook, and paste its URL.',
};

function kindIcon(kind) {
  return h('span', { class: `dest-icon ${kind}`, title: KINDS[kind] }, icon(kind, 'glyph'));
}

async function loadDestinations() {
  const { destinations } = await api('/destinations');
  state.destinations = destinations;
  return destinations;
}

async function fillNotifyModal(dialog, params) {
  const body = dialog.querySelector('.modal-body');
  await Promise.all([loadRepos(), loadDestinations()]);
  if (!dialog.isConnected) return;
  const accounts = state.me.accounts;
  let account = accounts.find((a) => a.login === params.get('org')) || accounts[0];
  let editing = null; // a destination's id, or 'new'

  const draw = () => {
    const list = state.destinations.filter((d) => d.account_id === account.id);
    const canAdd = (state.repos || []).some((r) => r.account_id === account.id && r.can_write);
    if (editing === null && !list.length && canAdd) editing = 'new';
    const head = h(
      'div',
      { class: 'page-head notify-head' },
      h(
        'div',
        {},
        h('h1', {}, 'Notifications'),
        h('div', { class: 'muted' }, 'Slack and Google Chat channels for ', h('b', {}, account.login), '. Each schedule picks its channels, and what it posts there, in its settings.'),
      ),
      canAdd && editing !== 'new' && h('button', { class: 'btn', type: 'button', onclick: () => ((editing = 'new'), draw()) }, '+ Add'),
    );
    const switcher =
      accounts.length > 1 &&
      h(
        'div',
        { class: 'chips notify-orgs' },
        accounts.map((a) =>
          h('button', { type: 'button', class: `chip${a.id === account.id ? ' on' : ''}`, onclick: () => {
            account = a;
            editing = null;
            history.replaceState(null, '', `#/notify?org=${encodeURIComponent(a.login)}`);
            draw();
          } }, a.login),
        ),
      );
    const rows = list.map((d) => (editing === d.id ? destinationForm(d) : destinationRow(d)));
    if (editing === 'new') rows.push(destinationForm(null));
    if (!rows.length) rows.push(h('p', { class: 'muted dest-empty' }, canAdd ? '' : 'No channels here yet. Someone who can push to a repository of this account can add one.'));
    body.replaceChildren(...[head, switcher, h('div', { class: 'card dest-list' }, rows)].filter(Boolean));
  };

  const saved = async () => {
    editing = null;
    await loadDestinations();
    if (dialog.isConnected) draw();
  };

  const destinationRow = (d) => {
    const facts = [
      KINDS[d.kind],
      d.schedules === 1 ? '1 schedule' : `${d.schedules} schedules`,
      d.blocked ? `${d.blocked} in repositories you can’t push to` : null,
      d.url_hint,
    ].filter(Boolean);
    const lockWhy = d.can_use
      ? 'It posts for schedules in repositories you can’t push to, so you can’t change it. You can still use it, or add another.'
      : 'You need push access to a repository of this account to change its notifications.';
    return h(
      'div',
      { class: 'dest-row' },
      kindIcon(d.kind),
      h(
        'div',
        { class: 'dest-main' },
        h('div', { class: 'dest-name' }, d.name),
        h('div', { class: 'dest-sub' }, facts.join(' · ')),
        d.updated_by && h('div', { class: 'dest-sub' }, `Changed ${rel(d.updated_at)} by ${d.updated_by}`),
      ),
      d.can_use && h('button', { class: 'btn small', type: 'button', onclick: (ev) => sendTest(ev.currentTarget, { id: d.id }) }, 'Send test'),
      d.can_change
        ? h('button', { class: 'btn icon-btn', type: 'button', 'aria-label': `Edit ${d.name}`, title: 'Edit', onclick: () => ((editing = d.id), draw()) }, icon('edit', 'glyph'))
        : h('span', { class: 'dest-lock', title: lockWhy, 'aria-label': lockWhy, role: 'img' }, icon('lock', 'glyph')),
    );
  };

  const destinationForm = (d) => {
    let kind = d?.kind || 'slack';
    const error = h('span', { class: 'form-error', role: 'alert' });
    const help = h('small', {}, KIND_HELP[kind]);
    const name = h('input', { type: 'text', value: d?.name || '', placeholder: kind === 'slack' ? '#deploys' : 'Releases space', maxlength: 80, required: true, autocomplete: 'off' });
    const url = h('input', {
      type: 'url',
      class: 'mono',
      placeholder: d ? 'Paste a new URL to replace it' : kind === 'slack' ? 'https://hooks.slack.com/services/…' : 'https://chat.googleapis.com/v1/spaces/…',
      required: !d,
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const kindChips = h(
      'div',
      { class: 'chips' },
      Object.entries(KINDS).map(([k, label]) =>
        h('button', { type: 'button', class: `chip${k === kind ? ' on' : ''}`, 'data-kind': k, onclick: () => {
          kind = k;
          kindChips.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c.dataset.kind === k));
          help.textContent = KIND_HELP[k];
          if (!d) url.placeholder = k === 'slack' ? 'https://hooks.slack.com/services/…' : 'https://chat.googleapis.com/v1/spaces/…';
          if (!d) name.placeholder = k === 'slack' ? '#deploys' : 'Releases space';
          // Another service needs its own URL.
          url.required = !d || k !== d.kind;
        } }, label),
      ),
    );
    const busy = async (btn, fn) => {
      error.textContent = '';
      btn.disabled = true;
      try {
        await fn();
      } catch (e) {
        error.textContent = e.message;
      } finally {
        btn.disabled = false;
      }
    };
    const test = h('button', { class: 'btn', type: 'button', onclick: (ev) => {
      if (!url.value && d) return sendTest(ev.currentTarget, { id: d.id });
      if (!url.reportValidity()) return;
      sendTest(ev.currentTarget, { kind, url: url.value, name: name.value }, error);
    } }, 'Send test');
    const form = h(
      'form',
      {
        class: 'dest-form',
        onsubmit: (ev) => {
          ev.preventDefault();
          busy(form.querySelector('button[type=submit]'), async () => {
            if (d) await api(`/destinations/${d.id}`, { method: 'PATCH', body: { name: name.value, kind, url: url.value } });
            else await api('/destinations', { method: 'POST', body: { account_id: account.id, kind, name: name.value, url: url.value } });
            toast(d ? 'Saved' : 'Destination added');
            await saved();
          });
        },
      },
      h('div', { class: 'dest-form-head' }, h('b', {}, d ? `Edit ${d.name}` : 'New destination'), kindChips),
      h('div', { class: 'row' }, h('label', { class: 'field' }, h('span', {}, 'Name'), name), h('label', { class: 'field' }, h('span', {}, 'Webhook URL'), url, help)),
      h(
        'div',
        { class: 'form-foot' },
        error,
        d &&
          h('button', { class: 'btn danger', type: 'button', onclick: (ev) => {
            const users = d.schedules ? ` ${d.schedules === 1 ? 'One schedule posts' : `${d.schedules} schedules post`} to it and will stop.` : '';
            if (!confirm(`Delete “${d.name}”?${users}`)) return;
            busy(ev.currentTarget, async () => {
              await api(`/destinations/${d.id}`, { method: 'DELETE' });
              toast('Deleted');
              await saved();
            });
          } }, 'Delete'),
        (d || state.destinations.some((x) => x.account_id === account.id)) && h('button', { class: 'btn ghost', type: 'button', onclick: () => ((editing = null), draw()) }, 'Cancel'),
        test,
        h('button', { class: 'btn primary', type: 'submit' }, d ? 'Save' : 'Add'),
      ),
    );
    return form;
  };

  draw();
}

async function sendTest(btn, body, errorBox) {
  btn.disabled = true;
  try {
    await api('/destinations/test', { method: 'POST', body });
    toast('Test message sent');
  } catch (e) {
    if (errorBox) errorBox.textContent = e.message;
    else toast(e.message, 'bad');
  } finally {
    btn.disabled = false;
  }
}

/**
 * A schedule's channels in its form: one row per channel it posts to, with what
 * it posts, and a picker for the account's others. `accountId()` says whose.
 */
function notifyPicker(accountId, initial = []) {
  const picks = new Map(initial.map((c) => [c.destination_id, new Set(c.events)]));
  let shownFor = accountId();
  const box = h('fieldset', { class: 'notify' });
  const draw = () => {
    const id = accountId();
    if (id !== shownFor) {
      picks.clear(); // another account: its own channels
      shownFor = id;
    }
    const all = state.destinations ? state.destinations.filter((d) => d.account_id === id) : null;
    const org = state.me.accounts.find((a) => a.id === id)?.login;
    const setUp = h('a', { href: org ? `#/notify?org=${encodeURIComponent(org)}` : '#/notify' }, 'Notifications');
    const rows = [...picks].map(([destId, events]) => {
      const d = all?.find((x) => x.id === destId);
      if (!d) return null;
      return h(
        'div',
        { class: 'notify-row' },
        h('span', { class: 'notify-name' }, kindIcon(d.kind), h('span', { class: 'label', title: d.name }, d.name)),
        h(
          'span',
          { class: 'notify-events' },
          NOTIFY_EVENTS.map(([ev, label]) =>
            h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: events.has(ev), onchange: (e) => (e.target.checked ? events.add(ev) : events.delete(ev)) }), label),
          ),
        ),
        h('button', { class: 'btn icon-btn', type: 'button', 'aria-label': `Stop posting to ${d.name}`, title: 'Remove', onclick: () => (picks.delete(destId), draw()) }, icon('close', 'glyph')),
      );
    });
    const rest = (all || []).filter((d) => !picks.has(d.id));
    const adder =
      rest.length &&
      h(
        'select',
        { 'data-placeholder': '+ Add a destination', onchange: (e) => {
          const v = Number(e.target.value);
          if (v) picks.set(v, new Set());
          draw();
        } },
        h('option', { value: '' }, '+ Add a destination'),
        rest.map((d) => h('option', { value: d.id }, `${d.name} (${KINDS[d.kind]})`)),
      );
    const hint = !all
      ? h('p', { class: 'hint' }, 'Loading channels…')
      : !all.length
        ? h('p', { class: 'hint' }, 'No Slack or Google Chat channels for this account yet. Add them in ', setUp, '.')
        : h('p', { class: 'hint' }, 'Tick what each channel gets. Channels are set up in ', setUp, '.');
    box.replaceChildren(h('legend', {}, 'Notify'), ...rows.filter(Boolean), adder ? h('div', { class: 'notify-add' }, adder) : '', hint);
  };
  draw();
  loadDestinations().then(draw, () => {}); // fresh each time: someone may have changed them
  return {
    box,
    redraw: draw,
    value: () => [...picks].filter(([, ev]) => ev.size).map(([destination_id, ev]) => ({ destination_id, events: [...ev] })),
  };
}

/**
 * Puts these rows (each with a data-key) in the table body. Animated, rows that
 * go fade out, the ones that stay slide to where they now are, and new ones
 * fade in; without animation they're just swapped.
 */
async function syncRows(tbody, rows, animate) {
  const gen = (tbody._gen = (tbody._gen || 0) + 1);
  const motion = animate && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const old = new Map([...tbody.children].map((tr) => [tr.dataset.key, tr]));
  const keys = new Set(rows.map((tr) => tr.dataset.key));
  // A fade-out left over from an update this one replaced: undo it, so no row stays invisible.
  for (const tr of old.values()) if (tr._fade) (tr._fade.cancel(), (tr._fade = null));
  const leaving = [...old].filter(([k]) => !keys.has(k)).map(([, tr]) => tr);
  if (motion && leaving.length) {
    for (const tr of leaving) tr._fade = tr.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: 'ease-in', fill: 'forwards' });
    await Promise.all(leaving.map((tr) => tr._fade.finished.catch(() => {})));
    if (gen !== tbody._gen) return; // a newer update took over
  }
  const before = new Map();
  if (motion) for (const [k, tr] of old) if (keys.has(k)) before.set(k, tr.getBoundingClientRect().top);
  // Only what's out of place moves: a row taken out and put back loses the pointer's hover, so the rest stay put.
  const next = new Set(rows);
  for (const tr of [...tbody.children]) if (!next.has(tr)) tr.remove();
  rows.forEach((tr, i) => tbody.children[i] !== tr && tbody.insertBefore(tr, tbody.children[i] || null));
  // Rows that faded out may be shown again later (they're kept per repo): make them visible again.
  for (const tr of leaving) if (tr._fade) (tr._fade.cancel(), (tr._fade = null));
  if (!motion) return;
  let entering = 0;
  for (const tr of rows) {
    const top = before.get(tr.dataset.key);
    if (top == null) {
      tr.animate([{ opacity: 0, transform: 'translateY(-6px)' }, { opacity: 1, transform: 'none' }], { duration: 220, delay: Math.min(entering++, 15) * 14, easing: 'ease-out', fill: 'backwards' });
      continue;
    }
    const dy = top - tr.getBoundingClientRect().top;
    if (Math.abs(dy) > 0.5) tr.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 280, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)' });
  }
}

/** Two lines: what started a run, then who (or, for scheduled runs, how late). */
function trigger(what, detail) {
  return h('div', { class: 'trigger' }, what, detail ? h('span', { class: 'sub' }, detail) : null);
}

/** How late a scheduled run started; under a minute counts as on time. */
function lateness(ms, exact) {
  if (ms == null) return null;
  if (ms < 60_000) return h('span', { class: 'good-text' }, exact ? `on time · ${delay(ms)}` : 'on time');
  return h('span', { class: 'warn-text' }, `${lateBy(ms)} late`);
}

/** What started a run, as a small tag. Only Exectly's schedules are coloured. */
function tag(name, kind) {
  return h('span', { class: `tag${kind ? ' ' + kind : ''}` }, name);
}

function triggerCell(r, ours, step = null) {
  // A step of a chain: which one, and which step.
  if (step) return trigger(tag('Chain', 'chain'), h('a', { href: `#/chain/${step.chain_id}`, title: 'Open the chain' }, `${step.chain_name} · ${step.step === 0 ? 'trigger' : `step ${step.step + 1}`}`));
  if (ours?.kind === 'schedule') return trigger(tag('Exectly', 'exectly'), lateness(ours.dispatched_at - ours.scheduled_for, true));
  if (ours) return trigger(tag('Run now'), actorLabel(r.actor));
  // Schedules dispatch as the App's bot (Run now uses the person's own login), so a
  // dispatch by the bot is a schedule even where Exectly has no record of it.
  if (r.event === 'workflow_dispatch' && r.actor === state.me.bot_login) return trigger(tag('Exectly', 'exectly'), null);
  // GitHub credits its own cron runs to whoever last edited the cron, so the lateness says more.
  if (r.event === 'schedule') return trigger(tag('GitHub', 'github'), lateness(r.late_ms, false));
  return trigger(tag(eventLabel(r.event)), actorLabel(r.actor));
}

/** Recent runs across repos, in this table body (see activityRow). */
function activityTable(tbody) {
  return h(
    'div',
    { class: 'table-wrap' },
    h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Run'), h('th', {}, 'Trigger'), h('th', {}, 'Started'))), tbody),
  );
}

/** One row: { repo, run, ours } from GitHub, or { repo, refused } for a dispatch GitHub refused. */
// ---------- the run flow ----------

/** "ok", "bad", "run", "wait" or "skip": a job's or step's state, from GitHub's status and conclusion. */
function flowState({ status, conclusion }) {
  if (status === 'in_progress') return 'run';
  if (status !== 'completed') return 'wait';
  if (conclusion === 'success') return 'ok';
  if (['skipped', 'neutral', 'cancelled', 'stale'].includes(conclusion)) return 'skip';
  return 'bad';
}

/** "12s", "3m 4s", "1h 2m": how long it took, or has taken so far. */
function spanOf(start, end, status) {
  if (!start) return '';
  const s = Math.max(0, Math.round(((end || (status === 'completed' ? start : Date.now())) - start) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function runTime(r) {
  if (r.status === 'completed') return duration(r);
  if (r.status === 'in_progress') return `running for ${spanOf(r.started_at || r.created_at, null, r.status)}`;
  return r.status || '';
}

const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The file's job a run's job came from. GitHub names a run's jobs by their
 * name with expressions filled in, a matrix copy with its values in brackets
 * ("build (ubuntu, 20)"), and a reusable workflow's jobs as "caller / job".
 */
function matchJob(jobs, name) {
  let best = null;
  let bestLen = -1;
  for (const j of jobs) {
    for (const label of new Set([j.name, j.id])) {
      const pat = label.split(/\$\{\{[\s\S]*?\}\}/).map(escapeRe).join('.+?');
      if (label.length > bestLen && new RegExp(`^${pat}(?: \\(.*\\)| / .*)?$`).test(name)) {
        best = j;
        bestLen = label.length;
      }
    }
  }
  return best;
}

/**
 * The boxes of the flow. Each job of the file is a box, in the column of its
 * longest `needs:` chain; with a run, each of its jobs is a box in its file
 * job's place (matrix copies one under another), and a job the run hasn't
 * reached shows as waiting (or skipped, once the run is over).
 */
function flowNodes(jobs, runJobs, run) {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const depth = new Map();
  const depthOf = (id, trail = new Set()) => {
    if (depth.has(id)) return depth.get(id);
    if (trail.has(id)) return 0; // a loop GitHub would refuse: don't hang on it
    trail.add(id);
    const d = Math.max(-1, ...byId.get(id).needs.filter((n) => byId.has(n)).map((n) => depthOf(n, trail))) + 1;
    depth.set(id, d);
    return d;
  };
  const copies = new Map(jobs.map((j) => [j.id, []]));
  const loose = [];
  for (const rj of runJobs || []) {
    const j = matchJob(jobs, rj.name);
    (j ? copies.get(j.id) : loose).push(rj);
  }
  const nodes = [];
  for (const j of jobs) {
    const col = depthOf(j.id);
    const mine = copies.get(j.id);
    if (mine.length) for (const rj of mine) nodes.push({ key: `r${rj.id}`, job: j, rj, col, label: rj.name, state: flowState(rj) });
    else nodes.push({ key: `j${j.id}`, job: j, rj: null, col, label: j.name, state: runJobs ? (run?.status === 'completed' ? 'skip' : 'wait') : 'idle' });
  }
  // Jobs the file doesn't explain (a dynamic workflow, a file that changed): in the first column.
  for (const rj of loose) nodes.push({ key: `r${rj.id}`, job: null, rj, col: 0, label: rj.name, state: flowState(rj) });
  return nodes;
}

/** Box size and spacing of the flow, in px. */
const FLOW = { w: 156, h: 38, gx: 34, gy: 10, pad: 14 };

/** The jobs laid out in columns, joined by curves from each job to the ones that need it. */
function flowGraph(nodes, onOpen) {
  const cols = new Map();
  for (const n of nodes) {
    if (!cols.has(n.col)) cols.set(n.col, []);
    cols.get(n.col).push(n);
  }
  const pos = new Map();
  let width = 0;
  let height = 0;
  [...cols.keys()]
    .sort((a, b) => a - b)
    .forEach((c, ci) =>
      cols.get(c).forEach((n, ri) => {
        const x = FLOW.pad + ci * (FLOW.w + FLOW.gx);
        const y = FLOW.pad + ri * (FLOW.h + FLOW.gy);
        pos.set(n, { x, y });
        width = Math.max(width, x + FLOW.w + FLOW.pad);
        height = Math.max(height, y + FLOW.h + FLOW.pad);
      }),
    );
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'flow-lines');
  svg.setAttribute('width', width);
  svg.setAttribute('height', height);
  for (const b of nodes) {
    for (const need of b.job?.needs || []) {
      for (const a of nodes.filter((x) => x.job?.id === need)) {
        const p = pos.get(a);
        const q = pos.get(b);
        const [x1, y1, x2, y2] = [p.x + FLOW.w, p.y + FLOW.h / 2, q.x, q.y + FLOW.h / 2];
        const mx = (x1 + x2) / 2;
        const line = document.createElementNS(NS, 'path');
        line.setAttribute('d', `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`);
        if (b.state === 'wait') line.setAttribute('class', 'waiting');
        svg.append(line);
      }
    }
  }
  const boxes = nodes.map((n) => {
    const { x, y } = pos.get(n);
    const sub = n.rj ? spanOf(n.rj.started_at, n.rj.completed_at, n.rj.status) : n.state === 'idle' ? (n.job.uses ? 'reusable' : `${n.job.steps.length} ${n.job.steps.length === 1 ? 'step' : 'steps'}`) : '';
    return h(
      'button',
      { class: `flow-job ${n.state}`, type: 'button', style: `left:${x}px;top:${y}px;width:${FLOW.w}px;height:${FLOW.h}px`, title: `${n.label}: show its steps`, onclick: () => onOpen(n) },
      icon(n.state === 'idle' ? 'st-job' : `st-${n.state}`, 'st'),
      h('span', { class: 'name' }, n.label),
      sub && h('span', { class: 'sub' }, sub),
    );
  });
  return h('div', { class: 'flow-graph', style: `width:${width}px;height:${height}px` }, svg, boxes);
}

function activityRow({ repo, run: r, ours, refused, step }) {
  return refused
    ? h(
        'tr',
        { 'data-key': `refused-${refused.id}` },
        h('td', {}, h('div', { class: 'name-line' }, h('a', { class: 'name', href: `#/s/${refused.schedule_id}` }, refused.workflow_name), pill('bad', 'dispatch failed', refused.error)), h('span', { class: 'sub' }, `${repo.full_name} · ${refused.error}`)),
        h('td', {}, trigger(refused.kind === 'manual' ? tag('Run now') : tag('Exectly', 'exectly'), h('span', { class: 'bad-text' }, 'not started'))),
        h('td', { class: 'num' }, when(refused.dispatched_at)),
      )
    : h(
        'tr',
        { 'data-key': `run-${r.id}` },
        // The workflow's name with the result on its right.
        h('td', {}, h('div', { class: 'name-line' }, h('a', { class: 'name', href: r.html_url, target: '_blank', rel: 'noopener' }, r.name || r.title), ghRunPill(r, step?.chain_id)), h('span', { class: 'sub' }, `${repo.full_name} · #${r.number}` + (r.branch ? ` · ${r.branch}` : ''))),
        h('td', {}, triggerCell(r, ours, step)),
        // When it started, and how long it took once it's done.
        h('td', { class: 'num' }, when(r.started_at || r.created_at), r.status === 'completed' && r.started_at ? h('span', { class: 'sub' }, duration(r)) : null),
      );
}

function onboarding() {
  return h(
    'div',
    { class: 'card empty' },
    h('h1', {}, 'Install Exectly.at on GitHub'),
    h('p', { class: 'muted' }, 'Pick your account or an organization, and the repositories whose workflows you want to schedule.'),
    h('a', { class: 'btn primary', href: state.me.install_url, target: '_blank', rel: 'noopener' }, 'Install the App'),
    h('p', { class: 'hint' }, 'Back here afterwards? ', h('a', { href: '#/', onclick: refreshAccess }, 'Reload your accounts'), '.'),
  );
}

async function refreshAccess(ev) {
  ev?.preventDefault();
  state.me = await api('/me?refresh=1');
  state.repos = null;
  route({ quiet: true });
  reconnectLive();
}

function tile(k, v, s, tagEl) {
  // A tagged card says whose figures these are (Exectly's or GitHub's) on the right of its title.
  const title = tagEl ? h('div', { class: 'k tagged' }, h('span', { class: 'win fits' }, h('span', { class: 'ttl' }, k)), tagEl) : h('div', { class: 'k' }, k);
  return h('div', { class: 'tile' }, title, h('div', { class: 'v' }, v), h('div', { class: 's' }, s));
}

/**
 * The figures for what's selected: runs and how many succeeded, what's up next
 * (the home's own card), Exectly.at's delay and dispatch failures taking turns,
 * and GitHub cron's delay and missed runs taking turns with them (githubTurns
 * fills them in once GitHub has answered).
 */
function statTiles(s, upNext) {
  const finished = (s.succeeded || 0) + (s.failed || 0);
  const ours = tile('Avg. delay', '', '', tag('Exectly', 'exectly'));
  const theirs = tile('Avg. delay', '', '', tag('GitHub', 'github'));
  const tiles = h(
    'div',
    { class: 'tiles' },
    tile('Runs', s.runs || 0, finished ? `${Math.round((100 * s.succeeded) / finished)}% succeeded · last ${s.days} days` : `last ${s.days} days`),
    upNext,
    ours,
    theirs,
  );
  takeTurns(ours, [
    ['Avg. delay', delay(s.avg_delay_ms), s.max_delay_ms == null ? 'due → dispatched' : `worst ${delay(s.max_delay_ms)}`],
    ['Dispatch failures', String(s.dispatch_failed || 0), 'refused by GitHub'],
  ]);
  takeTurns(theirs, [
    ['Avg. delay', '…', 'asking GitHub'],
    ['Missed runs', '…', 'asking GitHub'],
  ]);
  cardLoop(tiles);
  return tiles;
}

/** How long each face of a card that takes turns stays up, and its fade (see .turns in style.css). */
const TURN_MS = 7000;
const TURN_FADE_MS = 350;
/** A title too long for its card waits this long, slides to its end, and is back by TITLE_BACK_MS. */
const TITLE_WAIT_MS = 1200;
const TITLE_BACK_MS = 4200;

/**
 * Every TURN_MS: cards given faces (takeTurns) show their next one, together,
 * and any tagged title too long for its card slides across to show its end
 * and back. Stops once the cards leave the page.
 */
function cardLoop(tiles) {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let seen = false;
  const scrollTitles = () => {
    for (const win of tiles.querySelectorAll('.win')) {
      const ttl = win.firstElementChild;
      ttl.style.transition = 'none';
      ttl.style.transform = 'none';
      void ttl.offsetWidth;
      ttl.style.transition = '';
      const over = ttl.scrollWidth - win.clientWidth;
      win.classList.toggle('fits', over <= 0);
      if (over <= 0 || still) continue;
      setTimeout(() => (ttl.style.transform = `translateX(${-over}px)`), TITLE_WAIT_MS);
      setTimeout(() => (ttl.style.transform = 'none'), TITLE_BACK_MS);
    }
  };
  requestAnimationFrame(function first() {
    if (!tiles.isConnected) return void requestAnimationFrame(first);
    seen = true;
    scrollTitles();
  });
  const timer = setInterval(() => {
    if (!tiles.isConnected) return seen && clearInterval(timer);
    const turning = [...tiles.children].filter((c) => c._faces);
    if (!turning.length) return scrollTitles();
    for (const c of turning) c.classList.add('fading');
    setTimeout(() => {
      for (const c of turning) showFace(c, (c._face + 1) % c._faces.length);
      scrollTitles();
    }, still ? 0 : TURN_FADE_MS);
  }, TURN_MS);
}

/** Gives a stat card faces ([title, value, caption]) to take turns with; the first shows now. */
function takeTurns(card, faces) {
  const sub = card.querySelector('.s');
  const dots = faces.map(() => h('i', {}));
  sub.replaceChildren(h('span', { class: 'turn-text' }), h('span', { class: 'turn-dots', 'aria-hidden': 'true' }, dots));
  card._faces = faces;
  card._dots = dots;
  card.classList.add('turns');
  showFace(card, 0);
}

function showFace(card, i) {
  const [title, value, caption] = card._faces[i];
  card._face = i;
  card.querySelector('.ttl').replaceChildren(title);
  card.querySelector('.v').replaceChildren(value);
  card.querySelector('.turn-text').replaceChildren(caption);
  card._dots.forEach((d, j) => d.classList.toggle('on', j === i));
  card.classList.remove('fading');
}

/** "+1h 4m" */
function lateShort(ms) {
  const m = Math.round(ms / 60_000);
  return m < 60 ? `+${m}m` : `+${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
}

/**
 * GitHub cron's card, once GitHub has answered (`g`, see cronSummary): how late
 * its own cron started the selection's workflows over the last `days`, and the
 * runs it skipped. It keeps in step with Exectly.at's card next to it.
 */
function githubTurns(tiles, g, days) {
  const theirs = tiles.children[3];
  const none = `no GitHub cron runs in ${days} days`;
  theirs._faces = g
    ? [
        ['Avg. delay', h('span', { class: 'warn-text' }, lateShort(g.avg_late_ms)), `over ${g.runs} runs · last ${days} days`],
        ['Missed runs', h('span', { class: 'warn-text' }, g.due ? `${Math.round((100 * g.skipped) / g.due)}%` : '—'), `${g.skipped} of ${g.due} skipped`],
      ]
    : [
        ['Avg. delay', '—', none],
        ['Missed runs', '—', none],
      ];
  showFace(theirs, tiles.children[2]._face);
}

/** How long an icon button's symbol glows after a click (see .glow in style.css). */
const GLOW_MS = 450;

// Icon buttons' symbols glow and fade when clicked.
document.addEventListener('click', (e) => {
  const b = e.target.closest?.('.btn.icon-btn, .inline-icon, .row-icon');
  if (!b || b.disabled) return;
  b.classList.remove('glow');
  void b.offsetWidth; // restart the animation on a quick second click
  b.classList.add('glow');
  setTimeout(() => b.classList.remove('glow'), GLOW_MS);
});

/** An (i) that shows its text when hovered, and to screen readers. Inside a label, clicking it toggles nothing. */
function infoTip(text) {
  return h('span', { class: 'info-tip', title: text, role: 'img', 'aria-label': text, onclick: (e) => e.preventDefault() }, 'i');
}

/**
 * Exectly's schedule on or off: a switch, green when on. Off is grey when someone paused it, red when
 * Exectly did because it kept failing or can't run, and yellow while GitHub has the App uninstalled
 * or suspended (it resumes by itself when that ends).
 */
const PAUSED_BY = { failures: 'bad', invalid: 'bad', uninstalled: 'warn', suspended: 'warn' };
function enabledSwitch(s, path = `/schedules/${s.id}`, noun = 'schedule') {
  const by = !s.enabled && PAUSED_BY[s.pause_kind];
  const Noun = noun[0].toUpperCase() + noun.slice(1);
  const box = h('input', {
    type: 'checkbox',
    role: 'switch',
    class: `row-switch${by ? ` paused-${by}` : ''}`,
    checked: s.enabled,
    disabled: !s.can_write,
    'aria-label': s.enabled ? `${Noun} on: pause it` : by ? `${s.paused_reason || `${Noun} paused by Exectly`}. Resume it` : `${Noun} off: resume it`,
    title: !s.can_write
      ? 'You need write access'
      : s.enabled
        ? `On: click to pause this ${noun}`
        : by
          ? `${s.paused_reason || 'Paused by Exectly'}. Click to resume it`
          : `Off: click to resume this ${noun}`,
  });
  box.addEventListener('change', async () => {
    const enabled = box.checked; // the knob answers right away
    box.disabled = true;
    try {
      // The page redraws after, so it waits for the knob to finish sliding.
      await Promise.all([api(path, { method: 'PATCH', body: { enabled } }), new Promise((r) => setTimeout(r, 200))]);
      toast(enabled ? 'Resumed' : 'Paused');
      scheduleChanged();
    } catch (e) {
      box.checked = s.enabled;
      box.disabled = false;
      toast(e.message, 'bad');
    }
  });
  return box;
}

/** A delay, in the warning colour once it's a minute or more. */
function delayText(ms) {
  if (ms == null) return '—';
  return h('span', { class: ms >= 60_000 ? 'warn-text' : '' }, delay(ms));
}

/**
 * A schedule's runs: Exectly's, and the ones GitHub started from the
 * workflow's own cron (`ghRuns`, before it was moved here), newest first.
 * Where GitHub's runs end and Exectly's begin, a line marks the move.
 */
function runsTable(runs, withWorkflow, ghRuns = []) {
  const items = [
    ...runs.map((r) => ({ t: r.scheduled_for, r })),
    ...ghRuns.map((g) => ({ t: g.due_at ?? g.created_at, g })),
  ].sort((a, b) => b.t - a.t);
  const cols = withWorkflow ? 5 : 4;
  const rows = [];
  let seenGh = false;
  for (const [i, it] of items.entries()) {
    if (it.g && !seenGh && i > 0 && items[i - 1].r) {
      rows.push(h('tr', { class: 'moved' }, h('td', { colspan: cols }, h('span', {}, 'Moved to Exectly.at'))));
    }
    seenGh ||= !!it.g;
    if (it.g) {
      const g = it.g;
      rows.push(
        h(
          'tr',
          {},
          h('td', {}, runPill(g)),
          withWorkflow && h('td', {}),
          h('td', { class: 'num' }, when(g.due_at ?? g.created_at)),
          h('td', { class: 'num' }, delayText(g.late_ms)),
          h('td', {}, tag('GitHub', 'github')),
        ),
      );
      continue;
    }
    const r = it.r;
    rows.push(
      h(
        'tr',
        {},
        h('td', {}, runPill(r), r.error && h('span', { class: 'sub' }, r.error)),
        withWorkflow &&
          h('td', {}, h('a', { class: 'name', href: `#/s/${r.schedule_id}` }, r.workflow_name), h('span', { class: 'sub' }, `${r.owner}/${r.repo}`)),
        h('td', { class: 'num' }, when(r.scheduled_for)),
        h('td', { class: 'num' }, r.kind === 'schedule' ? delayText(r.dispatched_at - r.scheduled_for) : '—'),
        h('td', {}, r.kind === 'manual' ? tag('Run now') : tag('Exectly', 'exectly')),
      ),
    );
  }
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      {},
      h(
        'thead',
        {},
        h('tr', {}, h('th', {}, 'Result'), withWorkflow && h('th', {}, 'Workflow'), h('th', {}, 'Due'), h('th', {}, 'Delay'), h('th', {}, 'Trigger')),
      ),
      h('tbody', {}, rows),
    ),
  );
}

/** "12 Nov" */
function shortDate(t) {
  return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function median(xs) {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/**
 * Side by side: how GitHub's own cron ran this workflow, and how Exectly has.
 * Shown once GitHub has run it from its cron at least once.
 */
function beforeAfter(gh, runs) {
  if (!gh?.runs?.length) return null;
  const ours = runs.filter((r) => r.kind === 'schedule');
  const sent = ours.filter((r) => !r.error);
  const ourDelay = median(sent.map((r) => r.dispatched_at - r.scheduled_for));
  const ghLate = gh.median_late_ms;
  const ghTile = tile(
    "GitHub's cron",
    ghLate == null ? '—' : h('span', { class: ghLate >= 60_000 ? 'warn-text' : 'good-text' }, ghLate >= 60_000 ? `${lateBy(ghLate)} late` : delay(ghLate)),
    [
      `median of ${gh.runs.length} runs`,
      gh.from && gh.to ? `, ${shortDate(gh.from)} – ${shortDate(gh.to)}` : '',
      gh.due ? ` · ${gh.skipped} of ${gh.due} due times skipped` : '',
    ].join(''),
  );
  const ourTile = tile(
    'Exectly.at',
    ourDelay == null ? '—' : h('span', { class: ourDelay >= 60_000 ? 'warn-text' : 'good-text' }, delay(ourDelay)),
    ours.length
      ? `median of ${ours.length} runs since ${shortDate(ours[ours.length - 1].scheduled_for)}${
          ours.length > sent.length ? ` · ${ours.length - sent.length} refused by GitHub` : ''
        }`
      : 'no scheduled runs yet',
  );
  return h('div', { class: 'compare' }, ghTile, ourTile);
}

// ---------- workflows & runs overview (live from GitHub) ----------

// Each repo's workflows and recent runs are kept in memory and in this
// browser's localStorage (per user, cleared on sign-out). Pages draw at once
// from what was seen last, then refresh repos older than half a minute.
const ACTIONS_STORE_MAX_AGE_MS = 7 * 86_400_000;
const LOAD_CONCURRENCY = 8;

function actionsStoreKey() {
  return `exectly.actions.${state.me.user.id}`;
}

function cachedActions(repo) {
  if (!state.actionsRestored) {
    state.actionsRestored = true;
    try {
      const saved = JSON.parse(localStorage.getItem(actionsStoreKey()) || '{}');
      for (const [id, v] of Object.entries(saved)) if (!state.actions.has(Number(id))) state.actions.set(Number(id), v);
    } catch {
      // a broken entry just means a cold load
    }
  }
  return state.actions.get(repo.id) || null;
}

let storeTimer = null;
function saveActionsSoon() {
  clearTimeout(storeTimer);
  storeTimer = setTimeout(() => {
    const cutoff = Date.now() - ACTIONS_STORE_MAX_AGE_MS;
    const out = {};
    for (const [id, v] of state.actions) if (v.at > cutoff) out[id] = v;
    try {
      localStorage.setItem(actionsStoreKey(), JSON.stringify(out));
    } catch {
      try {
        localStorage.removeItem(actionsStoreKey());
      } catch {
        // storage unavailable: memory only
      }
    }
  }, 500);
}

function forgetActions() {
  state.actions.clear();
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith('exectly.actions.')) localStorage.removeItem(k);
  } catch {
    // nothing stored
  }
}

async function fetchActions(repo, refresh) {
  const fresh = await api(`/repos/${repo.id}/actions` + (refresh ? '?refresh=1' : ''));
  const data = reconcile(state.actions.get(repo.id)?.data, fresh);
  state.actions.set(repo.id, { data, at: Date.now() });
  saveActionsSoon();
  return data;
}

/**
 * Calls onData(repo, data, err) right away for every repo with saved data,
 * then again as stale (or, with force, all) repos come back from the server.
 */
/** "3/12 repos" with a thin bar that fills as they load; it fades away when they're all in. */
function progressMeter() {
  const count = h('span', { class: 'count' });
  const fill = h('i');
  // The bar, then the count on its right.
  const el = h('span', { class: 'progress', 'aria-live': 'polite' }, h('span', { class: 'bar', 'aria-hidden': 'true' }, fill), count);
  let hide;
  el.set = (done, total) => {
    clearTimeout(hide);
    el.busy = done < total;
    if (!total) return el.classList.remove('on');
    count.textContent = `${done}/${total} repos`;
    el.title = `Updating ${done} of ${total} repositories`;
    fill.style.width = `${Math.round((done / total) * 100)}%`;
    el.classList.add('on');
    if (!el.busy) hide = setTimeout(() => el.classList.remove('on'), 700);
  };
  return el;
}

async function loadOverview(repos, { force = false, progress, alive }, onData) {
  const hits = repos.map((r) => [r, cachedActions(r)]);
  const todo = hits.filter(([, hit]) => force || !hit || Date.now() - hit.at >= ACTIONS_TTL_MS).map(([r]) => r);
  let done = 0;
  const show = () => progress.set(done, todo.length);
  show();
  for (const [r, hit] of hits) if (hit) onData(r, hit.data, null);
  await eachLimited(todo, LOAD_CONCURRENCY, (r) => fetchActions(r, force), (repo, data, err) => {
    if (!alive()) return;
    done++;
    show();
    onData(repo, data, err);
  }, alive);
}

// Live updates. While the Workflows or Runs page is open, repos with a queued
// or running run are read again every 10 seconds, and right after a Run click
// every few seconds until GitHub lists the new run. Updates replace what's on
// screen in place; nothing is blanked while it reloads.
const POLL_MS = 10_000; // without push
const POLL_FAST_MS = 3_000; // without push, while a run is queued or just started
const BACKUP_MS = 60_000; // with push: in case a webhook went missing
const EXPECT_MS = 3_000;
const EXPECT_FOR_MS = 45_000;
let liveTimer = null;
// repo id → { until, known }: a run was just started there; `known` are the
// run ids already listed then, so the new one is recognised when it appears.
const expecting = new Map();
const isExpecting = (repoId) => (expecting.get(repoId)?.until || 0) > Date.now();

const hasActiveRuns = (repoId) => Boolean(state.actions.get(repoId)?.data.runs.some((r) => r.status !== 'completed'));

function liveInterval() {
  if (pushConnected()) return BACKUP_MS;
  const fresh = (r) => r.status !== 'completed' && (r.status !== 'in_progress' || Date.now() - (r.started_at || r.created_at) < 60_000);
  const quick = state.live?.repos.some((repo) => state.actions.get(repo.id)?.data.runs.some(fresh));
  return quick ? POLL_FAST_MS : POLL_MS;
}

function goLive(seq, repos, onData) {
  state.live = { seq, repos, onData };
  scheduleLive(liveInterval());
}

function scheduleLive(ms) {
  clearTimeout(liveTimer);
  liveTimer = setTimeout(liveTick, ms);
}

async function liveTick() {
  const live = state.live;
  if (!live || live.seq !== renderSeq) return;
  if (document.visibilityState !== 'visible') return scheduleLive(POLL_MS);
  const alive = () => live.seq === renderSeq;
  const due = live.repos.filter((r) => isExpecting(r.id) || hasActiveRuns(r.id));
  const onFresh = (r, data) => {
    if (!data || !alive()) return;
    const e = expecting.get(r.id);
    if (e && data.runs.some((run) => !e.known.has(run.id))) expecting.delete(r.id);
    live.onData(r, data, null);
  };
  await eachLimited(due, LOAD_CONCURRENCY, (r) => fetchActions(r, true), onFresh, alive).catch(() => {});
  if (!alive()) return;
  scheduleLive(live.repos.some((r) => isExpecting(r.id)) ? EXPECT_MS : liveInterval());
}

/** A run was just started in this repo: watch it closely until it shows up. */
function expectRun(repo) {
  const known = new Set((state.actions.get(repo.id)?.data.runs || []).map((r) => r.id));
  expecting.set(repo.id, { until: Date.now() + EXPECT_FOR_MS, known });
  scheduleLive(1_500);
}

/** Read one repo again now and update it where it's shown. */
async function refreshRepo(repo) {
  try {
    const data = await fetchActions(repo, true);
    const live = state.live;
    if (live && live.seq === renderSeq && live.repos.some((r) => r.id === repo.id)) live.onData(repo, data, null);
  } catch {
    // the next visit or refresh tries again
  }
}

// Push: one WebSocket per GitHub account. Exectly's server forwards GitHub's
// workflow_run webhooks over it, so a run's tag changes a second or two after
// GitHub reports it, with no GitHub API calls. Polling above stays as a slow
// backup while this is connected, and takes over when it isn't.
const sockets = new Map(); // account id → { ws, ping }
// Each keep-alive counts as a Durable Object request (free plan: 100,000 a
// day), so it's sent once a minute, and tabs hidden for 5 minutes disconnect.
const PING_MS = 60_000;
const HIDDEN_CLOSE_MS = 5 * 60_000;
let hiddenTimer = null;
document.addEventListener('visibilitychange', () => {
  clearTimeout(hiddenTimer);
  if (document.visibilityState === 'hidden') {
    hiddenTimer = setTimeout(() => {
      for (const [id, s] of sockets) {
        sockets.delete(id);
        s.ws.close(1000);
      }
    }, HIDDEN_CLOSE_MS);
  } else if (state.me) connectLive();
});

const pushConnected = () => [...sockets.values()].some((s) => s.ws.readyState === WebSocket.OPEN);

function connectLive() {
  if (!state.me?.push) return;
  for (const a of state.me.accounts) if (!sockets.has(a.id)) openSocket(a.id, 0);
}

function reconnectLive() {
  for (const [id, s] of sockets) {
    sockets.delete(id);
    s.ws.close(1000);
  }
  connectLive();
}

function openSocket(accountId, attempt) {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/live?account=${accountId}`);
  const entry = { ws, ping: null };
  sockets.set(accountId, entry);
  ws.onopen = () => {
    attempt = 0;
    entry.ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('ping'), PING_MS);
    if (state.live) scheduleLive(EXPECT_MS); // catch up on anything missed while disconnected
  };
  ws.onmessage = (ev) => {
    if (ev.data === 'pong') return;
    try {
      applyPush(JSON.parse(ev.data));
    } catch {
      // ignore anything unreadable
    }
  };
  ws.onclose = (ev) => {
    clearInterval(entry.ping);
    if (sockets.get(accountId) !== entry) return; // replaced on purpose
    sockets.delete(accountId);
    if (!state.me?.accounts.some((a) => a.id === accountId)) return;
    // 4001: the server wants a fresh access check; reconnect right away.
    const wait = ev.code === 4001 ? 0 : Math.min(60_000, 2_000 * 2 ** attempt);
    setTimeout(() => state.me && !sockets.has(accountId) && openSocket(accountId, attempt + 1), wait);
    if (state.live) scheduleLive(liveInterval());
  };
}

/** A run changed on GitHub: update it wherever it's shown. */
function applyPush(msg) {
  if (msg.type !== 'run') return;
  const hit = state.actions.get(msg.repo_id);
  if (!hit) return; // not loaded here; it'll be fetched when shown
  const data = mergeRun(hit.data, msg.run);
  if (data === hit.data) return;
  state.actions.set(msg.repo_id, { data, at: hit.at });
  saveActionsSoon();
  const e = expecting.get(msg.repo_id);
  if (e && !e.known.has(msg.run.id)) expecting.delete(msg.repo_id);
  const live = state.live;
  const repo = live && live.seq === renderSeq && live.repos.find((r) => r.id === msg.repo_id);
  if (repo) live.onData(repo, data, null);
}

/** `data` with `run` added or updated, unless what's there is newer. */
function mergeRun(data, run) {
  const old = data.runs.find((r) => r.id === run.id);
  if (old && old.updated_at > run.updated_at) return data;
  if (old?.late_ms != null && run.late_ms == null) run = { ...run, late_ms: old.late_ms };
  const runs = [run, ...data.runs.filter((r) => r.id !== run.id)].sort((a, b) => b.created_at - a.created_at).slice(0, 30);
  const workflows = data.workflows.map((w) =>
    w.id === run.workflow_id && (!w.last_run || w.last_run.id === run.id || w.last_run.created_at <= run.created_at) ? { ...w, last_run: run } : w,
  );
  return { ...data, runs, workflows };
}

/** What a click in a pane picks: an org or repo, a workflow, a run. */
const ENTRY = '.nav-item, .wf-item, tbody tr[data-key]';

/**
 * `el` shown whole in the list it scrolls in: cut off at the top, the list scrolls up just enough;
 * at the bottom, down just enough (a tall one shows its top). Only that list moves, never the page.
 */
function showWhole(el) {
  let box = el.parentElement;
  while (box && box !== document.body && !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
  // No list of its own (a narrow screen, where the page scrolls): the page, the same way.
  if (!box || box === document.body) return el.scrollIntoView({ block: 'nearest' });
  const r = el.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  // A table's column headers stick over its top rows: a row stops below them.
  const head = el.matches('tr') ? el.closest('table')?.tHead?.offsetHeight || 0 : 0;
  const top = b.top + box.clientTop + head;
  const bottom = b.top + box.clientTop + box.clientHeight;
  if (r.top < top) box.scrollTop -= top - r.top;
  else if (r.bottom > bottom) box.scrollTop += Math.min(r.bottom - bottom, r.top - top);
}

/** Two reads of a repo's workflows and runs that say the same (when they were read aside). */
function sameActions(a, b) {
  return a.workflows.length === b.workflows.length && a.runs.length === b.runs.length && JSON.stringify([a.workflows, a.runs]) === JSON.stringify([b.workflows, b.runs]);
}

/** Fetched data can be older than a pushed change (the server caches it briefly): keep the newer. */
function reconcile(prev, next) {
  if (!prev) return next;
  const newest = Math.max(0, ...next.runs.map((r) => r.created_at));
  let data = next;
  for (const r of prev.runs) {
    const n = next.runs.find((x) => x.id === r.id);
    if (n ? r.updated_at > n.updated_at : r.created_at > newest) data = mergeRun(data, r);
  }
  return data;
}

// Repo filters, remembered in this browser. A repo a filter hides isn't loaded.
const REPO_FILTERS = [{ key: 'forks', label: 'Forks', title: 'Repositories forked from another one', matches: (r) => r.fork, default: false }];
const FILTERS_KEY = 'exectly.filters';

function repoFilterState() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(FILTERS_KEY) || '{}');
  } catch {
    // defaults
  }
  return Object.fromEntries(REPO_FILTERS.map((f) => [f.key, typeof saved[f.key] === 'boolean' ? saved[f.key] : f.default]));
}

function applyRepoFilters(repos) {
  const on = repoFilterState();
  const hidden = {};
  const shown = repos.filter((r) => {
    const f = REPO_FILTERS.find((f) => !on[f.key] && f.matches(r));
    if (f) hidden[f.key] = (hidden[f.key] || 0) + 1;
    return !f;
  });
  return { shown, hidden, on };
}

/** The repo filters as chips, each with how many repositories it covers (`counts`, by key), like Scheduled's. */
function repoFilterToggles({ on }, onChange = route, counts = {}) {
  return REPO_FILTERS.map((f) =>
    h(
      'button',
      {
        type: 'button',
        class: `chip toggle${on[f.key] ? ' on' : ''}`,
        'aria-pressed': String(on[f.key]),
        title: `${f.title}: ${on[f.key] ? 'shown' : 'hidden'}`,
        onclick: () => {
          try {
            localStorage.setItem(FILTERS_KEY, JSON.stringify({ ...on, [f.key]: !on[f.key] }));
          } catch {
            // not remembered, still applied below
          }
          onChange();
        },
      },
      f.label,
      counts[f.key] != null && h('span', { class: 'count' }, String(counts[f.key])),
    ),
  );
}

/** Run `fn` over `items`, at most `limit` at a time, calling `onEach` as each finishes. */
async function eachLimited(items, limit, fn, onEach, alive = () => true) {
  let i = 0;
  const worker = async () => {
    while (i < items.length && alive()) {
      const item = items[i++];
      try {
        onEach(item, await fn(item), null);
      } catch (e) {
        if (e.message === 'Signed out') throw e;
        onEach(item, null, e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function reposFor(login) {
  const acct = login ? state.me.accounts.find((a) => a.login === login) : null;
  return { acct, repos: (state.repos || []).filter((r) => !acct || r.account_id === acct.id) };
}

/** A workflow's last five runs, newest last, from the repo's recent runs (and its latest run, should that be older than them). */
function lastRuns(w, runs) {
  const mine = runs.filter((r) => r.workflow_id === w.id);
  if (w.last_run && !mine.some((r) => r.id === w.last_run.id)) mine.push(w.last_run);
  return mine.sort((a, b) => b.created_at - a.created_at).slice(0, 5).reverse();
}

/** How a run went, as a word and a kind (good, bad, muted, running, queued). */
function runState(r) {
  if (r.conclusion === 'success') return ['good', 'succeeded'];
  if (['cancelled', 'skipped', 'neutral', 'stale'].includes(r.conclusion)) return ['muted', r.conclusion];
  if (r.conclusion) return ['bad', r.conclusion.replace(/_/g, ' ')];
  if (r.status === 'in_progress') return ['running', 'running'];
  return ['queued', (r.status || 'queued').replace(/_/g, ' ')];
}

/** The last runs as a row of dots, oldest to newest: green, red, grey, and a glowing yellow while one runs. */
function runDots(list) {
  if (!list.length) return pill('muted', 'never run');
  return h(
    'span',
    { class: 'run-dots', 'aria-label': `Last runs: ${list.map((r) => runState(r)[1]).join(', ')}` },
    list.map((r) => {
      const [kind, word] = runState(r);
      return h('a', { class: `run-dot ${kind}`, href: r.html_url, target: '_blank', rel: 'noopener', title: `#${r.number} ${word} · ${r.title} · ${rel(r.created_at)}` });
    }),
  );
}

/**
 * A GitHub run's result, linking to the run. While a chain's step is still going, it opens the chain
 * instead (pass its id), where the run can be followed or cancelled.
 */
function ghRunPill(r, chainId = null) {
  if (!r) return pill('muted', 'never run');
  let p;
  if (r.conclusion === 'success') p = pill('good', 'success');
  else if (['cancelled', 'skipped', 'neutral', 'stale'].includes(r.conclusion)) p = pill('muted', r.conclusion);
  else if (r.conclusion) p = pill('bad', r.conclusion.replace(/_/g, ' '));
  else if (r.status === 'in_progress') p = pill('warn', 'running');
  else p = pill('info', (r.status || 'queued').replace(/_/g, ' '));
  const a =
    chainId && r.status !== 'completed'
      ? h('a', { href: `#/chain/${chainId}`, title: 'Open its chain, to follow or cancel the run' })
      : h('a', { href: r.html_url, target: '_blank', rel: 'noopener', title: `${r.title} · #${r.number}` });
  a.append(p);
  return a;
}

const EVENT_LABELS = { workflow_dispatch: 'manual', pull_request: 'pull request', pull_request_target: 'PR target', repository_dispatch: 'API', workflow_call: 'reusable', workflow_run: 'after workflow' };
const eventLabel = (e) => EVENT_LABELS[e] || e.replace(/_/g, ' ');

function duration(r) {
  if (!r.started_at || r.status !== 'completed') return '—';
  const s = Math.max(0, Math.round((r.updated_at - r.started_at) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${(s / 3600).toFixed(1)}h`;
}

function workflowsHref(repo, w) {
  return `https://github.com/${repo.owner}/${repo.name}/actions/workflows/${w.path.split('/').pop()}`;
}

function noReposCard(all) {
  return all.length
    ? h('div', { class: 'card empty' }, h('p', { class: 'muted' }, 'Every repository here is hidden by the filters above.'))
    : h('div', { class: 'card empty' }, h('p', { class: 'muted' }, 'No repositories here yet.'), h('a', { class: 'btn primary', href: state.me.install_url, target: '_blank', rel: 'noopener' }, 'Add repositories'));
}

/** Tags are one tag whatever their case. */
const sameTag = (a, b) => Boolean(a) && Boolean(b) && a.toLowerCase() === b.toLowerCase();

/** `name: value` for each input the schedule sets to something other than the workflow's default (the server works out which). */
function inputPairs(s) {
  const values = s.inputs || {};
  return (s.changed_inputs || [])
    .filter((k) => k in values)
    .map((k) => {
      const v = String(values[k]).replace(/\s+/g, ' ').trim();
      return `${k}: ${v.length > 40 ? `${v.slice(0, 39)}…` : v}`;
    });
}

/**
 * What tells a schedule apart from the workflow's others: its tags, or without
 * any, the inputs it changes. `tagLink(tag)` makes a tag clickable.
 */
function scheduleLabel(s, tagLink = null) {
  const tags = s.tags || [];
  if (tags.length) return h('span', { class: 'sched-tags' }, tags.map((t) => (tagLink ? tagLink(t) : h('span', { class: 'stag' }, t))));
  const pairs = inputPairs(s);
  return pairs.length ? h('span', { class: 'sched-tags' }, pairs.map((p) => h('span', { class: 'stag input', title: p }, p))) : null;
}

/** What the Schedule column says: Exectly's schedule, GitHub's own cron, or nothing. */
function scheduleCell(w, sched, canRun, removeCron, tagLink = null) {
  if (sched)
    return h(
      'div',
      { class: 'sched-cell' },
      h(
        'div',
        {},
        icon('schedule', 'bullet'),
        h('a', { class: 'sched-link', href: `#/s/${sched.id}`, title: `${sched.description} · ${sched.cron} · ${sched.timezone}` }, sched.description),
        h('span', { class: 'sub' }, sched.enabled ? ['next ', when(sched.next_run_at, sched.timezone)] : sched.paused_reason || 'paused'),
        scheduleLabel(sched, tagLink),
        w?.crons.length > 0 &&
          h(
            'span',
            { class: 'sub warn-text', title: `GitHub cron: ${ghCronList(w.crons)}` },
            'GitHub’s cron runs it too',
            removeCron && h('button', { class: 'inline-icon', type: 'button', 'aria-label': 'Remove GitHub’s cron', title: 'Remove GitHub’s cron: take the schedule: trigger out of the workflow file, now that Exectly runs it', onclick: removeCron }, icon('trash', 'glyph')),
          ),
      ),
    );
  if (w.crons.length) {
    // GitHub's own schedule, in words like Exectly's, with how late GitHub started the last one.
    const words = w.crons.map((c, i) => w.cron_descriptions?.[i] || c.cron);
    const last = w.github_last_scheduled;
    const zones = `GitHub cron, ${[...new Set(w.crons.map((c) => c.timezone))].join(' / ')}`;
    let lateness = zones;
    if (last) {
      const late = last.late_ms;
      const label = late < 60_000 ? 'last one on time' : `last one ${lateBy(late)} late`;
      const zone = last.timezone || 'UTC';
      lateness = [`${zones} · `, h('a', { class: late < 60_000 ? '' : 'warn-text', href: last.html_url, target: '_blank', rel: 'noopener', title: `Due ${absTime(last.due_at, zone)} ${zone}, started ${absTime(last.created_at)}` }, label)];
    }
    return h(
      'div',
      {},
      h('span', { class: 'sched-link', title: `GitHub cron: ${ghCronList(w.crons)}` }, words[0] + (words.length > 1 ? ` (+${words.length - 1} more)` : '')),
      h('span', { class: 'sub' }, lateness),
    );
  }
  if (!w.dispatchable && !canRun) return h('span', { class: 'muted small', title: 'It needs workflow_dispatch: under on: to be started from outside GitHub, and you can’t change this workflow file.' }, 'no workflow_dispatch');
  return h('span', { class: 'muted' }, '—');
}

/**
 * A dropdown of the repo's branches. The first option, value '', is the
 * default branch: a schedule set to it follows the default branch if it's
 * renamed. Call .load(repoId, current) to fill it.
 */
function branchPicker(defaultBranch) {
  const sel = h('select', {}, h('option', { value: '' }, defaultBranch ? `${defaultBranch} (default)` : 'Default branch'));
  let loading = 0;
  sel.load = async (repoId, current = '') => {
    const mine = ++loading;
    // Keep a pick made while loading, but not one from another repo.
    const keep = (sel.repoId === String(repoId) && sel.value) || current;
    sel.repoId = String(repoId);
    try {
      const { default_branch, branches, truncated } = await api(`/repos/${repoId}/branches`);
      if (mine !== loading) return;
      sel.defaultBranch = default_branch;
      const others = branches.filter((b) => b !== default_branch);
      // A ref saved earlier that's no longer a branch (or is a tag) stays choosable.
      if (keep && keep !== default_branch && !others.includes(keep)) others.unshift(keep);
      sel.replaceChildren(
        h('option', { value: '' }, `${default_branch} (default)`),
        ...others.map((b) => h('option', { value: b, selected: b === keep }, b)),
      );
      sel.title = truncated ? 'Showing the first 500 branches' : '';
      sel.dispatchEvent(new Event('change'));
    } catch {
      if (mine === loading && keep && !sel.querySelector(`option[value="${CSS.escape(keep)}"]`)) sel.append(h('option', { value: keep, selected: true }, keep));
    }
  };
  return sel;
}

/** The line under a Branch field: the chains a run on the picked branch starts when it finishes, or the
 * branch they need. A workflow that starts no chain keeps the plain line. */
function branchHint(refInput, target) {
  const small = h('small');
  const update = () => {
    const { repoId, workflowId } = target() || {};
    const branch = refInput.value || refInput.defaultBranch || '';
    const starts = (state.chains || []).filter((a) => a.enabled && a.steps[0]?.repo_id === repoId && a.steps[0]?.workflow_id === workflowId);
    const here = starts.filter((a) => a.trigger_branch === branch);
    const names = (list) => listWords(list.map((a) => a.name));
    if (!starts.length || !branch) small.textContent = 'The workflow runs from this branch.';
    else if (here.length) small.textContent = `The workflow runs from this branch. When it finishes on ${branch}, it also starts ${names(here)}.`;
    else {
      const byBranch = Map.groupBy(starts, (a) => a.trigger_branch);
      small.textContent = `The workflow runs from this branch. No chain starts from ${branch}: ${[...byBranch].map(([b, list]) => `${names(list)} ${list.length > 1 ? 'start' : 'starts'} on ${b}`).join(', ')}.`;
    }
  };
  refInput.addEventListener('change', update);
  small.update = update;
  update();
  return small;
}

/** Ask for ref and inputs, then dispatch the workflow once. */
function newScheduleHref(repo, w, ghCron) {
  return `#/new?repo=${repo.id}&workflow=${w.id}` + (ghCron ? `&cron=${encodeURIComponent(ghCron.cron)}&tz=${encodeURIComponent(ghCron.timezone)}` : '');
}

/** A workflow's own crons as written, each with the time zone GitHub runs it in: "10 6 * * 1-5 (Europe/Amsterdam)". */
function ghCronList(crons) {
  return crons.map((c) => `${c.cron} (${c.timezone})`).join(', ');
}

function openRunDialog(repo, w) {
  const refInput = branchPicker(repo.default_branch);
  refInput.defaultBranch = repo.default_branch;
  const refHint = branchHint(refInput, () => ({ repoId: repo.id, workflowId: w.id }));
  refInput.load(repo.id);
  const inputsBox = h('div');
  const entries = Object.entries(w.inputs || {});
  if (entries.length) inputsBox.append(h('fieldset', {}, h('legend', {}, 'Inputs'), entries.map(([name, spec]) => inputField(name, spec))));
  const errorBox = h('span', { class: 'form-error', role: 'alert' });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, 'Run now');
  const dialog = h(
    'dialog',
    { class: 'dialog' },
    h(
      'form',
      {
        onsubmit: async (ev) => {
          ev.preventDefault();
          submit.disabled = true;
          errorBox.textContent = '';
          try {
            const r = await api(`/repos/${repo.id}/workflows/${w.id}/dispatch`, { method: 'POST', body: { ref: refInput.value, inputs: collectInputs(inputsBox) } });
            dialog.close();
            toast(runStarted(`Started ${w.name}`, r.html_url));
            expectRun(repo);
          } catch (e) {
            errorBox.textContent = e.message;
            submit.disabled = false;
          }
        },
      },
      h('h2', {}, `Run ${w.name}`),
      h('p', { class: 'muted' }, `${repo.full_name} · ${w.path.replace('.github/workflows/', '')}`),
      h('label', { class: 'field' }, h('span', {}, 'Branch'), refInput, refHint),
      inputsBox,
      h('div', { class: 'form-foot' }, errorBox, h('button', { class: 'btn ghost', type: 'button', onclick: () => dialog.close() }, 'Cancel'), submit),
    ),
  );
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

const PERMISSION_LABELS = { contents: 'Contents', workflows: 'Workflows', pull_requests: 'Pull requests' };

function listWords(words) {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

/** Why Exectly can't change workflow files on this account yet, and the link that fixes it. */
function editPermissionBanner(acct) {
  if (!acct?.missing_permissions?.length || !acct.fix) return null;
  const perms = listWords(acct.missing_permissions.map((p) => PERMISSION_LABELS[p] || p));
  const link = (label) => h('a', { class: 'btn small', href: acct.fix.url, target: '_blank', rel: 'noopener', onclick: () => (state.recheckAccess = true) }, label);
  if (acct.fix.kind === 'app') {
    return h(
      'div',
      { class: 'banner warn perm' },
      h('div', {}, h('strong', {}, 'Changing workflow files is off. '), `Exectly’s GitHub App doesn’t ask for ${perms} (read and write) yet. Its owner adds them in the App’s settings, then ${acct.login} accepts them.`),
      link('Open the App’s permissions'),
    );
  }
  const who = acct.type === 'Organization' ? `An owner of ${acct.login} accepts this on GitHub.` : 'You accept this on GitHub.';
  return h(
    'div',
    { class: 'banner warn perm' },
    h('div', {}, h('strong', {}, `Exectly needs new permissions on ${acct.login} `), `to change workflow files: ${perms} (read and write). ${who} This page updates when you’re back.`),
    link('Review and accept'),
  );
}

/**
 * On every page: accounts whose installation is missing what changing
 * workflow files needs, for people who could make such changes there.
 */
function permissionBanners(login) {
  return state.me.accounts
    .filter((a) => (!login || a.login === login) && (!state.repos || state.repos.some((r) => r.account_id === a.id && r.can_write)))
    .map(editPermissionBanner);
}

function accountOf(repo) {
  return state.me.accounts.find((a) => a.id === repo.account_id);
}

/**
 * Run now and Schedule need a workflow_dispatch trigger. A workflow without one
 * gets it first (after asking), then the action carries on.
 */
function withDispatch(repo, w, action, then) {
  if (w.dispatchable) return then(w);
  openEditDialog(repo, w, 'add_dispatch', {
    action,
    text: {
      title: 'First, let Exectly start this workflow',
      intro: `${action} needs a workflow_dispatch trigger in this workflow, which it doesn’t have yet. This adds it; the workflow’s other triggers stay as they are.`,
      note: 'It’s only needed this first time: once the change is on the default branch, Run now and Schedule work right away.',
    },
    then: () => then({ ...w, dispatchable: true, inputs: {} }),
  });
}

const CHANGE_TEXT = {
  add_dispatch: {
    title: 'Add workflow_dispatch',
    intro: 'Lets Exectly start this workflow, on a schedule or on demand. Its other triggers stay as they are.',
    done: 'workflow_dispatch added',
  },
  remove_schedule: {
    title: 'Remove the GitHub cron',
    intro: 'Exectly runs this workflow on time now. GitHub’s own schedule would only run it a second time, late.',
    done: 'GitHub cron removed',
  },
};

/**
 * Show the change to a workflow file as a diff, then commit it or open a pull
 * request. With `next`, this is a first step before another action (Run now,
 * Schedule): the text says why it's needed, and after a commit that action
 * opens. A pull request can't be used until it's merged, so the flow stops there.
 */
function openEditDialog(repo, w, change, next) {
  const t = next ? { ...CHANGE_TEXT[change], ...next.text } : CHANGE_TEXT[change];
  const where = h('p', { class: 'muted' }, repo.full_name + (w.path ? ` · ${w.path.replace('.github/workflows/', '')}` : ''));
  const body = h('div', {}, h('div', { class: 'loading small' }, 'Reading the file from GitHub…'));
  const errorBox = h('span', { class: 'form-error', role: 'alert' });
  const submit = h('button', { class: 'btn primary', type: 'submit', disabled: true }, next ? 'Save and continue' : 'Save to GitHub');
  const modeCommit = h('input', { type: 'radio', name: 'mode', value: 'commit', checked: true });
  const modePr = h('input', { type: 'radio', name: 'mode', value: 'pr' });
  let preview = null;
  const dialog = h(
    'dialog',
    { class: 'dialog wide' },
    h(
      'form',
      {
        onsubmit: async (ev) => {
          ev.preventDefault();
          if (!preview) return;
          submit.disabled = true;
          errorBox.textContent = '';
          try {
            const r = await api(`/repos/${repo.id}/workflows/${w.id}/edit`, { method: 'POST', body: { change, mode: modePr.checked ? 'pr' : 'commit', base_sha: preview.sha } });
            dialog.close();
            refreshRepo(repo);
            if (next && r.mode !== 'pr') {
              toast(t.done);
              return next.then();
            }
            const opened = r.fell_back ? `${preview.branch} only takes pull requests, so one was opened` : 'Pull request opened';
            toast(r.mode === 'pr' ? (next ? `${opened}. ${next.action} works once it’s merged.` : opened) : t.done);
            window.open(r.html_url, '_blank', 'noopener');
          } catch (e) {
            errorBox.textContent = e.message;
            submit.disabled = false;
          }
        },
      },
      h('h2', {}, t.title + (w.name ? ` · ${w.name}` : '')),
      where,
      h('p', {}, t.intro),
      t.note && h('p', { class: 'muted' }, t.note),
      body,
      h('div', { class: 'form-foot' }, errorBox, h('button', { class: 'btn ghost', type: 'button', onclick: () => dialog.close() }, 'Cancel'), submit),
    ),
  );
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();

  const blocked = editPermissionBanner(accountOf(repo));
  if (blocked) return void body.replaceChildren(blocked);
  api(`/repos/${repo.id}/workflows/${w.id}/edit`, { method: 'POST', body: { change, preview: true } }).then(
    (p) => {
      preview = p;
      where.textContent = `${repo.full_name} · ${p.path}`;
      if (p.protected) {
        modeCommit.disabled = true;
        modePr.checked = true;
      }
      body.replaceChildren(
        diffView(p.before, p.after),
        h(
          'fieldset',
          { class: 'modes' },
          h('legend', {}, 'Save as'),
          h('label', { class: 'check' }, modeCommit, 'A commit to ', h('code', {}, p.branch), p.protected && h('span', { class: 'muted small' }, ' · protected, pull requests only')),
          h('label', { class: 'check' }, modePr, 'A pull request into ', h('code', {}, p.branch)),
        ),
      );
      submit.disabled = false;
    },
    (e) => body.replaceChildren(h('div', { class: 'banner bad' }, e.message)),
  );
}

/** Line diff (LCS on the part that differs), as [' ' | '+' | '-', line][]. */
function lineDiff(a, b) {
  const x = a.split('\n');
  const y = b.split('\n');
  let p = 0;
  while (p < x.length && p < y.length && x[p] === y[p]) p++;
  let s = 0;
  while (s < x.length - p && s < y.length - p && x[x.length - 1 - s] === y[y.length - 1 - s]) s++;
  const xm = x.slice(p, x.length - s);
  const ym = y.slice(p, y.length - s);
  const L = Array.from({ length: xm.length + 1 }, () => new Array(ym.length + 1).fill(0));
  for (let i = xm.length - 1; i >= 0; i--) for (let j = ym.length - 1; j >= 0; j--) L[i][j] = xm[i] === ym[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const ops = x.slice(0, p).map((l) => [' ', l]);
  let i = 0;
  let j = 0;
  while (i < xm.length || j < ym.length) {
    if (i < xm.length && j < ym.length && xm[i] === ym[j]) ops.push([' ', xm[i++]]), j++;
    else if (j < ym.length && (i === xm.length || L[i][j + 1] >= L[i + 1][j])) ops.push(['+', ym[j++]]);
    else ops.push(['-', xm[i++]]);
  }
  for (const l of x.slice(x.length - s)) ops.push([' ', l]);
  return ops;
}

function diffView(a, b, context = 3) {
  const ops = lineDiff(a, b);
  const near = ops.map((_, k) => ops.slice(Math.max(0, k - context), k + context + 1).some(([op]) => op !== ' '));
  const lines = [];
  let gap = false;
  ops.forEach(([op, line], k) => {
    if (!near[k]) return void (gap = true);
    if (gap && lines.length) lines.push(h('span', { class: 'gap' }, '⋯'));
    gap = false;
    lines.push(h('span', { class: op === '+' ? 'add' : op === '-' ? 'del' : '' }, `${op} ${line}`));
  });
  return h('pre', { class: 'diff' }, lines);
}

const RUN_FILTERS = [
  ['all', 'All'],
  ['failed', 'Failed'],
  ['running', 'Running'],
  ['success', 'Succeeded'],
];
function runMatches(r, status) {
  if (status === 'failed') return Boolean(r.conclusion) && !['success', 'cancelled', 'skipped', 'neutral'].includes(r.conclusion);
  if (status === 'running') return r.status !== 'completed';
  if (status === 'success') return r.conclusion === 'success';
  return true;
}

/** Who started a run. Bots come as "name[bot]"; like GitHub, show the name with a bot tag. */
function actorLabel(login) {
  if (!login) return '—';
  const bot = /^(.+)\[bot\]$/.exec(login);
  return bot ? h('span', { class: 'actor' }, bot[1], h('span', { class: 'bot-tag' }, 'bot')) : login;
}

// ---------- new / edit ----------

async function loadRepos() {
  if (!state.repos) state.repos = (await api('/repos')).repos;
  return state.repos;
}

/**
 * The create/edit form. With `schedule`, or `fixed` (a new schedule for the
 * workflow in `prefill`), repo and workflow are set and not shown.
 */
function scheduleForm({ schedule, account, prefill = {}, fixed = false, onCancel } = {}) {
  const editing = Boolean(schedule);
  const errorBox = h('span', { class: 'form-error', role: 'alert' });
  const inputsBox = h('div');
  const refInput = branchPicker(null);
  if (schedule?.ref) refInput.append(h('option', { value: schedule.ref, selected: true }, schedule.ref));
  let workflows = [];

  // --- repo & workflow pickers (create only) ---
  const writable = (state.repos || []).filter((r) => r.can_write);
  const accounts = state.me.accounts.filter((a) => writable.some((r) => r.account_id === a.id));
  const accountSel = h(
    'select',
    {},
    accounts.map((a) => h('option', { value: a.id, selected: a.login === account }, a.login)),
  );
  const repoSel = h('select', { required: true });
  const wfSel = h('select', { required: true, disabled: true, 'data-placeholder': 'Choose a repository first' });
  const wfHint = h('small');

  function fillRepos() {
    const list = writable.filter((r) => r.account_id === Number(accountSel.value));
    repoSel.replaceChildren(
      h('option', { value: '' }, list.length ? 'Choose a repository' : 'No repositories you can push to'),
      ...list.map((r) => h('option', { value: r.id }, r.name)),
    );
    wfSel.replaceChildren();
    wfSel.disabled = true;
    wfHint.textContent = '';
    inputsBox.replaceChildren();
  }

  async function loadWorkflows(repoId, selectId, values) {
    refInput.load(repoId, schedule?.ref ?? '');
    wfSel.disabled = true;
    wfSel.replaceChildren(h('option', {}, 'Loading workflows…'));
    try {
      const data = await api(`/repos/${repoId}/workflows`);
      workflows = data.workflows;
      wfSel.replaceChildren(
        h('option', { value: '' }, workflows.length ? 'Choose a workflow' : 'No workflow with workflow_dispatch'),
        ...workflows.map((w) => h('option', { value: w.id, selected: w.id === selectId }, `${w.name} — ${w.path.replace('.github/workflows/', '')}`)),
      );
      wfSel.disabled = !workflows.length;
      wfHint.replaceChildren(
        workflows.length ? 'Only workflows with a workflow_dispatch trigger on the default branch are listed. ' : 'No workflow here has a workflow_dispatch trigger yet. ',
        'For any other workflow, use its Schedule button in the workflows list: Exectly adds the trigger first.',
      );
      if (selectId) renderInputs(values);
      refHint.update();
      return true;
    } catch (e) {
      wfSel.replaceChildren(h('option', {}, 'Could not load workflows'));
      wfHint.textContent = e.message;
      if (editing) inputsBox.replaceChildren(h('div', { class: 'banner bad' }, `Could not read the workflow’s inputs: ${e.message}`));
      return false;
    }
  }

  function currentWorkflow() {
    const id = editing ? schedule.workflow_id : Number(wfSel.value);
    return workflows.find((w) => w.id === id);
  }

  function renderInputs(values = {}) {
    const wf = currentWorkflow();
    const entries = Object.entries(wf?.inputs || {});
    if (!entries.length) {
      inputsBox.replaceChildren(wf ? h('p', { class: 'hint' }, 'This workflow takes no inputs.') : '');
      return;
    }
    inputsBox.replaceChildren(h('fieldset', {}, h('legend', {}, 'Inputs'), entries.map(([name, spec]) => inputField(name, spec, values[name]))));
  }

  accountSel.addEventListener('change', fillRepos);
  repoSel.addEventListener('change', () => repoSel.value && loadWorkflows(repoSel.value));
  wfSel.addEventListener('change', () => (renderInputs(), refHint.update()));
  const refHint = branchHint(refInput, () => (editing ? { repoId: schedule.repo_id, workflowId: schedule.workflow_id } : { repoId: Number(repoSel.value), workflowId: Number(wfSel.value) }));

  // --- cron ---
  const cronInput = h('input', { type: 'text', class: 'mono', value: schedule?.cron ?? prefill.cron ?? '0 * * * *', required: true, spellcheck: 'false', autocomplete: 'off' });
  const tzSel = h('select', {}, timeZones().map((z) => h('option', { value: z, selected: z === (schedule?.timezone ?? prefill.timezone ?? localZone) }, z)));
  const preview = h('div', { class: 'preview', 'aria-live': 'polite' });
  const presets = [
    ['Every 5 min', '*/5 * * * *'],
    ['Every 15 min', '*/15 * * * *'],
    ['Hourly', '0 * * * *'],
    ['Every 6 hours', '0 */6 * * *'],
    ['Daily 09:00', '0 9 * * *'],
    ['Weekdays 09:00', '0 9 * * 1-5'],
    ['Mondays 08:00', '0 8 * * 1'],
    ['Monthly', '0 0 1 * *'],
  ];
  let previewTimer;
  let previewSeq = 0;
  async function updatePreview() {
    const seq = ++previewSeq;
    try {
      const r = await api(`/cron/preview?expr=${encodeURIComponent(cronInput.value)}&tz=${encodeURIComponent(tzSel.value)}`);
      if (seq !== previewSeq) return;
      preview.replaceChildren(
        ...(r.ok
          ? [
              h('div', { class: 'desc' }, r.description, h('span', { class: 'muted' }, ` (${tzSel.value})`)),
              h('ol', {}, r.next.map((t) => h('li', {}, absTime(t, tzSel.value)))),
            ]
          : [h('div', { class: 'err' }, r.error)]),
      );
    } catch {
      // preview is best-effort
    }
  }
  const schedulePreview = () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(updatePreview, 200);
  };
  cronInput.addEventListener('input', schedulePreview);
  tzSel.addEventListener('change', updatePreview);
  updatePreview();

  const accountId = () => (editing ? schedule.account_id : Number(accountSel.value));
  const notify = notifyPicker(accountId, schedule?.notify);
  accountSel.addEventListener('change', notify.redraw);
  const tags = tagsField(schedule?.tags || [], accountId);

  const enabledBox = h('input', { type: 'checkbox', role: 'switch', checked: true });
  const removeCronBox = !editing && prefill.cron ? h('input', { type: 'checkbox', role: 'switch', checked: true }) : null;
  const submit = h('button', { class: 'btn primary', type: 'submit' }, editing ? 'Save changes' : 'Create schedule');

  const form = h(
    'form',
    {
      onsubmit: async (ev) => {
        ev.preventDefault();
        errorBox.textContent = '';
        submit.disabled = true;
        const body = { ref: refInput.value, inputs: collectInputs(inputsBox), cron: cronInput.value, timezone: tzSel.value, tags: tags.value(), notify: notify.value() };
        try {
          if (editing) {
            await api(`/schedules/${schedule.id}`, { method: 'PATCH', body });
            toast('Saved');
            scheduleChanged();
          } else {
            const { schedule: created } = await api('/schedules', {
              method: 'POST',
              body: { ...body, repo_id: Number(repoSel.value), workflow_id: Number(wfSel.value), enabled: enabledBox.checked },
            });
            toast('Schedule created');
            scheduleChanged();
            location.hash = `#/s/${created.id}`;
            if (removeCronBox?.checked) {
              const repo = state.repos.find((r) => r.id === created.repo_id);
              const wf = currentWorkflow();
              if (repo) openEditDialog(repo, { id: created.workflow_id, name: wf?.name, path: wf?.path }, 'remove_schedule');
            }
          }
        } catch (e) {
          errorBox.textContent = e.message;
        } finally {
          submit.disabled = false;
        }
      },
    },
    !editing &&
      !fixed &&
      h(
        'div',
        { class: 'row' },
        h('label', { class: 'field' }, h('span', {}, 'Account'), accountSel),
        h('label', { class: 'field' }, h('span', {}, 'Repository'), repoSel),
      ),
    !editing && !fixed && h('label', { class: 'field' }, h('span', {}, 'Workflow'), wfSel, wfHint),
    h(
      'div',
      { class: 'row' },
      h('label', { class: 'field' }, h('span', {}, 'Cron'), cronInput, h('small', {}, 'minute hour day month weekday')),
      h('label', { class: 'field' }, h('span', {}, 'Time zone'), tzSel, h('small', {}, 'Daylight saving is handled for you.')),
    ),
    h('div', { class: 'chips' }, presets.map(([label, expr]) => h('button', { type: 'button', class: 'chip', onclick: () => ((cronInput.value = expr), updatePreview()) }, label))),
    h('div', { style: 'height:0.75rem' }),
    preview,
    h('div', { class: 'field' }, h('span', {}, 'Tags'), tags.box, h('small', {}, `Up to ${MAX_TAGS}, to tell this schedule apart: they show on its line in the list and in its notifications, and clicking one shows only the schedules that have it.`)),
    notify.box,
    h('label', { class: 'field' }, h('span', {}, 'Branch'), refInput, refHint),
    inputsBox,
    !editing && h('label', { class: 'check' }, enabledBox, 'Start enabled'),
    removeCronBox && h('label', { class: 'check' }, removeCronBox, 'Then remove the cron from the workflow file, so GitHub doesn’t run it too (you’ll see the change first)'),
    h('div', { class: 'form-foot' }, errorBox, !editing && onCancel ? h('button', { class: 'btn ghost', type: 'button', onclick: onCancel }, 'Cancel') : null, submit),
  );

  if (editing) loadWorkflows(schedule.repo_id, schedule.workflow_id, schedule.inputs).then((loaded) => {
    if (loaded && !currentWorkflow()) inputsBox.replaceChildren(h('div', { class: 'banner warn' }, 'This workflow no longer has a workflow_dispatch trigger on the default branch, so dispatches will fail.'));
  });
  else {
    fillRepos();
    if (prefill.repoId && writable.some((r) => r.id === prefill.repoId)) {
      repoSel.value = String(prefill.repoId);
      loadWorkflows(prefill.repoId, prefill.workflowId).then((loaded) => {
        // Its picker isn't shown, so say here why it can't be scheduled.
        if (fixed && loaded && !currentWorkflow())
          inputsBox.replaceChildren(h('div', { class: 'banner warn' }, 'This workflow has no workflow_dispatch trigger on the default branch yet, so it can’t be scheduled.'));
      });
    }
  }
  return form;
}

const MAX_TAGS = 5;
const MAX_TAG_LENGTH = 24;

/**
 * A schedule's tags, as chips: Enter or a comma adds what's typed, Backspace
 * in the empty box takes the last one off. It suggests the tags the account's
 * other schedules use, so `prod` doesn't turn into `production` next time.
 */
function tagsField(initial, accountId) {
  let tags = [...initial];
  const list = h('datalist', { id: `tags-${Math.random().toString(36).slice(2)}` });
  const input = h('input', { type: 'text', class: 'tags-input', maxlength: MAX_TAG_LENGTH, list: list.id, autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Add a tag' });
  const chips = h('span', { class: 'tags-chips' });
  const box = h('div', { class: 'tags-field', onclick: (ev) => ev.target === box && input.focus() }, chips, input, list);
  const known = () => {
    const seen = new Map();
    for (const s of state.schedules || []) if (s.account_id === accountId()) for (const t of s.tags || []) if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  };
  const draw = () => {
    chips.replaceChildren(
      ...tags.map((t, i) =>
        h('span', { class: 'stag' }, t, h('button', { type: 'button', class: 'stag-x', 'aria-label': `Remove the tag ${t}`, title: 'Remove', onclick: () => ((tags = tags.filter((_, j) => j !== i)), draw(), input.focus()) }, '×')),
      ),
    );
    const full = tags.length >= MAX_TAGS;
    input.hidden = full;
    input.placeholder = tags.length ? '' : 'prod, eu-1, nightly…';
    list.replaceChildren(...known().filter((t) => !tags.some((x) => sameTag(x, t))).map((t) => h('option', { value: t })));
  };
  const add = () => {
    const raw = input.value.replace(/,/g, ' ').trim().replace(/\s+/g, ' ');
    input.value = '';
    if (!raw || tags.length >= MAX_TAGS || tags.some((t) => sameTag(t, raw))) return draw();
    // A tag the account already uses keeps its spelling.
    tags.push(known().find((t) => sameTag(t, raw)) || raw.slice(0, MAX_TAG_LENGTH));
    draw();
  };
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ',') {
      ev.preventDefault(); // Enter would send the form
      add();
    } else if (ev.key === 'Backspace' && !input.value && tags.length) {
      tags.pop();
      draw();
    }
  });
  // Picking a suggestion fills the box without a key: take it right away.
  input.addEventListener('input', (ev) => {
    if (ev.inputType === 'insertReplacementText' || (!ev.inputType && known().some((t) => t === input.value))) add();
  });
  input.addEventListener('blur', () => input.value.trim() && add());
  draw();
  return {
    box,
    /** The tags, with anything still typed. */
    value: () => {
      if (input.value.trim()) add();
      return tags;
    },
  };
}

function inputField(name, spec, value) {
  const v = value ?? spec.default ?? '';
  const label = h('span', {}, name, spec.required ? ' *' : '');
  const hint = spec.description ? h('small', {}, spec.description) : null;
  if (spec.type === 'boolean') {
    return h('label', { class: 'check' }, h('input', { type: 'checkbox', role: 'switch', 'data-input': name, 'data-kind': 'boolean', checked: String(v) === 'true' }), name, hint);
  }
  if (spec.type === 'choice' && spec.options.length) {
    return h('label', { class: 'field' }, label, h('select', { 'data-input': name }, spec.options.map((o) => h('option', { value: o, selected: o === v }, o))), hint);
  }
  return h(
    'label',
    { class: 'field' },
    label,
    h('input', { type: spec.type === 'number' ? 'number' : 'text', step: spec.type === 'number' ? 'any' : null, 'data-input': name, value: v, required: spec.required && spec.default == null }),
    hint,
  );
}

function collectInputs(box) {
  const out = {};
  for (const el of box.querySelectorAll('[data-input]')) {
    const name = el.getAttribute('data-input');
    if (el.getAttribute('data-kind') === 'boolean') out[name] = el.checked ? 'true' : 'false';
    else if (el.value !== '') out[name] = el.value;
  }
  return out;
}

// ---------- one schedule ----------

/** A schedule, in its modal: what it is, its buttons, the figures, its settings and its runs. */
function scheduleView(s, runs, github, dialog) {
  const act = (label, fn, cls = '') =>
    h('button', {
      class: `btn ${cls}`,
      type: 'button',
      onclick: async (ev) => {
        const btn = ev.currentTarget;
        btn.disabled = true;
        try {
          if ((await fn()) !== false) scheduleChanged();
        } catch (e) {
          toast(e.message, 'bad');
        } finally {
          btn.disabled = false;
        }
      },
    }, label);

  const actions = s.can_write
    ? h(
        'div',
        { class: 'actions' },
        act('Run now', async () => {
          const r = await api(`/schedules/${s.id}/run`, { method: 'POST' });
          toast(runStarted('Dispatched', r.html_url));
          const repo = state.repos?.find((x) => x.id === s.repo_id);
          if (repo) expectRun(repo);
        }),
        act(s.enabled ? 'Pause' : 'Resume', async () => {
          await api(`/schedules/${s.id}`, { method: 'PATCH', body: { enabled: !s.enabled } });
          toast(s.enabled ? 'Paused' : 'Resumed');
        }),
        act('Delete', async () => {
          await deleteSchedule(s, () => dialog.close());
          return false;
        }, 'danger'),
      )
    : h('span', { class: 'pill muted', title: 'You need write access to this repository' }, 'read only');

  return [
    h(
      'div',
      { class: 'page-head' },
      h(
        'div',
        {},
        h(
          'div',
          { class: 'crumbs' },
          h('a', { href: homeHref({ org: s.account }) }, s.account),
          ' / ',
          h('a', { href: `https://github.com/${s.owner}/${s.repo}/actions`, target: '_blank', rel: 'noopener' }, s.repo),
        ),
        h('h1', {}, s.workflow_name),
        h('div', { class: 'muted' }, h('code', {}, s.workflow_path), ' on ', h('code', {}, s.ref)),
        scheduleLabel(s, (t) => h('a', { class: 'stag', href: homeHref({ org: s.account, tag: t }), title: `Show the schedules tagged “${t}”` }, t)),
      ),
      actions,
    ),
    s.paused_reason && h('div', { class: 'banner warn' }, s.paused_reason),
    h(
      'div',
      { class: 'summary' },
      tile('Schedule', s.description, `${s.cron} · ${s.timezone}`),
      tile('Next run', s.enabled ? when(s.next_run_at, s.timezone) : 'paused', s.enabled && s.next_run_at ? absTime(s.next_run_at, s.timezone) : ''),
      tile('Last run', runPill(s.last_run), s.last_run ? absTime(s.last_run.dispatched_at) : ''),
    ),
    beforeAfter(github, runs),
    s.can_write && h('div', { class: 'card' }, h('h2', {}, 'Settings'), scheduleForm({ schedule: s })),
    h('h2', {}, 'Runs'),
    runs.length || github?.runs?.length ? runsTable(runs, false, github?.runs) : h('p', { class: 'muted' }, 'No runs yet.'),
  ];
}

// ---------- chains ----------
// A workflow (the trigger) and what runs when it finishes, as a tree: each
// step runs when the one above it succeeds, fails, or either way. One row each
// under the Chains filter; its window has its steps, its runs, and its
// settings. Times stay with schedules: to run one at 09:00, schedule its trigger.

const WHEN_WORDS = [
  ['success', 'succeeds'],
  ['failure', 'fails'],
  ['always', 'either way'],
];
const WHEN_LANE = { success: 'ok', failure: 'bad', always: 'either' };
const MAX_CHAIN_STEPS = 10;

/** The steps that follow step i, success first. */
function chainChildren(steps, i) {
  const order = { success: 0, failure: 1, always: 2 };
  return steps.map((st, k) => [st, k]).filter(([st, k]) => k > 0 && st.parent === i).sort((a, b) => order[a[0].when] - order[b[0].when]).map(([, k]) => k);
}

/** A chain run as a dot kind and a word. */
function chainRunState(r) {
  return (
    {
      succeeded: ['good', 'succeeded'],
      failed: ['bad', 'failed'],
      cancelled: ['muted', 'cancelled'],
      skipped: ['muted', 'skipped: the run before was still going'],
      running: ['running', 'running'],
    }[r.status] || ['queued', r.status]
  );
}

function chainDots(a) {
  const list = a.runs.slice(0, 5).reverse();
  if (!list.length) return pill('muted', 'never run');
  return h(
    'span',
    { class: 'run-dots', 'aria-label': `Last runs: ${list.map((r) => chainRunState(r)[1]).join(', ')}` },
    list.map((r) => {
      const [kind, word] = chainRunState(r);
      return h('a', { class: `run-dot ${kind}`, href: `#/chain/${a.id}`, title: `${word} · ${rel(r.started_at)}` });
    }),
  );
}

/** "When Build notes finishes (notes, main)": what starts it. */
function chainTrigger(a) {
  const t = a.steps[0];
  return t ? `When ${t.workflow_name} finishes · ${t.repo}, ${a.trigger_branch}` : '';
}

const canRunNow = (a) => a.can_write && a.steps[0]?.dispatchable !== false;

function chainGear(a) {
  return h('a', { class: 'row-icon', href: `#/chain/${a.id}`, 'aria-label': 'Chain details', title: 'This chain: its runs, and Run now, Edit, Pause and Delete' }, icon('gear', 'glyph'));
}

/** A chain on its trigger's row, like a schedule there: its name (what follows, on hover) and how it
 * last went. A click shows its flow under the list; the gear opens it. */
function chainCell(a) {
  const last = a.runs[0];
  const then = a.steps.filter((st, i) => i > 0 && st.parent === 0).map((st) => (st.when === 'failure' ? `${st.workflow_name} if it fails` : st.when === 'always' ? `${st.workflow_name} either way` : st.workflow_name));
  const more = a.steps.length - 1 - then.length;
  return h(
    'div',
    { class: 'sched-cell chain-cell', 'data-chain': a.id },
    h(
      'div',
      {},
      icon('chain', 'bullet'),
      h('span', { class: 'sched-link', title: `${a.name}: then ${then.join(', ')}${more > 0 ? ` and ${more} more` : ''}. Click to see its flow.` }, a.name),
      h('span', { class: 'sub' }, !a.enabled ? a.paused_reason || 'paused' : last ? [chainRunState(last)[1].split(':')[0], ' ', when(last.started_at)] : 'never run'),
      a.tags.length > 0 && h('span', { class: 'sched-tags' }, a.tags.map((t) => h('span', { class: 'stag' }, t))),
    ),
  );
}

/** On a workflow's row: the chains it starts, or is a step of. */
function chainNote(chainList) {
  return h(
    'span',
    { class: 'sub chain-note' },
    chainList.map(({ a, i }, k) => [k ? ', ' : '', i === 0 ? 'Starts ' : `Step ${i + 1} of `, h('a', { href: `#/chain/${a.id}`, title: `${a.name}: ${a.steps_line}` }, a.name)]),
  );
}

/** How a step of a run went: an icon kind and a word. A step the run never got to is "to come" while it runs, else "not needed" or "not run". */
function chainStepState(steps, i, runStatus) {
  const st = steps[i];
  if (st.run) {
    if (st.run.error) return ['bad', 'not started'];
    if (st.run.conclusion === 'success') return ['ok', 'succeeded'];
    if (['cancelled', 'skipped', 'neutral'].includes(st.run.conclusion)) return ['skip', st.run.conclusion];
    if (st.run.conclusion) return ['bad', st.run.conclusion.replace(/_/g, ' ')];
    if (st.run.status === 'in_progress') return ['run', 'running'];
    return ['wait', 'queued'];
  }
  const p = steps[st.parent];
  if (i > 0 && p?.run?.status === 'completed') {
    const ok = p.run.conclusion === 'success';
    const chosen = st.when === 'always' || (st.when === 'success') === ok;
    return chosen && runStatus === 'running' ? ['wait', 'to come'] : ['skip', chosen ? 'not run' : 'not needed'];
  }
  const above = i > 0 ? chainStepState(steps, st.parent, runStatus) : null;
  if (runStatus === 'running' && (!above || above[0] !== 'skip')) return ['wait', 'to come'];
  // Under a step that wasn't needed, nothing was.
  return ['skip', above?.[1] === 'not needed' ? 'not needed' : 'not run'];
}

const runsAfterClient = (when, conclusion) => when === 'always' || (when === 'success') === (conclusion === 'success');

/** The pill for a chain run: kind and word. */
function chainRunPill(r) {
  const [kind, word] = chainRunState(r);
  return [kind === 'good' ? 'good' : kind === 'bad' ? 'bad' : kind === 'running' ? 'warn' : 'muted', word.split(':')[0]];
}

/** Box size and spacing of a chain's flow, in px: the run flow's boxes, a little taller for a second line. */
const CHAIN_FLOW = { w: 156, h: 40, gx: 56, gy: 14, pad: 14 };

/**
 * The steps left to right, like the run flow: the trigger first, the path when
 * every step succeeds along the top row, and each other branch forking off below
 * the step it follows. Lines are green for "if it succeeds", red for "if it
 * fails", blue for "either way". With a run, each step shows how it went, and
 * the branches it didn't take are faded.
 */
function chainFlow(steps, runStatus = null, edit = null) {
  if (!steps.length) return h('p', { class: 'muted flow-empty' }, 'No steps.');
  // Editing, the boxes pick a step, and a (+) beside a step adds one after it: more room between them for it.
  const F = edit ? { ...CHAIN_FLOW, gx: 66, gy: 30 } : CHAIN_FLOW;
  const col = [];
  const row = [];
  let nextRow = 0;
  const place = (i, c) => {
    col[i] = c;
    const kids = chainChildren(steps, i);
    if (!kids.length) row[i] = nextRow++;
    kids.forEach((k, n) => {
      place(k, c + 1);
      if (n === 0) row[i] = row[k];
    });
  };
  place(0, 0);
  const state = (i) => (runStatus ? chainStepState(steps, i, runStatus) : ['idle', '']);
  const pos = (i) => ({ x: F.pad + col[i] * (F.w + F.gx), y: F.pad + row[i] * (F.h + F.gy) });
  const shown = steps.map((_, i) => i).filter((i) => col[i] !== undefined);
  const width = Math.max(...shown.map((i) => pos(i).x)) + F.w + F.pad + (edit ? 34 : 0);
  const height = Math.max(...shown.map((i) => pos(i).y)) + F.h + F.pad + (edit ? 8 : 0);
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'flow-lines');
  svg.setAttribute('width', width);
  svg.setAttribute('height', height);
  for (const k of shown.slice(1)) {
    const st = steps[k];
    const p = pos(st.parent);
    const q = pos(k);
    const [x1, y1, x2, y2] = [p.x + F.w, p.y + F.h / 2, q.x, q.y + F.h / 2];
    const mx = x1 + F.gx / 2;
    const off = runStatus && state(k)[0] === 'skip' && !st.run;
    const waiting = runStatus && state(k)[0] === 'wait';
    const line = document.createElementNS(NS, 'path');
    line.setAttribute('d', y1 === y2 ? `M${x1} ${y1} L${x2} ${y2}` : `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`);
    line.setAttribute('class', `${WHEN_LANE[st.when]}${off ? ' off' : ''}${waiting ? ' waiting' : ''}`);
    svg.append(line);
    // The condition, on the line where it arrives (the straight "succeeds" line needs no word).
    if (st.when !== 'success' || y1 !== y2) {
      const t = document.createElementNS(NS, 'text');
      // Under the line: a branch comes down from above, so the curve stays clear of it.
      t.setAttribute('x', x2 - 4);
      t.setAttribute('y', y1 === y2 ? y2 - 5 : y2 + 13);
      t.setAttribute('text-anchor', 'end');
      t.setAttribute('class', `${WHEN_LANE[st.when]}${off ? ' off' : ''}`);
      t.textContent = { success: 'succeeds', failure: 'fails', always: 'either way' }[st.when];
      svg.append(t);
    }
  }
  if (edit) {
    const graph = h('div', { class: 'flow-graph edit', style: `width:${width}px;height:${height}px` }, svg);
    let menu = null;
    const closeMenu = () => {
      menu?.remove();
      menu = null;
      document.removeEventListener('pointerdown', outside, true);
    };
    const outside = (ev) => !menu?.contains(ev.target) && !ev.target.closest?.('.flow-add') && closeMenu();
    for (const i of shown) {
      const st = steps[i];
      const { x, y } = pos(i);
      graph.append(
        h(
          'button',
          {
            type: 'button',
            class: `flow-job idle${st.empty ? ' empty' : ''}${i === edit.selected ? ' picked' : ''}`,
            style: `left:${x}px;top:${y}px;width:${F.w}px;height:${F.h}px`,
            title: st.empty ? 'Pick a workflow for this step' : `${st.workflow_name} · ${st.repo}: edit this step`,
            onclick: () => edit.onSelect(i),
          },
          icon(i === 0 ? 'bolt' : 'st-job', 'st'),
          h('span', { class: 'two' }, h('span', { class: 'name' }, st.empty ? 'Pick a workflow' : st.workflow_name), h('span', { class: 'sub' }, st.empty ? (i === 0 ? 'the trigger' : '') : st.repo)),
        ),
      );
      const free = edit.free(i);
      if (!free.length) continue;
      // Right of the step: level with it if nothing follows it yet, else just under its line out.
      const leaf = !chainChildren(steps, i).length;
      const px = x + F.w + 9;
      const py = leaf ? y + F.h / 2 - 10 : y + F.h / 2 + 8;
      graph.append(
        h('button', {
          type: 'button',
          class: 'flow-add',
          style: `left:${px}px;top:${py}px`,
          title: 'Add a step after this one',
          'aria-label': 'Add a step after this one',
          onclick: () => {
            closeMenu();
            menu = h(
              'div',
              { class: 'add-menu', style: `left:${px}px;top:${py + 24}px` },
              h('span', { class: 'sub' }, 'Runs when this step'),
              free.map((w) => h('button', { type: 'button', class: `add-lane ${WHEN_LANE[w]}`, onclick: () => (closeMenu(), edit.onAdd(i, w)) }, { success: 'succeeds', failure: 'fails', always: 'either way' }[w])),
            );
            graph.append(menu);
            document.addEventListener('pointerdown', outside, true);
          },
        }, icon('plus', 'glyph')),
      );
    }
    return graph;
  }
  const boxes = shown.map((i) => {
    const st = steps[i];
    const { x, y } = pos(i);
    const [kind, word] = state(i);
    const time = st.run?.started_at ? spanOf(st.run.started_at, st.run.completed_at, st.run.status) : '';
    const file = (st.workflow_path || '').split('/').pop();
    const href = st.run?.html_url || (st.owner && file ? `https://github.com/${st.owner}/${st.repo}/actions/workflows/${file}` : null);
    return h(
      href ? 'a' : 'div',
      {
        class: `flow-job ${kind}`,
        href,
        target: href ? '_blank' : null,
        rel: 'noopener',
        style: `left:${x}px;top:${y}px;width:${F.w}px;height:${F.h}px`,
        title: [st.workflow_name, `${st.owner ? st.owner + '/' : ''}${st.repo}${st.ref ? ' · ' + st.ref : ''}`, st.run?.error || word, i === 0 ? 'the trigger' : ''].filter(Boolean).join('\n'),
      },
      icon(kind === 'idle' ? (i === 0 ? 'bolt' : 'st-job') : `st-${kind}`, 'st'),
      // The repo, then how long it took (or how it went, if it never ran).
      h('span', { class: 'two' }, h('span', { class: 'name' }, st.workflow_name), h('span', { class: 'sub' }, [st.repo, time || (runStatus && word !== 'succeeded' ? word : '')].filter(Boolean).join(' · '))),
    );
  });
  return h('div', { class: 'flow-graph', style: `width:${width}px;height:${height}px` }, svg, boxes);
}

/** The steps a run went through, in order, and the one it's about to start. */
function runPath(steps) {
  const out = [];
  let cur = 0;
  while (cur >= 0 && steps[cur]) {
    out.push(cur);
    const r = steps[cur].run;
    if (!r || r.status !== 'completed' || r.conclusion === 'cancelled') break;
    cur = chainChildren(steps, cur).find((k) => runsAfterClient(steps[k].when, r.conclusion)) ?? -1;
  }
  return out;
}

/** The runs, one line each: how it went, when, how it started, and the path it took. */
function chainRuns(a) {
  if (!a.runs.length) return h('p', { class: 'muted' }, a.steps[0] ? `No runs yet. It starts the next time ${a.steps[0].workflow_name} finishes on ${a.trigger_branch}.` : 'No runs yet.');
  return h(
    'div',
    { class: 'chain-runs' },
    a.runs.map((r) => {
      const by = r.kind === 'manual' ? `Run now${r.started_by ? ` by ${r.started_by}` : ''}` : `${r.steps[0]?.workflow_name || 'The trigger'} finished`;
      const path = runPath(r.steps);
      return h(
        'div',
        { class: 'chain-run' },
        pill(...chainRunPill(r)),
        h('span', { class: 'chain-run-when', title: absTime(r.started_at) }, when(r.started_at)),
        r.status === 'skipped'
          ? h('span', { class: 'sub' }, `${by}, but the run before was still going`)
          : h(
              'span',
              { class: 'chain-path' },
              path.map((i, n) => {
                const st = r.steps[i];
                const [kind, word] = chainStepState(r.steps, i, r.status);
                const name = st.run?.html_url ? h('a', { href: st.run.html_url, target: '_blank', rel: 'noopener', title: `${st.repo} · ${word}` }, st.workflow_name) : h('span', { title: `${st.repo} · ${word}` }, st.workflow_name);
                return [n > 0 && h('span', { class: `chain-arrow ${WHEN_LANE[st.when]}` }, st.when === 'success' ? '→' : `→ ${st.when === 'failure' ? 'fails' : 'either way'} →`), h('span', { class: `chain-step-run ${kind}` }, icon(`st-${kind}`, 'st'), name)];
              }),
            ),
        h('span', { class: 'sub chain-run-by' }, r.status === 'skipped' ? '' : [by, r.completed_at && r.completed_at - r.started_at >= 1000 ? `took ${spanOf(r.started_at, r.completed_at, 'completed')}` : ''].filter(Boolean).join(' · ')),
        r.error && h('div', { class: `sub chain-run-err${r.status === 'cancelled' ? '' : ' bad-text'}` }, r.error),
      );
    }),
  );
}

async function fillChainModal(dialog, id) {
  const body = dialog.querySelector('.modal-body');
  const [{ chain: a }] = await Promise.all([api(`/chains/${id}`), loadRepos()]);
  if (!dialog.isConnected) return;
  if (modalState?.dialog === dialog) {
    modalState.refresh = async () => {
      const top = dialog.scrollTop;
      await fillChainModal(dialog, id);
      dialog.scrollTop = top;
    };
  }
  const runsBox = h('div', {}, chainRuns(a));
  body.replaceChildren(...chainView(a, dialog, runsBox).filter((x) => x != null && x !== false));
  // While a run is going, its steps are read again every few seconds (only the runs: the settings keep what's typed).
  const poll = async () => {
    if (!dialog.isConnected || !dialog.open) return;
    try {
      const { chain: fresh } = await api(`/chains/${id}`);
      if (!dialog.isConnected) return;
      runsBox.replaceChildren(chainRuns(fresh));
      if (fresh.runs.some((r) => r.status === 'running')) dialog._poll = setTimeout(poll, 8000);
      else state.home?.reloadSchedules().catch(() => {});
    } catch {
      // try again on the next change
    }
  };
  clearTimeout(dialog._poll);
  if (a.runs.some((r) => r.status === 'running')) dialog._poll = setTimeout(poll, 8000);
}

function chainView(a, dialog, runsBox) {
  const act = (label, fn, cls = '', title = null) =>
    h('button', {
      class: `btn ${cls}`,
      type: 'button',
      title,
      onclick: async (ev) => {
        const btn = ev.currentTarget;
        btn.disabled = true;
        try {
          if ((await fn()) !== false) scheduleChanged();
        } catch (e) {
          toast(e.message, 'bad');
        } finally {
          btn.disabled = false;
        }
      },
    }, label);
  const trig = a.steps[0];
  const going = a.runs.some((r) => r.status === 'running');
  const actions = a.can_write
    ? h(
        'div',
        { class: 'actions' },
        // While a run is going, it can be cancelled (a new one couldn't start anyway).
        going &&
          act('Cancel run', async () => {
            const answer = await ask({
              title: 'Cancel this run?',
              body: [h('p', {}, h('strong', {}, a.name)), h('p', { class: 'muted' }, 'No more of its steps start. A step already running on GitHub runs to its end.')],
              buttons: [{ key: 'cancel', label: 'Cancel run', cls: 'danger' }],
              dismiss: 'Keep it going',
            });
            if (answer !== 'cancel') return false;
            await api(`/chains/${a.id}/cancel`, { method: 'POST' });
            toast('Run cancelled');
          }, 'danger', 'Stop this run: no more of its steps start'),
        !going &&
          canRunNow(a) &&
          act('Run now', async () => {
            await api(`/chains/${a.id}/run`, { method: 'POST' });
            toast(`Started ${a.name}`);
            for (const id of a.repo_ids) {
              const repo = state.repos?.find((r) => r.id === id);
              if (repo) expectRun(repo);
            }
          }, '', `Exectly starts ${trig?.workflow_name}, and the rest follows`),
        h('a', { class: 'btn', href: `#/chain/${a.id}/edit` }, 'Edit'),
        act(a.enabled ? 'Pause' : 'Resume', async () => {
          await api(`/chains/${a.id}`, { method: 'PATCH', body: { enabled: !a.enabled } });
          toast(a.enabled ? 'Paused' : 'Resumed');
        }),
        act('Delete', async () => {
          await deleteChain(a, () => dialog.close());
          return false;
        }, 'danger'),
      )
    : h('span', { class: 'pill muted', title: 'You need write access to every repository it runs in' }, 'read only');
  const done = a.runs.filter((r) => r.status !== 'skipped' && r.status !== 'running');
  const last = a.runs.find((r) => r.status !== 'skipped');
  const lastKind = last ? chainRunState(last)[0] : null;
  return [
    h(
      'div',
      { class: 'page-head' },
      h(
        'div',
        {},
        h('div', { class: 'crumbs' }, h('a', { href: homeHref({ org: a.account, show: 'chained' }) }, a.account), ' / chains'),
        h('h1', {}, a.name),
        h('div', { class: 'muted' }, a.steps_line),
        a.tags.length > 0 && h('span', { class: 'sched-tags' }, a.tags.map((t) => h('span', { class: 'stag' }, t))),
      ),
      actions,
    ),
    !a.enabled && h('div', { class: 'banner warn' }, a.paused_reason || `Paused: ${trig?.workflow_name} finishing doesn’t start it until you resume it.`),
    h(
      'div',
      { class: 'summary' },
      tile('Starts', trig ? `When ${trig.workflow_name} finishes` : '—', trig ? `${trig.owner}/${trig.repo} · on ${a.trigger_branch}${canRunNow(a) ? ' · or Run now' : ''}` : ''),
      tile('Last run', last ? pill(lastKind === 'good' ? 'good' : lastKind === 'bad' ? 'bad' : lastKind === 'running' ? 'warn' : 'muted', chainRunState(last)[1]) : 'never', last ? absTime(last.started_at) : ''),
      tile('Succeeded', done.length ? `${done.filter((r) => r.status === 'succeeded').length} of ${done.length}` : '—', done.length ? 'of its latest runs' : 'no finished runs yet'),
    ),
    h('h2', {}, 'Runs'),
    runsBox,
  ];
}

async function fillNewChainModal(dialog, params) {
  const body = dialog.querySelector('.modal-body');
  await loadRepos();
  if (!dialog.isConnected) return;
  const repo = Number(params.get('repo')) ? state.repos.find((r) => r.id === Number(params.get('repo'))) : null;
  const account = repo ? accountOf(repo)?.login : params.get('account') || state.home?.sel.org;
  dialog.classList.add('chain-modal');
  body.replaceChildren(chainForm({ account, prefill: { repoId: repo?.id || null, workflowId: Number(params.get('workflow')) || null }, onCancel: () => dialog.close() }));
}

async function fillEditChainModal(dialog, id) {
  const body = dialog.querySelector('.modal-body');
  const [{ chain }] = await Promise.all([api(`/chains/${id}`), loadRepos()]);
  if (!dialog.isConnected) return;
  if (!chain.can_write) return body.replaceChildren(h('div', { class: 'banner warn' }, 'You need write access to every repository it runs in to edit it.'));
  dialog.classList.add('chain-modal');
  body.replaceChildren(chainForm({ chain, onCancel: () => (location.hash = `#/chain/${id}`) }));
}

/** Every workflow of a repo, as the workflows list has them (read once if the list hasn't yet). */
async function repoWorkflowsFor(repo) {
  const have = state.actions.get(repo.id)?.data?.workflows;
  if (have) return have;
  return (await fetchActions(repo)).workflows;
}

/**
 * Picks a step's workflow from every workflow of the account's repos that this
 * person can push to: a search, the repos as groups, and first the workflows
 * with the same file as the step before, in the other repos.
 */
function workflowPicker({ repos, sameAs, usedAt, onPick, trigger = () => false }) {
  let picked = null; // { repo, w }
  const label = h('span', { class: 'ph' }, 'Pick a workflow…');
  const button = h('button', { type: 'button', class: 'wf-combo', 'aria-haspopup': 'listbox' }, label, icon('back', 'glyph chev'));
  const search = h('input', { type: 'search', placeholder: 'Search workflows', 'aria-label': 'Search workflows', autocomplete: 'off', spellcheck: 'false' });
  const list = h('div', { class: 'wf-options', role: 'listbox' });
  const panel = h('div', { class: 'wf-panel', hidden: true }, search, list);
  const box = h('div', { class: 'wf-picker' }, button, panel);
  const loaded = new Map(); // repo id → workflows, or an Error
  let loading = false;

  const load = async () => {
    if (loading) return;
    loading = true;
    const todo = repos().filter((r) => !loaded.has(r.id));
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const r = todo[i++];
        try {
          loaded.set(r.id, await repoWorkflowsFor(r));
        } catch (e) {
          loaded.set(r.id, e);
        }
        if (!panel.hidden) draw();
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    loading = false;
    if (!panel.hidden) draw();
  };

  const option = (r, w, showRepo) => {
    const file = w.path.replace('.github/workflows/', '');
    // The trigger starts the chain by finishing, so it needs no workflow_dispatch (only Run now does).
    const off = w.state !== 'active' || (!w.dispatchable && !trigger());
    const used = usedAt(r.id, w.id);
    return h(
      'div',
      {
        class: `wf-option${off ? ' off' : ''}`,
        role: 'option',
        title: off ? (w.state !== 'active' ? `This workflow is ${w.state.replace(/_/g, ' ')}` : 'It needs a workflow_dispatch trigger first: Run now or Schedule on its row offers to add it') : `${w.name} · ${r.full_name} · ${file}`,
        onclick: () => !off && pick(r, w),
      },
      h('div', {}, h('div', {}, w.name), h('div', { class: 'sub' }, showRepo ? `${r.full_name} · ${file}` : file)),
      off ? h('span', { class: 'badge' }, w.state !== 'active' ? w.state.replace(/_/g, ' ') : 'no workflow_dispatch') : used ? h('span', { class: 'badge' }, used) : !w.dispatchable && h('span', { class: 'badge', title: 'It starts the chain when it finishes; Run now can’t start it' }, 'no Run now'),
    );
  };

  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const matches = (r, w) => !q || `${w.name} ${w.path} ${r.full_name}`.toLowerCase().includes(q);
    const out = [];
    const prev = sameAs();
    if (prev && !q) {
      const file = prev.path.split('/').pop();
      const same = repos().flatMap((r) => (loaded.get(r.id) instanceof Array ? loaded.get(r.id) : []).filter((w) => w.path.split('/').pop() === file && !(r.id === prev.repoId && w.id === prev.workflowId)).map((w) => [r, w]));
      if (same.length) out.push(h('div', { class: 'wf-group' }, 'Same file as the step above, in other repositories'), ...same.map(([r, w]) => option(r, w, true)));
    }
    for (const r of [...repos()].sort((a, b) => a.name.localeCompare(b.name))) {
      const ws = loaded.get(r.id);
      if (ws instanceof Error) {
        if (!q) out.push(h('div', { class: 'wf-group' }, r.full_name), h('div', { class: 'wf-option off' }, h('span', { class: 'sub' }, `Could not read its workflows: ${ws.message}`)));
        continue;
      }
      if (!ws) continue;
      const shown = ws.filter((w) => matches(r, w));
      if (shown.length) out.push(h('div', { class: 'wf-group' }, r.full_name), ...shown.map((w) => option(r, w, false)));
    }
    const pending = repos().filter((r) => !loaded.has(r.id)).length;
    if (pending) out.push(h('div', { class: 'wf-option off' }, h('span', { class: 'sub' }, `Reading ${pending} more ${pending === 1 ? 'repository' : 'repositories'}…`)));
    else if (!out.length) out.push(h('div', { class: 'wf-option off' }, h('span', { class: 'sub' }, q ? 'No workflow matches.' : 'No repositories you can push to here.')));
    list.replaceChildren(...out);
  };

  const outside = (ev) => !box.contains(ev.target) && close();
  // In a box that scrolls (a chain's step), the list floats over the page, below the field or above it, wherever there's more room.
  const scroller = () => box.closest('.chain-modal .chain-step');
  const onScroll = (ev) => ev.target === scroller() && close();
  const place = () => {
    const r = button.getBoundingClientRect();
    const below = innerHeight - r.bottom - 12;
    const above = r.top - 12;
    const down = below >= 330 || below >= above;
    panel.classList.add('floating');
    Object.assign(panel.style, { left: `${r.left}px`, width: `${r.width}px`, top: down ? `${r.bottom + 4}px` : 'auto', bottom: down ? 'auto' : `${innerHeight - r.top + 4}px` });
    list.style.maxHeight = `${Math.max(120, Math.min(288, (down ? below : above) - 50))}px`;
  };
  const open = () => {
    panel.hidden = false;
    box.classList.add('open');
    draw();
    load();
    if (scroller()) {
      place();
      document.addEventListener('scroll', onScroll, true);
    }
    search.focus();
    document.addEventListener('pointerdown', outside, true);
  };
  const close = () => {
    panel.hidden = true;
    box.classList.remove('open');
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('scroll', onScroll, true);
  };
  const pick = (r, w) => {
    picked = { repo: r, w };
    label.className = '';
    label.replaceChildren(w.name, h('span', { class: 'sub' }, ` · ${r.full_name}`));
    close();
    onPick(r, w);
  };
  button.addEventListener('click', () => (panel.hidden ? open() : close()));
  search.addEventListener('input', draw);
  search.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      close();
      button.focus();
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      list.querySelector('.wf-option:not(.off)')?.click();
    }
  });
  return {
    box,
    get value() {
      return picked;
    },
    /** Show a workflow as picked, reading its repo's workflows first. */
    async set(repoId, workflowId) {
      const r = repos().find((x) => x.id === repoId);
      if (!r) return false;
      try {
        const ws = loaded.get(r.id) instanceof Array ? loaded.get(r.id) : await repoWorkflowsFor(r);
        loaded.set(r.id, ws);
        const w = ws.find((x) => x.id === workflowId);
        if (!w) return false;
        pick(r, w);
        return true;
      } catch {
        return false;
      }
    },
    reset() {
      picked = null;
      loaded.clear();
      label.className = 'ph';
      label.replaceChildren('Pick a workflow…');
    },
  };
}

/**
 * The chain's form, filling its modal without scrolling: the name and tags on
 * top, then the flow (scaled down to fit) and the picked step's editor (its
 * workflow, branch, inputs, and when it runs), half the room each. Clicking
 * a box picks the step to edit; a (+) beside one adds a step after it. Steps
 * are sent as a list, each after the one it follows, naming it.
 */
function chainForm({ chain, account, prefill = {}, onCancel } = {}) {
  const editing = Boolean(chain);
  const errorBox = h('span', { class: 'form-error', role: 'alert' });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, editing ? 'Save' : 'Create chain');
  const writable = (state.repos || []).filter((r) => r.can_write);
  const accounts = state.me.accounts.filter((a) => writable.some((r) => r.account_id === a.id));
  let accountId = editing ? chain.account_id : (accounts.find((a) => a.login === account) || accounts[0])?.id;
  const accountSel = h('select', {}, accounts.map((a) => h('option', { value: a.id, selected: a.id === accountId }, a.login)));
  const reposOfAccount = () => writable.filter((r) => r.account_id === accountId);
  const nameInput = h('input', { type: 'text', value: chain?.name ?? '', required: true, maxlength: 80, placeholder: 'Release chain' });

  const graphBox = h('div', { class: 'chain-edit-graph' });
  const editorBox = h('div', { class: 'chain-editor' });
  let root = null;
  let selected = null;
  const order = { success: 0, failure: 1, always: 2 };
  /** The steps in the order they're sent: each one after the one it follows. */
  const all = () => {
    const out = [];
    const walk = (n) => {
      out.push(n);
      for (const c of [...n.kids].sort((x, y) => order[x.when] - order[y.when])) walk(c);
    };
    if (root) walk(root);
    return out;
  };
  /** What can still follow a step: one next step per result, or one either way. */
  const freeAfter = (n) => {
    const taken = n.kids.map((k) => k.when);
    if (taken.includes('always')) return [];
    return taken.length ? ['success', 'failure'].filter((w) => !taken.includes(w)) : ['success', 'failure', 'always'];
  };
  const draw = () => {
    const list = all();
    const steps = list.map((n) => {
      const v = n.picker.value;
      return { workflow_name: v?.w.name || '', repo: v?.repo.name || '', empty: !v, parent: n.parent ? list.indexOf(n.parent) : null, when: n.when };
    });
    graphBox.replaceChildren(
      chainFlow(steps, null, {
        selected: list.indexOf(selected),
        onSelect: (i) => select(list[i]),
        free: (i) => (list.length >= MAX_CHAIN_STEPS ? [] : freeAfter(list[i])),
        onAdd: (i, when) => {
          const kid = makeNode({}, list[i], when);
          list[i].kids.push(kid);
          select(kid);
          kid.picker.box.querySelector('.wf-combo').click();
        },
      }),
    );
    fit();
    list.forEach((n, i) => n.number(i));
    if (selected) selected.drawSeg();
    editorBox.replaceChildren(selected ? selected.card : '');
  };
  const select = (n) => {
    selected = n;
    draw();
  };
  /** The flow never scrolls: bigger than its half of the modal, it's drawn smaller. */
  let fitSize = '';
  const fit = () => {
    const g = graphBox.firstElementChild;
    if (!g || !graphBox.isConnected) return;
    fitSize = `${graphBox.clientWidth}x${graphBox.clientHeight}`;
    const k = Math.min(1, (graphBox.clientWidth - 2) / g.offsetWidth, (graphBox.clientHeight - 2) / g.offsetHeight);
    g.style.transformOrigin = '0 0';
    g.style.transform = k < 1 ? `scale(${k})` : '';
  };
  new ResizeObserver(() => requestAnimationFrame(() => `${graphBox.clientWidth}x${graphBox.clientHeight}` !== fitSize && fit())).observe(graphBox);

  const makeNode = (init = {}, parent = null, when = 'success') => {
    const n = { parent, when, kids: [] };
    const isTrigger = () => n.parent === null;
    const no = h('span', { class: 'step-no' });
    const seg = h('span', { class: 'seg', role: 'group', 'aria-label': 'Runs when the step before it' });
    n.drawSeg = () => {
      const taken = n.parent ? n.parent.kids.filter((k) => k !== n).map((k) => k.when) : [];
      seg.replaceChildren(
        ...WHEN_WORDS.map(([k, word]) => {
          // A step has one next step per result: one for success and one for failure, or one either way.
          const clash = taken.includes(k) || taken.includes('always') || (k === 'always' && taken.length > 0);
          return h('button', { type: 'button', 'data-k': k, class: k === n.when ? 'on' : '', disabled: clash && k !== n.when, title: clash ? 'Another step already follows this result' : null, onclick: () => ((n.when = k), draw()) }, word);
        }),
      );
    };
    const remove = h('button', { type: 'button', class: 'btn ghost small danger', onclick: () => {
      if (n.kids.length && !confirm('Remove this step and the steps after it?')) return;
      n.parent.kids.splice(n.parent.kids.indexOf(n), 1);
      select(n.parent);
    } }, icon('trash', 'glyph'), 'Remove step');
    const ref = branchPicker(null);
    const refHint = h('small');
    const inputsBox = h('div');
    const branchField = h('label', { class: 'field step-branch', hidden: true }, h('span', {}, 'Branch'), ref, refHint);
    // The trigger only: whether runs of code from another repo (pull requests from forks) start the chain too.
    n.outsideBox = !parent && h('input', { type: 'checkbox', role: 'switch', checked: !!chain?.trigger_outside });
    const outsideField =
      n.outsideBox &&
      h('label', { class: 'check step-outside', hidden: true }, n.outsideBox, 'Also run when triggered from outside its repo',
        infoTip('For example, pull requests from forks. Off, only runs from this repo start the chain.'));
    const details = h('div', { class: 'step-details', hidden: true }, inputsBox);
    const picker = workflowPicker({
      repos: reposOfAccount,
      trigger: isTrigger,
      sameAs: () => {
        const above = n.parent?.picker.value;
        return above ? { path: above.w.path, repoId: above.repo.id, workflowId: above.w.id } : null;
      },
      usedAt: (repoId, workflowId) => {
        const k = all().findIndex((x) => x !== n && x.picker.value?.repo.id === repoId && x.picker.value?.w.id === workflowId);
        return k < 0 ? null : k === 0 ? 'trigger' : `step ${k + 1}`;
      },
      onPick: (repo, w) => {
        ref.load(repo.id, n.pendingRef ?? '');
        n.pendingRef = null;
        refHint.textContent = isTrigger() ? 'Its runs on this branch start the chain' + (w.dispatchable ? ', and Run now starts it here.' : '.') : '';
        const entries = Object.entries(w.inputs || {});
        inputsBox.replaceChildren(
          !w.dispatchable
            ? h('p', { class: 'hint' }, 'It has no workflow_dispatch trigger, so Run now can’t start it: the chain starts only when it finishes.')
            : entries.length
              ? h('fieldset', {}, h('legend', {}, isTrigger() ? 'Inputs, for Run now' : 'Inputs'), entries.map(([name, spec]) => inputField(name, spec, n.pendingInputs?.[name])))
              : h('p', { class: 'hint' }, 'This workflow takes no inputs.'),
        );
        n.pendingInputs = null;
        details.hidden = false;
        branchField.hidden = false;
        if (outsideField) outsideField.hidden = false;
        if (root) draw(); // the box shows its name
      },
    });
    n.picker = picker;
    const head = h(
      'div',
      { class: 'chain-step-head' },
      no,
      parent ? h('span', { class: 'step-cond' }, h('span', { class: 'sub' }, 'runs when the step before it'), seg) : h('span', { class: 'sub' }, 'the chain starts when it finishes'),
      parent && h('span', { class: 'step-tools' }, remove),
    );
    n.card = h('div', { class: 'chain-step' }, head, h('div', { class: 'step-main' }, h('div', { class: 'field' }, h('span', {}, 'Workflow'), picker.box), branchField), outsideField, details);
    n.number = (i) => (no.textContent = i === 0 ? 'Trigger' : `Step ${i + 1}`);
    n.value = () => {
      const v = picker.value;
      return v && { repo_id: v.repo.id, workflow_id: v.w.id, ref: ref.value, inputs: v.w.dispatchable ? collectInputs(inputsBox) : {}, when: n.when };
    };
    n.reset = () => {
      picker.reset();
      details.hidden = true;
      branchField.hidden = true;
      if (outsideField) outsideField.hidden = true;
      inputsBox.replaceChildren();
    };
    if (init.repo_id) {
      n.pendingRef = init.ref && init.ref !== state.repos.find((r) => r.id === init.repo_id)?.default_branch ? init.ref : '';
      n.pendingInputs = init.inputs || {};
      picker.set(init.repo_id, init.workflow_id).then((ok) => {
        if (!ok && editing) {
          details.replaceChildren(h('div', { class: 'banner warn' }, `${init.workflow_name} in ${init.owner}/${init.repo} can’t be found any more: pick it again or remove this step.`));
          details.hidden = false;
        }
      });
    }
    return n;
  };

  const tags = tagsField(chain?.tags || [], () => accountId);
  const enabledBox = h('input', { type: 'checkbox', role: 'switch', checked: true });

  accountSel.addEventListener('change', () => {
    accountId = Number(accountSel.value);
    for (const n of all()) n.reset();
    draw();
  });

  const form = h(
    'form',
    {
      class: 'chain-form',
      onsubmit: async (ev) => {
        ev.preventDefault();
        errorBox.textContent = '';
        const nodes = all();
        const missing = nodes.find((n) => !n.value());
        if (missing) {
          select(missing);
          errorBox.textContent = missing === root ? 'Pick the trigger workflow.' : `Pick a workflow for step ${nodes.indexOf(missing) + 1}.`;
          return;
        }
        // A required input left empty in a step that isn't shown: show it, so the browser can point at it.
        const invalid = nodes.find((n) => n.card.querySelector(':invalid'));
        if (invalid && invalid !== selected) {
          select(invalid);
          return form.reportValidity();
        }
        const steps = nodes.map((n) => ({ ...n.value(), parent: n.parent ? nodes.indexOf(n.parent) : null }));
        submit.disabled = true;
        const body = { name: nameInput.value, steps, tags: tags.value(), trigger_outside: root.outsideBox.checked };
        try {
          if (editing) {
            await api(`/chains/${chain.id}`, { method: 'PATCH', body });
            toast('Saved');
            scheduleChanged();
            location.hash = `#/chain/${chain.id}`;
          } else {
            const { chain: created } = await api('/chains', { method: 'POST', body: { ...body, account_id: accountId, enabled: enabledBox.checked } });
            toast('Chain created');
            scheduleChanged();
            location.hash = `#/chain/${created.id}`;
          }
        } catch (e) {
          errorBox.textContent = e.message;
        } finally {
          submit.disabled = false;
        }
      },
    },
    h(
      'div',
      { class: 'page-head chain-form-head' },
      h('h1', {}, editing ? `Edit ${chain.name}` : 'New chain'),
      h('div', { class: 'actions' }, errorBox, !editing && h('label', { class: 'check' }, enabledBox, 'Enabled'), onCancel && h('button', { class: 'btn ghost', type: 'button', onclick: onCancel }, 'Cancel'), submit),
    ),
    h(
      'div',
      { class: `chain-top${editing ? '' : ' three'}` },
      h('label', { class: 'field' }, h('span', {}, 'Name'), nameInput),
      !editing && h('label', { class: 'field' }, h('span', {}, 'Organization'), accountSel),
      h('div', { class: 'field' }, h('span', {}, 'Tags'), tags.box),
    ),
    graphBox,
    editorBox,
  );

  if (editing && chain.steps.length) {
    const nodes = [];
    chain.steps.forEach((st, i) => {
      const parent = i === 0 ? null : nodes[st.parent];
      const n = makeNode(st, parent, i === 0 ? 'success' : st.when);
      nodes.push(n);
      if (parent) parent.kids.push(n);
    });
    root = nodes[0];
  } else {
    root = makeNode(prefill.repoId && prefill.workflowId ? { repo_id: prefill.repoId, workflow_id: prefill.workflowId } : {});
  }
  select(root);
  return form;
}

boot();
