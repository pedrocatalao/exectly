'use strict';

// Exectly UI: plain DOM, no build step. Routes live in the hash:
//   #/            overview: what's next, running and recent   #/a/<login>  the same, one organization
//   #/workflows   every workflow, each row naming its repo     (?account=<login> for one organization)
//   #/new         new schedule                                 #/s/<id>     one schedule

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
    history.replaceState(null, '', path === '/' ? '/' : '#' + path);
  }
  if (!state.me) return renderSignedOut();
  const seq = ++renderSeq;
  // A quiet redraw keeps the page as it is until the new one has its data.
  quietSeq = opts?.quiet ? seq : 0;
  let m;
  const run = (p) => p.catch((e) => seq === renderSeq && e.message !== 'Signed out' && showError(e));
  if (path === '/new') return run(renderNew(seq, params));
  if (path === '/workflows') return run(renderWorkflows(seq, params.get('account'), params.get('show')));
  if ((m = /^\/s\/(\d+)$/.exec(path))) return run(renderSchedule(seq, Number(m[1])));
  if ((m = /^\/a\/([^/]+)$/.exec(path))) return run(renderOverview(seq, decodeURIComponent(m[1]), params.get('status')));
  return run(renderOverview(seq, null, params.get('status')));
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
// Where the person was before this page (filters included), for Cancel to go back to.
window.addEventListener('hashchange', (e) => {
  state.from = new URL(e.oldURL).hash || '#/';
  route();
});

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
  overview: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  workflows: '<rect x="3.5" y="4" width="7" height="6" rx="1.5"/><rect x="13.5" y="14" width="7" height="6" rx="1.5"/><path d="M7 10v3a3 3 0 0 0 3 3h3.5"/>',
  all: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>',
  // Workflow row buttons.
  run: '<path d="M8.5 5.5v13l10-6.5z"/>',
  power: '<path d="M12 3.5v8"/><path d="M7.05 6.8a7 7 0 1 0 9.9 0"/>',
  schedule: '<circle cx="12" cy="13.5" r="7"/><path d="M12 13.5v-3.5"/><path d="M10 3h4"/><path d="M12 3v3.5"/><path d="M18.2 7.3l1.3-1.3"/>',
  // A bolt: make GitHub's late cron run on time.
  move: '<path d="M13 3v7h6l-8 11v-7H5l8-11z"/>',
  trash: '<path d="M4.5 7h15"/><path d="M9.5 7V4.5h5V7"/><path d="M6.5 7l1 12.5h9l1-12.5"/><path d="M10 11v5"/><path d="M14 11v5"/>',
};
function icon(name, cls = 'nav-icon') {
  const el = h('span', { class: cls, 'aria-hidden': 'true' });
  el.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
  return el;
}

const SECTIONS = [
  ['overview', 'Overview'],
  ['workflows', 'Workflows'],
];

/** Link to a section, for all organizations (login null) or one. */
function sectionHref(section, login) {
  if (section === 'overview') return login ? `#/a/${encodeURIComponent(login)}` : '#/';
  return `#/${section}` + (login ? `?account=${encodeURIComponent(login)}` : '');
}

/** Page frame. `where` is { login, section }; a bare string or null means a page under Workflows. */
function shell(where, ...content) {
  const { login: activeLogin = null, section = 'workflows' } = where && typeof where === 'object' ? where : { login: where };
  const quiet = quietSeq === renderSeq && app.querySelector('main');
  if (quiet && content.length === 1 && content[0]?.classList?.contains('loading')) return;
  const me = state.me;
  const scrollY = window.scrollY;
  app.replaceChildren(
    h(
      'header',
      { class: 'top' },
      h('a', { class: 'brand', href: '#/' }, logo(), 'Exectly.at'),
      h('div', { class: 'spacer' }),
      h(
        'a',
        { class: 'user', href: `https://github.com/${me.user.login}`, target: '_blank', rel: 'noopener' },
        avatar(me.user.avatar_url),
        h('span', {}, me.user.login),
      ),
      h('form', { method: 'post', action: '/auth/logout', onsubmit: forgetActions }, h('button', { class: 'btn ghost small' }, 'Sign out')),
    ),
    h(
      'div',
      { class: 'layout' },
      h(
        'nav',
        { class: 'side', 'aria-label': 'Navigation' },
        SECTIONS.map(([key, label]) =>
          h('a', { href: sectionHref(key, activeLogin), class: section === key ? 'active' : '' }, icon(key), label),
        ),
        h('div', { class: 'side-title' }, 'Organizations'),
        h('a', { href: sectionHref(section, null), class: activeLogin === null ? 'current' : '' }, icon('all'), 'All'),
        me.accounts.map((a) =>
          h(
            'a',
            { href: sectionHref(section, a.login), class: activeLogin === a.login ? 'current' : '', title: a.type },
            avatar(a.avatar_url),
            a.login,
          ),
        ),
        h('a', { class: 'add', href: me.install_url, target: '_blank', rel: 'noopener' }, '+ Add organization'),
      ),
      h('main', {}, permissionBanners(activeLogin), content),
    ),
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

// ---------- overview ----------

/**
 * What's happening: the numbers, the next runs due, what's running now, and
 * everything that ran lately (from GitHub, with Exectly's own delay where
 * Exectly started it).
 */
async function renderOverview(seq, login, status, force = false) {
  status = status || 'all';
  const where = { login, section: 'overview' };
  const acct = login ? state.me.accounts.find((a) => a.login === login) : null;
  if (login && !acct) return void (location.hash = '#/');
  if (!state.me.accounts.length) return shell(where, onboarding());
  shell(where, h('div', { class: 'loading' }, 'Loading…'));
  const q = acct ? `account_id=${acct.id}` : '';
  const [{ schedules }, stats, { runs: ours }] = await Promise.all([
    api('/schedules' + (q ? '?' + q : '')),
    api('/stats' + (q ? '?' + q : '')),
    api('/runs?limit=100' + (q ? '&' + q : '')),
    loadRepos(),
  ]);
  if (seq !== renderSeq) return;
  const tiles = statTiles(stats);
  // GitHub's own cron figures need GitHub, so they come after the page is up.
  api('/stats/github' + (q ? '?' + q : '')).then(({ github }) => seq === renderSeq && githubTurns(tiles, github), () => {});
  const { repos: allRepos } = reposFor(login);
  let filters = applyRepoFilters(allRepos);
  let repos = filters.shown;

  // Exectly's record of each run it started, by GitHub run id: that's where the delay is.
  const ourRun = new Map(ours.filter((r) => r.workflow_run_id).map((r) => [r.workflow_run_id, r]));
  // Dispatches GitHub refused never became GitHub runs; they're listed from Exectly's side.
  const refused = ours.filter((r) => r.error);

  const running = h('div', {}, h('div', { class: 'loading small' }, 'Loading…'));
  const banner = h('div', {});
  const tbody = h('tbody', {});
  const table = activityTable(tbody);
  const activity = h('div', {}, h('div', { class: 'loading' }, 'Loading runs…'));
  const progress = progressMeter();
  const filterHref = (k) => sectionHref('overview', login) + (k !== 'all' ? `?status=${k}` : '');
  const refresh = h('button', { class: 'btn', type: 'button', onclick: () => renderOverview(++renderSeq, login, status, true) }, 'Refresh');

  // The filters only change which rows show: nothing is loaded again (but a
  // repository shown for the first time), and the rows animate in and out.
  const statusChips = RUN_FILTERS.map(([k, label]) =>
    h('a', { class: `chip${k === status ? ' on' : ''}`, href: filterHref(k), 'data-status': k, onclick: (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return;
      ev.preventDefault();
      if (k === status) return;
      status = k;
      history.replaceState(null, '', filterHref(k));
      for (const c of statusChips) c.classList.toggle('on', c.dataset.status === k);
      draw(true);
    } }, label),
  );
  const toggles = h('span', { class: 'contents' });
  const drawToggles = () => toggles.replaceChildren(...repoFilterToggles(filters, onToggle));
  const onToggle = () => {
    filters = applyRepoFilters(allRepos);
    repos = filters.shown;
    drawToggles();
    const unloaded = repos.filter((r) => !runsByRepo.has(r.id) && !errors.has(r.id));
    goLive(seq, repos, onData);
    draw(true);
    if (unloaded.length) loadOverview(unloaded, { progress, alive: () => seq === renderSeq }, onData).then(() => seq === renderSeq && draw());
  };
  drawToggles();

  shell(
    where,
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, acct ? acct.login : 'Overview'), h('div', { class: 'muted' }, 'What’s next, what’s running, and what ran.')), refresh),
    tiles,
    h(
      'div',
      { class: 'overview-grid' },
      h('section', { class: 'panel' }, h('h2', {}, 'Up next'), upNext(schedules)),
      h('section', { class: 'panel' }, h('h2', {}, 'Running now'), running),
    ),
    h(
      'div',
      { class: 'section-head' },
      h('div', { class: 'section-title' }, h('h2', {}, 'Activity'), progress),
      h('div', { class: 'chips filters' }, statusChips, h('span', { class: 'chip-sep', 'aria-hidden': 'true' }), toggles),
    ),
    activity,
  );

  const repoByName = () => new Map(repos.map((r) => [r.full_name, r]));
  const runsByRepo = new Map();
  const errors = new Map();
  // "Show older" reads further back, a page per repo at a time, and shows 100 more rows.
  const olderByRepo = new Map();
  const noOlder = new Set(); // repos read back to their first run
  let limit = 100;
  const runsOf = (repo) => {
    const recent = runsByRepo.get(repo.id) || [];
    const older = olderByRepo.get(repo.id) || [];
    if (!older.length) return recent;
    const seen = new Set(recent.map((r) => r.id));
    return [...recent, ...older.filter((r) => !seen.has(r.id))];
  };
  const more = h('button', { class: 'btn more-btn', type: 'button', onclick: () => showOlder() }, 'Show older');
  const moreRow = h('div', { class: 'more-row' }, more);
  const showOlder = async () => {
    more.disabled = true;
    more.textContent = 'Loading…';
    limit += 100;
    const want = repos.filter((r) => !noOlder.has(r.id) && runsByRepo.has(r.id));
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
    if (seq !== renderSeq) return;
    more.disabled = false;
    more.textContent = 'Show older';
    draw();
  };
  const draw = (animate = false) => {
    if (!repos.length) {
      running.replaceChildren(h('p', { class: 'muted' }, 'Nothing running.'));
      return activity.replaceChildren(noReposCard(allRepos));
    }
    const all = repos.flatMap((repo) => runsOf(repo).map((run) => ({ repo, run, ours: ourRun.get(run.id) })));
    const now = all.filter((x) => x.run.status !== 'completed').sort((a, b) => b.run.created_at - a.run.created_at);
    running.replaceChildren(
      now.length
        ? h('ul', { class: 'live-list' }, now.map(({ repo, run }) => h('li', {}, ghRunPill(run), h('div', {}, h('a', { class: 'name', href: run.html_url, target: '_blank', rel: 'noopener' }, run.name || run.title), h('span', { class: 'sub' }, repo.full_name)), h('span', { class: 'muted small' }, when(run.started_at || run.created_at)))))
        : h('p', { class: 'muted' }, progress.busy ? 'Loading…' : 'Nothing running.'),
    );
    const byName = repoByName();
    const failedDispatches = status === 'all' || status === 'failed'
      ? refused.filter((r) => byName.has(`${r.owner}/${r.repo}`)).map((r) => ({ repo: byName.get(`${r.owner}/${r.repo}`), refused: r, at: r.dispatched_at }))
      : [];
    const matching = [...all.filter((x) => runMatches(x.run, status)).map((x) => ({ ...x, at: x.run.created_at })), ...failedDispatches].sort((a, b) => b.at - a.at);
    const rows = matching.slice(0, limit);
    // More to show: rows past the limit, or a repo not yet read back to its first run.
    moreRow.hidden = !(matching.length > limit || repos.some((r) => runsByRepo.has(r.id) && !noOlder.has(r.id)));
    const firstError = errors.values().next().value;
    banner.replaceChildren(errors.size ? h('div', { class: 'banner warn' }, `Could not read ${errors.size} ${errors.size === 1 ? 'repository' : 'repositories'}: ${firstError}`) : '');
    if (!rows.length) {
      tbody.replaceChildren();
      return activity.replaceChildren(banner, h('p', { class: 'muted' }, progress.busy ? 'Loading runs…' : 'No runs match.'));
    }
    if (!activity.contains(table)) {
      activity.replaceChildren(banner, table, moreRow);
      animate = false;
    }
    syncRows(tbody, rows.map(activityRow), animate);
  };
  const onData = (repo, data, err) => {
    if (seq !== renderSeq) return;
    if (err) {
      if (!runsByRepo.has(repo.id)) errors.set(repo.id, `${repo.full_name}: ${err.message}`);
    } else {
      errors.delete(repo.id);
      runsByRepo.set(repo.id, data.runs);
    }
    draw();
  };
  if (!repos.length) return draw();
  goLive(seq, repos, onData);
  await loadOverview(repos, { force, progress, alive: () => seq === renderSeq }, onData);
  if (seq === renderSeq) draw();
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
  tbody.replaceChildren(...rows);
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

/** The next runs due, soonest first. */
function upNext(schedules) {
  const next = schedules.filter((s) => s.enabled && s.next_run_at).sort((a, b) => a.next_run_at - b.next_run_at).slice(0, 6);
  if (!next.length)
    return h('p', { class: 'muted' }, schedules.length ? 'Every schedule is paused.' : ['No schedules yet. On ', h('a', { href: '#/workflows' }, 'Workflows'), ', click ', h('strong', {}, 'Schedule'), ' next to a workflow.']);
  const today = new Date().toDateString();
  return h(
    'ul',
    { class: 'next-list' },
    next.map((s) => {
      const t = new Date(s.next_run_at);
      const clock = t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const day = t.toDateString() === today ? '' : t.toLocaleDateString([], { weekday: 'short' });
      return h(
        'li',
        {},
        h('span', { class: 'next-time', title: absTime(s.next_run_at, s.timezone) + ` (${s.timezone})` }, clock, day && h('small', {}, day)),
        h('div', {}, h('a', { class: 'name', href: `#/s/${s.id}` }, s.workflow_name), h('span', { class: 'sub' }, `${s.owner}/${s.repo} · ${s.description}`)),
        h('span', { class: 'next-in' }, rel(s.next_run_at)),
      );
    }),
  );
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

function triggerCell(r, ours) {
  if (ours?.kind === 'schedule') return trigger(tag('Exectly.at', 'exectly'), lateness(ours.dispatched_at - ours.scheduled_for, true));
  if (ours) return trigger(tag('Run now'), actorLabel(r.actor));
  // Schedules dispatch as the App's bot (Run now uses the person's own login), so a
  // dispatch by the bot is a schedule even where Exectly has no record of it.
  if (r.event === 'workflow_dispatch' && r.actor === state.me.bot_login) return trigger(tag('Exectly.at', 'exectly'), null);
  // GitHub credits its own cron runs to whoever last edited the cron, so the lateness says more.
  if (r.event === 'schedule') return trigger(tag('GitHub cron'), lateness(r.late_ms, false));
  return trigger(tag(eventLabel(r.event)), actorLabel(r.actor));
}

/** Recent runs across repos, in this table body (see activityRow). */
function activityTable(tbody) {
  return h(
    'div',
    { class: 'table-wrap' },
    h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Result'), h('th', {}, 'Workflow'), h('th', {}, 'Trigger'), h('th', {}, 'Started'), h('th', {}, 'Took'))), tbody),
  );
}

/** One row: { repo, run, ours } from GitHub, or { repo, refused } for a dispatch GitHub refused. */
function activityRow({ repo, run: r, ours, refused }) {
  return refused
    ? h(
        'tr',
        { 'data-key': `refused-${refused.id}` },
        h('td', {}, pill('bad', 'dispatch failed', refused.error)),
        h('td', {}, h('a', { class: 'name', href: `#/s/${refused.schedule_id}` }, refused.workflow_name), h('span', { class: 'sub' }, `${repo.full_name} · ${refused.error}`)),
        h('td', {}, trigger(refused.kind === 'manual' ? tag('Run now') : tag('Exectly.at', 'exectly'), h('span', { class: 'bad-text' }, 'not started'))),
        h('td', { class: 'num' }, when(refused.dispatched_at)),
        h('td', { class: 'num' }, '—'),
      )
    : h(
        'tr',
        { 'data-key': `run-${r.id}` },
        h('td', {}, ghRunPill(r)),
        h('td', {}, h('a', { class: 'name', href: r.html_url, target: '_blank', rel: 'noopener' }, r.name || r.title), h('span', { class: 'sub' }, `${repo.full_name} · #${r.number}` + (r.branch ? ` · ${r.branch}` : ''))),
        h('td', {}, triggerCell(r, ours)),
        h('td', { class: 'num' }, when(r.started_at || r.created_at)),
        h('td', { class: 'num' }, duration(r)),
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
  route();
  reconnectLive();
}

function tile(k, v, s, tagEl) {
  // A tagged card says whose figures these are (Exectly's or GitHub's) on the right of its title.
  const title = tagEl ? h('div', { class: 'k tagged' }, h('span', { class: 'win fits' }, h('span', { class: 'ttl' }, k)), tagEl) : h('div', { class: 'k' }, k);
  return h('div', { class: 'tile' }, title, h('div', { class: 'v' }, v), h('div', { class: 's' }, s));
}

function statTiles(s) {
  const finished = (s.succeeded || 0) + (s.failed || 0);
  const tiles = h(
    'div',
    { class: 'tiles' },
    tile('Runs', s.runs || 0, `last ${s.days} days`),
    tile('Success rate', finished ? `${Math.round((100 * s.succeeded) / finished)}%` : '—', finished ? `${s.succeeded} of ${finished} finished` : 'no finished runs yet'),
    tile('Avg. delay', delay(s.avg_delay_ms), s.max_delay_ms == null ? 'due → dispatched' : `worst ${delay(s.max_delay_ms)}`, tag('Exectly.at', 'exectly')),
    tile('Dispatch failures', s.dispatch_failed || 0, 'refused by GitHub', tag('Exectly.at', 'exectly')),
  );
  tiles._stats = s;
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
 * While GitHub's own cron ran these workflows recently (`g`, see cronSummary),
 * Exectly's card takes turns between its delay and its dispatch failures, and
 * the last card is GitHub's: its delay, then the runs it missed.
 */
function githubTurns(tiles, g) {
  if (!g) return;
  const s = tiles._stats;
  const [, , ours, theirs] = tiles.children;
  takeTurns(ours, [
    ['Avg. delay', delay(s.avg_delay_ms), s.max_delay_ms == null ? 'due → dispatched' : `worst ${delay(s.max_delay_ms)}`],
    ['Dispatch failures', String(s.dispatch_failed || 0), 'refused by GitHub'],
  ]);
  theirs.querySelector('.tag').replaceWith(tag('GitHub cron'));
  takeTurns(theirs, [
    ['Avg. delay', h('span', { class: 'warn-text' }, lateShort(g.avg_late_ms)), `over ${g.runs} runs`],
    ['Missed runs', h('span', { class: 'warn-text' }, g.due ? `${Math.round((100 * g.skipped) / g.due)}%` : '—'), `${g.skipped} of ${g.due} skipped`],
  ]);
}

/** Exectly's schedule on or off: a power button, green when on, red when off. */
/** How long an icon button's symbol glows after a click (see .glow in style.css). */
const GLOW_MS = 450;

// Icon buttons' symbols glow and fade when clicked.
document.addEventListener('click', (e) => {
  const b = e.target.closest?.('.btn.icon-btn, .inline-icon');
  if (!b || b.disabled) return;
  b.classList.remove('glow');
  void b.offsetWidth; // restart the animation on a quick second click
  b.classList.add('glow');
  setTimeout(() => b.classList.remove('glow'), GLOW_MS);
});

function enabledButton(s) {
  const btn = h(
    'button',
    {
      class: 'btn icon-btn power',
      type: 'button',
      'aria-pressed': String(s.enabled),
      'aria-label': s.enabled ? 'Schedule on: pause it' : 'Schedule off: resume it',
      disabled: !s.can_write,
      title: s.can_write ? (s.enabled ? 'On: click to pause this schedule' : 'Off: click to resume this schedule') : 'You need write access',
    },
    icon('power', 'glyph'),
  );
  btn.addEventListener('click', async () => {
    const enabled = !s.enabled;
    btn.classList.add('busy');
    btn.setAttribute('aria-pressed', String(enabled)); // the icon's colour answers right away
    try {
      // The page redraws after, so it waits for the click's glow to finish.
      await Promise.all([api(`/schedules/${s.id}`, { method: 'PATCH', body: { enabled } }), new Promise((r) => setTimeout(r, GLOW_MS))]);
      toast(enabled ? 'Resumed' : 'Paused');
      route();
    } catch (e) {
      btn.setAttribute('aria-pressed', String(s.enabled));
      btn.classList.remove('busy');
      toast(e.message, 'bad');
    }
  });
  return btn;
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
          h('td', {}, tag('GitHub cron')),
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
        h('td', {}, r.kind === 'manual' ? tag('Run now') : tag('Exectly.at', 'exectly')),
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
  const el = h('span', { class: 'progress', 'aria-live': 'polite' }, count, h('span', { class: 'bar', 'aria-hidden': 'true' }, fill));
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

function repoFilterToggles({ hidden, on }, onChange = route) {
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
      !on[f.key] && hidden[f.key] ? h('span', { class: 'count' }, `${hidden[f.key]} hidden`) : null,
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

function ghRunPill(r) {
  if (!r) return pill('muted', 'never run');
  let p;
  if (r.conclusion === 'success') p = pill('good', 'success');
  else if (['cancelled', 'skipped', 'neutral', 'stale'].includes(r.conclusion)) p = pill('muted', r.conclusion);
  else if (r.conclusion) p = pill('bad', r.conclusion.replace(/_/g, ' '));
  else if (r.status === 'in_progress') p = pill('warn', 'running');
  else p = pill('info', (r.status || 'queued').replace(/_/g, ' '));
  const a = h('a', { href: r.html_url, target: '_blank', rel: 'noopener', title: `${r.title} · #${r.number}` });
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

/**
 * Every workflow in one flat table, each row naming its repository. Exectly's
 * schedules come from its own database and show at once; each repo's
 * workflows fill in as GitHub answers. `show` 'scheduled' keeps only
 * workflows Exectly schedules.
 */
async function renderWorkflows(seq, login, show, force = false) {
  const where = { login, section: 'workflows' };
  if (!state.me.accounts.length) return shell(where, onboarding());
  const acct = login ? state.me.accounts.find((a) => a.login === login) : null;
  if (login && !acct) return void (location.hash = '#/workflows');
  if (!state.repos) shell(where, h('div', { class: 'loading' }, 'Loading…'));
  const [, { schedules }] = await Promise.all([loadRepos(), api('/schedules' + (acct ? `?account_id=${acct.id}` : ''))]);
  if (seq !== renderSeq) return;
  const scheduleFor = new Map(schedules.map((s) => [s.workflow_id, s]));
  const schedulesIn = (repoId) => schedules.filter((s) => s.repo_id === repoId);
  const { repos: all } = reposFor(login);
  let filters = applyRepoFilters(all);
  const onlyScheduled = () => show === 'scheduled';
  const visible = () => (onlyScheduled() ? filters.shown.filter((r) => schedulesIn(r.id).length) : filters.shown);

  const note = h('p', { class: 'muted small' });
  const progress = progressMeter();
  const showHref = (k) => '#/workflows' + (login || k ? '?' + new URLSearchParams({ ...(login ? { account: login } : {}), ...(k ? { show: k } : {}) }) : '');
  const refresh = h('button', { class: 'btn', type: 'button', onclick: () => renderWorkflows(++renderSeq, login, show, true) }, 'Refresh');
  const tbody = h('tbody', {});
  const tableWrap = h(
    'div',
    { class: 'table-wrap sticky-head' },
    h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Workflow'), h('th', {}, 'Schedule'), h('th', {}, 'Last run'), h('th', {}, ''))), tbody),
  );
  const problems = h('div', {});
  const body = h('div', {});
  const shownCount = h('span', { class: 'shown-count' });

  // The filters only change which rows show: nothing is loaded again (but a
  // repository shown for the first time), and the rows animate in and out.
  const scheduledCount = h('span', { class: 'count' });
  const countScheduled = () => (scheduledCount.textContent = String(schedules.filter((s) => filters.shown.some((r) => r.id === s.repo_id)).length));
  const showChips = [
    ['', 'All'],
    ['scheduled', 'Scheduled', scheduledCount],
  ].map(([k, label, extra]) =>
    h('a', { class: `chip${(show || '') === k ? ' on' : ''}`, href: showHref(k), 'data-show': k, onclick: (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return;
      ev.preventDefault();
      if ((show || '') === k) return;
      show = k;
      history.replaceState(null, '', showHref(k));
      for (const c of showChips) c.classList.toggle('on', c.dataset.show === k);
      changed();
    } }, label, extra),
  );
  const toggles = h('span', { class: 'contents' });
  const drawToggles = () => toggles.replaceChildren(...repoFilterToggles(filters, () => {
    filters = applyRepoFilters(all);
    drawToggles();
    countScheduled();
    changed();
  }));
  drawToggles();
  countScheduled();

  shell(
    where,
    h(
      'div',
      { class: 'page-head' },
      h('div', {}, h('h1', {}, acct ? `${acct.login} · Workflows` : 'Workflows'), h('div', { class: 'muted' }, 'Every workflow in the repositories Exectly can see, live from GitHub.')),
      h('div', { class: 'actions' }, refresh, h('a', { class: 'btn primary', href: '#/new' + (acct ? `?account=${encodeURIComponent(acct.login)}` : '') }, 'New schedule')),
    ),
    h(
      'div',
      { class: 'section-head first' },
      h('div', { class: 'section-title' }, shownCount, progress),
      h('div', { class: 'chips filters' }, showChips, h('span', { class: 'chip-sep', 'aria-hidden': 'true' }), toggles),
    ),
    problems,
    body,
    note,
  );

  // GitHub's answer per repo. Until it comes, a repo shows only its schedules.
  const dataFor = new Map();
  const errors = new Map();
  const keyed = (tr, key) => ((tr.dataset.key = key), tr);
  // Built rows per repo, kept until its data or the Scheduled filter changes, so
  // an update elsewhere doesn't rebuild (and unfocus) every row.
  const built = new Map();
  const rowsOf = (repo) => {
    const data = dataFor.get(repo.id);
    const hit = built.get(repo.id);
    if (hit && hit.data === data && hit.only === onlyScheduled()) return hit.rows;
    const rows = buildRows(repo, data);
    built.set(repo.id, { data, only: onlyScheduled(), rows });
    return rows;
  };
  const buildRows = (repo, data) => {
    if (!data) return schedulesIn(repo.id).map((s) => keyed(scheduledOnlyRow(repo, s, 'loading…'), `s-${s.id}`));
    const known = new Set(data.workflows.map((w) => w.id));
    const workflows = onlyScheduled() ? data.workflows.filter((w) => scheduleFor.has(w.id)) : data.workflows;
    // A schedule whose workflow GitHub no longer lists (deleted or renamed) stays reachable.
    const orphans = schedulesIn(repo.id).filter((s) => !known.has(s.workflow_id));
    return [
      ...workflows.map((w) => keyed(workflowRow(repo, w, scheduleFor.get(w.id)), `w-${w.id}`)),
      ...orphans.map((s) => keyed(scheduledOnlyRow(repo, s, 'GitHub no longer lists this workflow'), `s-${s.id}`)),
    ];
  };
  const draw = (animate = false) => {
    const repos = visible();
    let rows = [];
    if (!repos.length) {
      tbody.replaceChildren();
      body.replaceChildren(
        onlyScheduled()
          ? h('div', { class: 'card empty' }, h('p', { class: 'muted' }, 'Nothing is scheduled here yet. Click ', h('strong', {}, 'Schedule'), ' next to a workflow under ', h('a', { href: showHref('') }, 'All'), '.'))
          : noReposCard(all),
      );
    } else {
      if (!body.contains(tableWrap)) {
        body.replaceChildren(tableWrap);
        animate = false;
      }
      rows = repos.flatMap(rowsOf);
      syncRows(tbody, rows, animate);
    }
    const n = repos.length ? rows.length : 0;
    shownCount.textContent = n ? `${n} ${n === 1 ? 'workflow' : 'workflows'}` : '';
    const shownErrors = repos.filter((r) => errors.has(r.id));
    problems.replaceChildren(shownErrors.length ? h('div', { class: 'banner warn' }, `Could not read ${shownErrors.length} ${shownErrors.length === 1 ? 'repository' : 'repositories'}: ${errors.get(shownErrors[0].id)}`) : '');
    const none = repos.filter((r) => dataFor.get(r.id)?.workflows.length === 0).length;
    note.textContent = none ? `${none} ${none === 1 ? 'repository has' : 'repositories have'} no workflows.` : '';
  };

  const onData = (repo, data, err) => {
    if (seq !== renderSeq) return;
    // On an error, keep what was shown from the last visit; just say it's not current.
    if (err) errors.set(repo.id, `${repo.full_name}: ${err.message}`);
    else {
      errors.delete(repo.id);
      dataFor.set(repo.id, data);
    }
    draw();
  };
  const changed = () => {
    const repos = visible();
    const unloaded = repos.filter((r) => !dataFor.has(r.id) && !errors.has(r.id));
    goLive(seq, repos, onData);
    draw(true);
    if (unloaded.length) loadOverview(unloaded, { progress, alive: () => seq === renderSeq }, onData);
  };
  draw();
  goLive(seq, visible(), onData);
  await loadOverview(visible(), { force, progress, alive: () => seq === renderSeq }, onData);
}

/** What the Schedule column says: Exectly's schedule, GitHub's own cron, or nothing. */
function scheduleCell(w, sched, canRun, removeCron) {
  if (sched)
    return h(
      'div',
      { class: 'sched-cell' },
      h(
        'div',
        {},
        h('a', { class: 'sched-link', href: `#/s/${sched.id}`, title: `${sched.description} · ${sched.cron} · ${sched.timezone}` }, sched.description),
        h('span', { class: 'sub' }, sched.enabled ? ['next ', when(sched.next_run_at, sched.timezone)] : sched.paused_reason || 'paused'),
        w?.crons.length > 0 &&
          h(
            'span',
            { class: 'sub warn-text', title: `GitHub cron (UTC): ${w.crons.join(', ')}` },
            'GitHub’s cron runs it too',
            removeCron && h('button', { class: 'inline-icon', type: 'button', 'aria-label': 'Remove GitHub’s cron', title: 'Remove GitHub’s cron: take the schedule: trigger out of the workflow file, now that Exectly runs it', onclick: removeCron }, icon('trash', 'glyph')),
          ),
      ),
    );
  if (w.crons.length) {
    // GitHub's own schedule, in words like Exectly's, with how late GitHub started the last one.
    const words = w.crons.map((c, i) => w.cron_descriptions?.[i] || c);
    const last = w.github_last_scheduled;
    let lateness = 'GitHub cron, UTC';
    if (last) {
      const late = last.late_ms;
      const label = late < 60_000 ? 'last one on time' : `last one ${lateBy(late)} late`;
      lateness = ['GitHub cron, UTC · ', h('a', { class: late < 60_000 ? '' : 'warn-text', href: last.html_url, target: '_blank', rel: 'noopener', title: `Due ${absTime(last.due_at, 'UTC')} UTC, started ${absTime(last.created_at)}` }, label)];
    }
    return h(
      'div',
      {},
      h('span', { class: 'sched-link', title: `GitHub cron (UTC): ${w.crons.join(', ')}` }, words[0] + (words.length > 1 ? ` (+${words.length - 1} more)` : '')),
      h('span', { class: 'sub' }, lateness),
    );
  }
  if (!w.dispatchable && !canRun) return h('span', { class: 'muted small', title: 'It needs workflow_dispatch: under on: to be started from outside GitHub, and you can’t change this workflow file.' }, 'no workflow_dispatch');
  return h('span', { class: 'muted' }, '—');
}

function workflowRow(repo, w, sched) {
  // Readable files in .github/workflows that this person can push to.
  const canEdit = repo.can_write && w.state === 'active' && w.path.startsWith('.github/workflows/') && w.events.length > 0;
  // Without workflow_dispatch, Run now and Schedule add it first (see withDispatch).
  const canRun = repo.can_write && w.state === 'active' && (w.dispatchable || canEdit);
  const ghCron = w.crons.length ? w.crons[0] : null;
  const file = w.path.replace('.github/workflows/', '');
  return h(
    'tr',
    {},
    h(
      'td',
      {},
      h('a', { class: 'name', href: workflowsHref(repo, w), target: '_blank', rel: 'noopener', title: file }, w.name),
      w.state !== 'active' && pill('muted', w.state.replace(/_/g, ' ')),
      h(
        'span',
        { class: 'sub' },
        h('a', { class: 'repo-link', href: `https://github.com/${repo.full_name}/actions`, target: '_blank', rel: 'noopener' }, repo.full_name),
        repo.private ? ' · private' : '',
        w.events.length ? ' · ' + w.events.map(eventLabel).join(', ') : '',
      ),
    ),
    h('td', {}, scheduleCell(w, sched, canRun, canEdit && w.dispatchable && (() => openEditDialog(repo, w, 'remove_schedule')))),
    h('td', {}, ghRunPill(w.last_run), w.last_run && h('span', { class: 'sub' }, when(w.last_run.created_at), ` · ${eventLabel(w.last_run.event)}`)),
    rowActions(
      sched && enabledButton(sched),
      (canRun && !sched &&
        h('a', {
          class: `btn icon-btn ${ghCron ? 'move' : 'schedule'}`,
          'aria-label': ghCron ? 'Move GitHub’s cron to Exectly' : 'Schedule',
          href: newScheduleHref(repo, w, ghCron),
          onclick: (ev) => {
            if (w.dispatchable) return;
            ev.preventDefault();
            withDispatch(repo, w, 'Schedule', () => (location.hash = newScheduleHref(repo, w, ghCron)));
          },
          title: ghCron ? `Move GitHub’s cron to Exectly: schedule it here, prefilled with ${ghCron} (UTC)` : 'Schedule it',
        }, icon(ghCron ? 'move' : 'schedule', 'glyph'))),
      // Run now always last, on the right.
      canRun && h('button', { class: 'btn icon-btn', type: 'button', 'aria-label': 'Run now', title: 'Run now, on a branch you pick', onclick: () => withDispatch(repo, w, 'Run now', (wf) => openRunDialog(repo, wf)) }, icon('run', 'glyph')),
    ),
  );
}

/** The row's buttons in two equal places, filled from the right. */
function rowActions(...buttons) {
  const shown = buttons.filter(Boolean);
  return h('td', { class: 'row-actions' }, h('div', { class: 'slots' }, shown.length === 1 ? h('span') : null, shown));
}

/** A schedule shown before (or without) its workflow's details from GitHub. */
function scheduledOnlyRow(repo, s, why) {
  return h(
    'tr',
    {},
    h('td', {}, h('a', { class: 'name', href: `#/s/${s.id}` }, s.workflow_name), h('span', { class: 'sub' }, `${repo.full_name} · ${why}`)),
    h('td', {}, scheduleCell(null, s, false)),
    h('td', {}, runPill(s.last_run)),
    rowActions(enabledButton(s)),
  );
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
      const others = branches.filter((b) => b !== default_branch);
      // A ref saved earlier that's no longer a branch (or is a tag) stays choosable.
      if (keep && keep !== default_branch && !others.includes(keep)) others.unshift(keep);
      sel.replaceChildren(
        h('option', { value: '' }, `${default_branch} (default)`),
        ...others.map((b) => h('option', { value: b, selected: b === keep }, b)),
      );
      sel.title = truncated ? 'Showing the first 500 branches' : '';
    } catch {
      if (mine === loading && keep && !sel.querySelector(`option[value="${CSS.escape(keep)}"]`)) sel.append(h('option', { value: keep, selected: true }, keep));
    }
  };
  return sel;
}

/** Ask for ref and inputs, then dispatch the workflow once. */
function newScheduleHref(repo, w, ghCron) {
  return `#/new?repo=${repo.id}&workflow=${w.id}` + (ghCron ? `&cron=${encodeURIComponent(ghCron)}&tz=UTC` : '');
}

function openRunDialog(repo, w) {
  const refInput = branchPicker(repo.default_branch);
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
      h('label', { class: 'field' }, h('span', {}, 'Branch'), refInput),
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

async function renderNew(seq, params) {
  shell(params.get('account'), h('div', { class: 'loading' }, 'Loading…'));
  await loadRepos();
  if (seq !== renderSeq) return;
  // Coming from the workflows page: repo, workflow and maybe GitHub's cron are known.
  const prefill = {
    repoId: Number(params.get('repo')) || null,
    workflowId: Number(params.get('workflow')) || null,
    cron: params.get('cron'),
    timezone: params.get('tz'),
  };
  const repo = prefill.repoId ? state.repos.find((r) => r.id === prefill.repoId) : null;
  const account = repo ? state.me.accounts.find((a) => a.id === repo.account_id)?.login : params.get('account');
  shell(
    account,
    h('div', { class: 'page-head' }, h('div', {}, h('div', { class: 'crumbs' }, h('a', { href: '#/workflows' }, 'Workflows')), h('h1', {}, 'New schedule'))),
    prefill.cron && h('div', { class: 'banner info' }, 'Prefilled with the cron from this workflow’s ', h('code', {}, 'on: schedule'), ' (GitHub runs it in UTC).'),
    h('div', { class: 'card' }, scheduleForm({ account, prefill })),
  );
}

/** The page the New schedule form was opened from; Workflows if it was opened directly. */
function cameFrom() {
  return state.from && !state.from.startsWith('#/new') ? state.from : '#/workflows';
}

/** The create/edit form. With `schedule`, repo and workflow are fixed. */
function scheduleForm({ schedule, account, prefill = {} } = {}) {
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
        'For any other workflow, use Schedule on the ',
        h('a', { href: `#/workflows` }, 'Workflows'),
        ' page: Exectly adds the trigger first.',
      );
      if (selectId) renderInputs(values);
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
  wfSel.addEventListener('change', () => renderInputs());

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
        const body = { ref: refInput.value, inputs: collectInputs(inputsBox), cron: cronInput.value, timezone: tzSel.value };
        try {
          if (editing) {
            await api(`/schedules/${schedule.id}`, { method: 'PATCH', body });
            toast('Saved');
            route();
          } else {
            const { schedule: created } = await api('/schedules', {
              method: 'POST',
              body: { ...body, repo_id: Number(repoSel.value), workflow_id: Number(wfSel.value), enabled: enabledBox.checked },
            });
            toast('Schedule created');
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
      h(
        'div',
        { class: 'row' },
        h('label', { class: 'field' }, h('span', {}, 'Account'), accountSel),
        h('label', { class: 'field' }, h('span', {}, 'Repository'), repoSel),
      ),
    !editing && h('label', { class: 'field' }, h('span', {}, 'Workflow'), wfSel, wfHint),
    h(
      'div',
      { class: 'row' },
      h('label', { class: 'field' }, h('span', {}, 'Cron'), cronInput, h('small', {}, 'minute hour day month weekday')),
      h('label', { class: 'field' }, h('span', {}, 'Time zone'), tzSel, h('small', {}, 'Daylight saving is handled for you.')),
    ),
    h('div', { class: 'chips' }, presets.map(([label, expr]) => h('button', { type: 'button', class: 'chip', onclick: () => ((cronInput.value = expr), updatePreview()) }, label))),
    h('div', { style: 'height:0.75rem' }),
    preview,
    h('label', { class: 'field' }, h('span', {}, 'Branch'), refInput, h('small', {}, 'The workflow runs from this branch.')),
    inputsBox,
    !editing && h('label', { class: 'check' }, enabledBox, 'Start enabled'),
    removeCronBox && h('label', { class: 'check' }, removeCronBox, 'Then remove the cron from the workflow file, so GitHub doesn’t run it too (you’ll see the change first)'),
    h('div', { class: 'form-foot' }, errorBox, editing ? null : h('a', { class: 'btn ghost', href: cameFrom() }, 'Cancel'), submit),
  );

  if (editing) loadWorkflows(schedule.repo_id, schedule.workflow_id, schedule.inputs).then((loaded) => {
    if (loaded && !currentWorkflow()) inputsBox.replaceChildren(h('div', { class: 'banner warn' }, 'This workflow no longer has a workflow_dispatch trigger on the default branch, so dispatches will fail.'));
  });
  else {
    fillRepos();
    if (prefill.repoId && writable.some((r) => r.id === prefill.repoId)) {
      repoSel.value = String(prefill.repoId);
      loadWorkflows(prefill.repoId, prefill.workflowId);
    }
  }
  return form;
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

async function renderSchedule(seq, id) {
  shell(null, h('div', { class: 'loading' }, 'Loading…'));
  const [{ schedule: s, runs, github }] = await Promise.all([api(`/schedules/${id}`), loadRepos()]);
  if (seq !== renderSeq) return;

  const act = (label, fn, cls = '') =>
    h('button', {
      class: `btn ${cls}`,
      type: 'button',
      onclick: async (ev) => {
        ev.currentTarget.disabled = true;
        try {
          await fn();
        } catch (e) {
          toast(e.message, 'bad');
        } finally {
          route();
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
        }),
        act(s.enabled ? 'Pause' : 'Resume', async () => {
          await api(`/schedules/${s.id}`, { method: 'PATCH', body: { enabled: !s.enabled } });
        }),
        act('Delete', async () => {
          if (!confirm(`Delete the schedule for “${s.workflow_name}”? Its run history goes with it.`)) return;
          await api(`/schedules/${s.id}`, { method: 'DELETE' });
          toast('Deleted');
          location.hash = '#/workflows';
        }, 'danger'),
      )
    : h('span', { class: 'pill muted', title: 'You need write access to this repository' }, 'read only');

  shell(
    s.account,
    h(
      'div',
      { class: 'page-head' },
      h(
        'div',
        {},
        h(
          'div',
          { class: 'crumbs' },
          h('a', { href: `#/workflows?account=${encodeURIComponent(s.account)}` }, s.account),
          ' / ',
          h('a', { href: `https://github.com/${s.owner}/${s.repo}/actions`, target: '_blank', rel: 'noopener' }, s.repo),
        ),
        h('h1', {}, s.workflow_name),
        h('div', { class: 'muted' }, h('code', {}, s.workflow_path), ' on ', h('code', {}, s.ref)),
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
  );
}

boot();
