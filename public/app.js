'use strict';

// Exectly UI: plain DOM, no build step. Routes live in the hash:
//   #/            all schedules        #/a/<login>  one organization's schedules
//   #/new         new schedule         #/s/<id>     one schedule
//   #/workflows   every workflow       #/runs       every recent run
// (?account=<login> narrows the last two to one organization)

const app = document.getElementById('app');
// actions: repo id → { data, at }, the live workflows and runs from GitHub.
const state = { me: null, repos: null, actions: new Map() };
let renderSeq = 0;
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

// The owl mark, in dark ink on light themes and white ink on dark ones.
function logo() {
  return h(
    'span',
    { class: 'logo' },
    h('img', { class: 'on-light', src: '/logo-light.png', alt: '' }),
    h('img', { class: 'on-dark', src: '/logo-dark.png', alt: '' }),
  );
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

function route() {
  const [path, query] = (location.hash.slice(1) || '/').split('?');
  const params = new URLSearchParams(query || '');
  if (params.get('error')) {
    toast(params.get('error'), 'bad');
    history.replaceState(null, '', path === '/' ? '/' : '#' + path);
  }
  if (!state.me) return renderSignedOut();
  const seq = ++renderSeq;
  let m;
  const run = (p) => p.catch((e) => seq === renderSeq && e.message !== 'Signed out' && showError(e));
  if (path === '/new') return run(renderNew(seq, params));
  if (path === '/workflows') return run(renderWorkflows(seq, params.get('account')));
  if (path === '/runs') return run(renderRuns(seq, params.get('account'), params.get('status')));
  if ((m = /^\/s\/(\d+)$/.exec(path))) return run(renderSchedule(seq, Number(m[1])));
  if ((m = /^\/a\/([^/]+)$/.exec(path))) return run(renderDashboard(seq, decodeURIComponent(m[1])));
  return run(renderDashboard(seq, null));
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
  route();
}
window.addEventListener('hashchange', route);

// Coming back to this tab (e.g. from installing the App in another one):
// if the accounts changed meanwhile, show them.
let lastCheck = Date.now();
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !state.me || Date.now() - lastCheck < 10_000) return;
  lastCheck = Date.now();
  try {
    const me = await fetch('/api/me').then((r) => (r.ok ? r.json() : null));
    if (!me) return;
    const ids = (m) => m.accounts.map((a) => `${a.id}:${a.installation_id}`).join();
    if (ids(me) !== ids(state.me)) {
      state.me = me;
      state.repos = null;
      state.actions.clear();
      toast('Your GitHub accounts changed, reloaded');
      route();
    }
  } catch {
    // best-effort
  }
});

// ---------- layout ----------

const SECTIONS = [
  ['schedules', 'Schedules', '◷'],
  ['workflows', 'Workflows', '▶'],
  ['runs', 'Runs', '≡'],
];

/** Link to a section, for all organizations (login null) or one. */
function sectionHref(section, login) {
  if (section === 'schedules') return login ? `#/a/${encodeURIComponent(login)}` : '#/';
  return `#/${section}` + (login ? `?account=${encodeURIComponent(login)}` : '');
}

/** Page frame. `where` is { login, section }; a bare string or null means a schedules page. */
function shell(where, ...content) {
  const { login: activeLogin = null, section = 'schedules' } = where && typeof where === 'object' ? where : { login: where };
  const me = state.me;
  app.replaceChildren(
    h(
      'header',
      { class: 'top' },
      h('a', { class: 'brand', href: '#/' }, logo(), 'Exectly'),
      h('div', { class: 'spacer' }),
      h(
        'a',
        { class: 'user', href: `https://github.com/${me.user.login}`, target: '_blank', rel: 'noopener' },
        avatar(me.user.avatar_url),
        h('span', {}, me.user.login),
      ),
      h('form', { method: 'post', action: '/auth/logout' }, h('button', { class: 'btn ghost small' }, 'Sign out')),
    ),
    h(
      'div',
      { class: 'layout' },
      h(
        'nav',
        { class: 'side', 'aria-label': 'Navigation' },
        SECTIONS.map(([key, label, icon]) =>
          h('a', { href: sectionHref(key, activeLogin), class: section === key ? 'active' : '' }, h('span', { class: 'all-icon' }, icon), label),
        ),
        h('div', { class: 'side-title' }, 'Organizations'),
        h('a', { href: sectionHref(section, null), class: activeLogin === null ? 'current' : '' }, h('span', { class: 'all-icon' }, '✱'), 'All'),
        me.accounts.map((a) =>
          h(
            'a',
            { href: sectionHref(section, a.login), class: activeLogin === a.login ? 'current' : '', title: a.type },
            avatar(a.avatar_url),
            a.login,
          ),
        ),
        h('a', { class: 'add', href: me.install_url, target: '_blank', rel: 'noopener' }, '+ Add account'),
      ),
      h('main', {}, content),
    ),
  );
}

// ---------- signed out ----------

function renderSignedOut() {
  app.replaceChildren(
    h(
      'div',
      { class: 'hero' },
      h('div', { class: 'hero-logo' }, logo()),
      h('h1', {}, 'Exectly'),
      h('p', { class: 'lead' }, 'Cron for GitHub Actions that runs on time.'),
      h(
        'p',
        { class: 'sub' },
        'GitHub’s ',
        h('code', {}, 'on: schedule'),
        ' can run hours late, or not at all. Exectly starts your workflows through ',
        h('code', {}, 'workflow_dispatch'),
        ' on the minute you asked for.',
      ),
      h('a', { class: 'btn primary big', href: '/auth/login' }, 'Sign in with GitHub'),
      h(
        'ul',
        { class: 'points' },
        h('li', {}, h('strong', {}, 'On the minute. '), 'A Cloudflare cron ticks every minute and dispatches whatever is due.'),
        h('li', {}, h('strong', {}, 'Your org, as on GitHub. '), 'See the schedules of every repo you can open; change them where you can push.'),
        h('li', {}, h('strong', {}, 'Nothing to paste. '), 'A GitHub App with Actions access, only on the repositories you pick.'),
      ),
    ),
  );
}

// ---------- dashboard ----------

async function renderDashboard(seq, login) {
  const acct = login ? state.me.accounts.find((a) => a.login === login) : null;
  if (login && !acct) {
    location.hash = '#/';
    return;
  }
  shell(login, h('div', { class: 'loading' }, 'Loading…'));
  if (!state.me.accounts.length) return shell(login, onboarding());

  const q = acct ? `account_id=${acct.id}` : '';
  const [{ schedules }, stats, { runs }] = await Promise.all([
    api('/schedules' + (q ? '?' + q : '')),
    api('/stats' + (q ? '?' + q : '')),
    api('/runs?limit=15' + (q ? '&' + q : '')),
  ]);
  if (seq !== renderSeq) return;

  shell(
    login,
    h(
      'div',
      { class: 'page-head' },
      h('h1', {}, acct ? acct.login : 'All schedules'),
      h('a', { class: 'btn primary', href: '#/new' + (acct ? `?account=${encodeURIComponent(acct.login)}` : '') }, 'New schedule'),
    ),
    statTiles(stats),
    schedules.length ? schedulesTable(schedules) : emptySchedules(),
    h('h2', {}, 'Recent runs'),
    runs.length ? runsTable(runs, true) : h('p', { class: 'muted' }, 'Nothing has run yet.'),
  );
}

function onboarding() {
  return h(
    'div',
    { class: 'card empty' },
    h('h1', {}, 'Install Exectly on GitHub'),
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
}

function tile(k, v, s) {
  return h('div', { class: 'tile' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v), h('div', { class: 's' }, s));
}

function statTiles(s) {
  const finished = (s.succeeded || 0) + (s.failed || 0);
  return h(
    'div',
    { class: 'tiles' },
    tile('Runs', s.runs || 0, `last ${s.days} days`),
    tile('Success rate', finished ? `${Math.round((100 * s.succeeded) / finished)}%` : '—', finished ? `${s.succeeded} of ${finished} finished` : 'no finished runs yet'),
    tile('Avg. delay', delay(s.avg_delay_ms), s.max_delay_ms == null ? 'due → dispatched' : `worst ${delay(s.max_delay_ms)}`),
    tile('Dispatch failures', s.dispatch_failed || 0, 'refused by GitHub'),
  );
}

function emptySchedules() {
  return h(
    'div',
    { class: 'card empty' },
    h('h2', {}, 'No schedules yet'),
    h(
      'ol',
      {},
      h('li', {}, 'Add ', h('code', {}, 'workflow_dispatch:'), ' under ', h('code', {}, 'on:'), ' in the workflow you want to run.'),
      h('li', {}, 'Create a schedule for it here.'),
      h('li', {}, 'Optionally remove its ', h('code', {}, 'schedule:'), ' trigger, so it doesn’t run twice.'),
    ),
    h('div', {}, h('a', { class: 'btn primary', href: '#/new' }, 'New schedule')),
  );
}

function enabledSwitch(s) {
  const input = h('input', { type: 'checkbox', checked: s.enabled, disabled: !s.can_write, 'aria-label': s.enabled ? 'Pause' : 'Resume' });
  input.addEventListener('change', async () => {
    input.disabled = true;
    try {
      await api(`/schedules/${s.id}`, { method: 'PATCH', body: { enabled: input.checked } });
      toast(input.checked ? 'Resumed' : 'Paused');
      route();
    } catch (e) {
      input.checked = !input.checked;
      input.disabled = false;
      toast(e.message, 'bad');
    }
  });
  return h('label', { class: 'switch', title: s.can_write ? (s.enabled ? 'Pause' : 'Resume') : 'You need write access' }, input, h('span'));
}

function schedulesTable(list) {
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Workflow'), h('th', {}, 'When'), h('th', {}, 'Next'), h('th', {}, 'Last run'), h('th', {}, 'On'))),
      h(
        'tbody',
        {},
        list.map((s) =>
          h(
            'tr',
            {},
            h('td', {}, h('a', { class: 'name', href: `#/s/${s.id}` }, s.workflow_name), h('span', { class: 'sub' }, `${s.owner}/${s.repo} · ${s.ref}`)),
            h('td', {}, s.description, h('span', { class: 'sub' }, h('code', {}, s.cron), ' ', s.timezone)),
            h('td', { class: 'num' }, s.enabled ? when(s.next_run_at, s.timezone) : pill('muted', 'paused', s.paused_reason || '')),
            h('td', {}, runPill(s.last_run)),
            h('td', {}, enabledSwitch(s)),
          ),
        ),
      ),
    ),
  );
}

function runsTable(runs, withWorkflow) {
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
      h(
        'tbody',
        {},
        runs.map((r) =>
          h(
            'tr',
            {},
            h('td', {}, runPill(r), r.error && h('span', { class: 'sub' }, r.error)),
            withWorkflow &&
              h('td', {}, h('a', { class: 'name', href: `#/s/${r.schedule_id}` }, r.workflow_name), h('span', { class: 'sub' }, `${r.owner}/${r.repo}`)),
            h('td', { class: 'num' }, when(r.scheduled_for)),
            h('td', { class: 'num' }, r.kind === 'schedule' ? delay(r.dispatched_at - r.scheduled_for) : '—'),
            h('td', { class: 'muted' }, r.kind === 'manual' ? 'manual' : 'schedule'),
          ),
        ),
      ),
    ),
  );
}

// ---------- workflows & runs overview (live from GitHub) ----------

/** A repo's workflows and recent runs, cached here for half a minute. */
async function loadActions(repo, refresh = false) {
  const hit = state.actions.get(repo.id);
  if (!refresh && hit && Date.now() - hit.at < ACTIONS_TTL_MS) return hit.data;
  const data = await api(`/repos/${repo.id}/actions` + (refresh ? '?refresh=1' : ''));
  state.actions.set(repo.id, { data, at: Date.now() });
  return data;
}

/** Run `fn` over `items`, at most `limit` at a time, calling `onEach` as each finishes. */
async function eachLimited(items, limit, fn, onEach) {
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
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

async function renderWorkflows(seq, login) {
  const where = { login, section: 'workflows' };
  shell(where, h('div', { class: 'loading' }, 'Loading…'));
  if (!state.me.accounts.length) return shell(where, onboarding());
  await loadRepos();
  const { acct, repos } = reposFor(login);
  if (login && !acct) return void (location.hash = '#/workflows');
  const { schedules } = await api('/schedules' + (acct ? `?account_id=${acct.id}` : ''));
  if (seq !== renderSeq) return;
  const scheduleFor = new Map(schedules.map((s) => [s.workflow_id, s]));

  const list = h('div', { class: 'repo-list' });
  const note = h('p', { class: 'muted small' });
  let empty = 0;
  const refresh = h('button', { class: 'btn', type: 'button', onclick: () => (state.actions.clear(), renderWorkflows(++renderSeq, login)) }, 'Refresh');
  shell(
    where,
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, acct ? `${acct.login} · Workflows` : 'Workflows'), h('div', { class: 'muted' }, 'Every workflow in the repositories Exectly can see, live from GitHub.')), refresh),
    repos.length ? list : h('div', { class: 'card empty' }, h('p', { class: 'muted' }, 'No repositories here yet.'), h('a', { class: 'btn primary', href: state.me.install_url, target: '_blank', rel: 'noopener' }, 'Add repositories')),
    note,
  );

  const cards = new Map(
    repos.map((r) => {
      const body = h('div', {}, h('div', { class: 'loading small' }, 'Loading…'));
      const card = h(
        'section',
        { class: 'repo-card' },
        h('div', { class: 'repo-head' }, h('a', { class: 'name', href: `https://github.com/${r.full_name}/actions`, target: '_blank', rel: 'noopener' }, r.full_name), r.private && pill('muted', 'private')),
        body,
      );
      list.append(card);
      return [r.id, { card, body }];
    }),
  );

  await eachLimited(repos, 4, (r) => loadActions(r, false), (repo, data, err) => {
    if (seq !== renderSeq) return;
    const { card, body } = cards.get(repo.id);
    if (err) return body.replaceChildren(h('div', { class: 'banner bad' }, err.message));
    if (!data.workflows.length) {
      card.remove();
      empty++;
      note.textContent = `${empty} ${empty === 1 ? 'repository has' : 'repositories have'} no workflows.`;
      return;
    }
    body.replaceChildren(workflowsTable(repo, data.workflows, scheduleFor));
  });
}

function workflowsTable(repo, workflows, scheduleFor) {
  return h(
    'div',
    { class: 'table-wrap flat' },
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Workflow'), h('th', {}, 'Triggers'), h('th', {}, 'Last run'), h('th', {}, 'Exectly'), h('th', {}, ''))),
      h(
        'tbody',
        {},
        workflows.map((w) => {
          const sched = scheduleFor.get(w.id);
          const canRun = repo.can_write && w.dispatchable && w.state === 'active';
          const ghCron = w.crons.length ? w.crons[0] : null;
          const triggers = w.events.length
            ? h('div', { class: 'chips tight' }, w.events.map((e) => h('span', { class: 'tag', title: e === 'schedule' && w.crons.length ? `GitHub cron (UTC): ${w.crons.join(', ')}` : e }, eventLabel(e))))
            : h('span', { class: 'muted' }, '—');
          let exectly;
          if (sched) exectly = h('a', { href: `#/s/${sched.id}` }, pill(sched.enabled ? 'good' : 'muted', sched.enabled ? 'scheduled' : 'paused'), h('span', { class: 'sub' }, sched.description));
          else if (!w.dispatchable) exectly = h('span', { class: 'muted small', title: 'Add workflow_dispatch: under on: in this workflow so it can be started from outside GitHub.' }, 'no workflow_dispatch');
          else exectly = h('span', { class: 'muted' }, '—');
          return h(
            'tr',
            {},
            h('td', {}, h('a', { class: 'name', href: workflowsHref(repo, w), target: '_blank', rel: 'noopener' }, w.name), h('span', { class: 'sub' }, w.path.replace('.github/workflows/', '')), w.state !== 'active' && pill('muted', w.state.replace(/_/g, ' '))),
            h('td', {}, triggers),
            h('td', {}, ghRunPill(w.last_run), w.last_run && h('span', { class: 'sub' }, when(w.last_run.created_at), ` · ${eventLabel(w.last_run.event)}`)),
            h('td', {}, exectly),
            h(
              'td',
              { class: 'row-actions' },
              canRun && h('button', { class: 'btn small', type: 'button', onclick: () => openRunDialog(repo, w) }, 'Run'),
              canRun && !sched &&
                h('a', {
                  class: 'btn small',
                  title: ghCron ? `Prefilled with this workflow's GitHub cron (${ghCron}, UTC)` : 'Run it on a schedule',
                  href: `#/new?repo=${repo.id}&workflow=${w.id}` + (ghCron ? `&cron=${encodeURIComponent(ghCron)}&tz=UTC` : ''),
                }, ghCron ? 'Move cron here' : 'Schedule'),
            ),
          );
        }),
      ),
    ),
  );
}

/** Ask for ref and inputs, then dispatch the workflow once. */
function openRunDialog(repo, w) {
  const refInput = h('input', { type: 'text', placeholder: repo.default_branch, spellcheck: 'false' });
  const inputsBox = h('div');
  const entries = Object.entries(w.inputs || {});
  if (entries.length) inputsBox.append(h('fieldset', {}, h('legend', {}, 'Inputs'), entries.map(([name, spec]) => inputField(name, spec))));
  const errorBox = h('span', { class: 'form-error', role: 'alert' });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, 'Run workflow');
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
            const r = await api(`/repos/${repo.id}/workflows/${w.id}/dispatch`, { method: 'POST', body: { ref: refInput.value.trim(), inputs: collectInputs(inputsBox) } });
            dialog.close();
            toast(`Started ${w.name}`);
            if (r.html_url) window.open(r.html_url, '_blank', 'noopener');
            state.actions.delete(repo.id);
            setTimeout(route, 2500);
          } catch (e) {
            errorBox.textContent = e.message;
            submit.disabled = false;
          }
        },
      },
      h('h2', {}, `Run ${w.name}`),
      h('p', { class: 'muted' }, `${repo.full_name} · ${w.path.replace('.github/workflows/', '')}`),
      h('label', { class: 'field' }, h('span', {}, 'Branch or tag'), refInput, h('small', {}, 'Empty means the default branch.')),
      inputsBox,
      h('div', { class: 'form-foot' }, errorBox, h('button', { class: 'btn ghost', type: 'button', onclick: () => dialog.close() }, 'Cancel'), submit),
    ),
  );
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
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

async function renderRuns(seq, login, status) {
  status = status || 'all';
  const where = { login, section: 'runs' };
  shell(where, h('div', { class: 'loading' }, 'Loading…'));
  if (!state.me.accounts.length) return shell(where, onboarding());
  await loadRepos();
  const { acct, repos } = reposFor(login);
  if (login && !acct) return void (location.hash = '#/runs');
  if (seq !== renderSeq) return;

  const tableBox = h('div', {}, h('div', { class: 'loading' }, 'Loading runs…'));
  const progress = h('span', { class: 'muted small' });
  const filterHref = (s) => `#/runs?` + new URLSearchParams({ ...(login ? { account: login } : {}), ...(s !== 'all' ? { status: s } : {}) });
  const refresh = h('button', { class: 'btn', type: 'button', onclick: () => (state.actions.clear(), renderRuns(++renderSeq, login, status)) }, 'Refresh');
  shell(
    where,
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, acct ? `${acct.login} · Runs` : 'Runs'), h('div', { class: 'muted' }, 'Recent runs of every workflow, whatever started them.')), refresh),
    h('div', { class: 'chips filters' }, RUN_FILTERS.map(([k, label]) => h('a', { class: `chip${k === status ? ' on' : ''}`, href: filterHref(k) }, label)), progress),
    tableBox,
  );
  if (!repos.length) return tableBox.replaceChildren(h('p', { class: 'muted' }, 'No repositories here yet.'));

  const all = [];
  const errors = [];
  let done = 0;
  const draw = () => {
    const rows = all.filter((x) => runMatches(x.run, status)).sort((a, b) => b.run.created_at - a.run.created_at).slice(0, 100);
    tableBox.replaceChildren(
      errors.length ? h('div', { class: 'banner warn' }, `Could not read ${errors.length} ${errors.length === 1 ? 'repository' : 'repositories'}: ${errors[0]}`) : '',
      rows.length ? ghRunsTable(rows) : h('p', { class: 'muted' }, done < repos.length ? 'Loading runs…' : 'No runs match.'),
    );
  };
  await eachLimited(repos, 4, (r) => loadActions(r, false), (repo, data, err) => {
    if (seq !== renderSeq) return;
    done++;
    progress.textContent = done < repos.length ? `${done} of ${repos.length} repositories` : '';
    if (err) errors.push(`${repo.full_name}: ${err.message}`);
    else for (const run of data.runs) all.push({ repo, run });
    draw();
  });
}

function ghRunsTable(rows) {
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Result'), h('th', {}, 'Workflow'), h('th', {}, 'Trigger'), h('th', {}, 'Branch'), h('th', {}, 'Started'), h('th', {}, 'Took'), h('th', {}, 'By'))),
      h(
        'tbody',
        {},
        rows.map(({ repo, run: r }) =>
          h(
            'tr',
            {},
            h('td', {}, ghRunPill(r)),
            h('td', {}, h('a', { class: 'name', href: r.html_url, target: '_blank', rel: 'noopener' }, r.name || r.title), h('span', { class: 'sub' }, `${repo.full_name} · #${r.number}`)),
            h('td', { class: 'muted' }, eventLabel(r.event)),
            h('td', {}, r.branch ? h('code', {}, r.branch) : '—'),
            h('td', { class: 'num' }, when(r.started_at || r.created_at)),
            h('td', { class: 'num' }, duration(r)),
            h('td', { class: 'muted' }, r.actor || '—'),
          ),
        ),
      ),
    ),
  );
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
    h('div', { class: 'page-head' }, h('div', {}, h('div', { class: 'crumbs' }, h('a', { href: '#/' }, 'Schedules')), h('h1', {}, 'New schedule'))),
    prefill.cron && h('div', { class: 'banner info' }, 'Prefilled with the cron from this workflow’s ', h('code', {}, 'on: schedule'), ' (GitHub runs it in UTC). Once this works, remove that trigger so it doesn’t run twice.'),
    h('div', { class: 'card' }, scheduleForm({ account, prefill })),
  );
}

/** The create/edit form. With `schedule`, repo and workflow are fixed. */
function scheduleForm({ schedule, account, prefill = {} } = {}) {
  const editing = Boolean(schedule);
  const errorBox = h('span', { class: 'form-error', role: 'alert' });
  const inputsBox = h('div');
  const refInput = h('input', { type: 'text', value: schedule?.ref ?? '', placeholder: 'default branch', spellcheck: 'false' });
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
  const wfSel = h('select', { required: true, disabled: true });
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
    wfSel.disabled = true;
    wfSel.replaceChildren(h('option', {}, 'Loading workflows…'));
    try {
      const data = await api(`/repos/${repoId}/workflows`);
      workflows = data.workflows;
      refInput.placeholder = data.repo.default_branch;
      wfSel.replaceChildren(
        h('option', { value: '' }, workflows.length ? 'Choose a workflow' : 'No workflow with workflow_dispatch'),
        ...workflows.map((w) => h('option', { value: w.id, selected: w.id === selectId }, `${w.name} — ${w.path.replace('.github/workflows/', '')}`)),
      );
      wfSel.disabled = !workflows.length;
      wfHint.textContent = workflows.length
        ? 'Only workflows with a workflow_dispatch trigger on the default branch are listed.'
        : 'Add workflow_dispatch: under on: in a workflow file, push it, then reload this page.';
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

  const enabledBox = h('input', { type: 'checkbox', checked: true });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, editing ? 'Save changes' : 'Create schedule');

  const form = h(
    'form',
    {
      onsubmit: async (ev) => {
        ev.preventDefault();
        errorBox.textContent = '';
        submit.disabled = true;
        const body = { ref: refInput.value.trim(), inputs: collectInputs(inputsBox), cron: cronInput.value, timezone: tzSel.value };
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
    h('label', { class: 'field' }, h('span', {}, 'Branch or tag'), refInput, h('small', {}, 'The workflow runs from this ref. Empty means the default branch.')),
    inputsBox,
    !editing && h('label', { class: 'check' }, enabledBox, 'Start enabled'),
    h('div', { class: 'form-foot' }, errorBox, editing ? null : h('a', { class: 'btn ghost', href: '#/' }, 'Cancel'), submit),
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
    return h('label', { class: 'check' }, h('input', { type: 'checkbox', 'data-input': name, 'data-kind': 'boolean', checked: String(v) === 'true' }), name, hint);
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
  const [{ schedule: s, runs }] = await Promise.all([api(`/schedules/${id}`), loadRepos()]);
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
          toast('Dispatched');
          if (r.html_url) window.open(r.html_url, '_blank', 'noopener');
        }),
        act(s.enabled ? 'Pause' : 'Resume', async () => {
          await api(`/schedules/${s.id}`, { method: 'PATCH', body: { enabled: !s.enabled } });
        }),
        act('Delete', async () => {
          if (!confirm(`Delete the schedule for “${s.workflow_name}”? Its run history goes with it.`)) return;
          await api(`/schedules/${s.id}`, { method: 'DELETE' });
          toast('Deleted');
          location.hash = '#/';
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
          h('a', { href: `#/a/${encodeURIComponent(s.account)}` }, s.account),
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
    s.can_write && h('div', { class: 'card' }, h('h2', {}, 'Settings'), scheduleForm({ schedule: s })),
    h('h2', {}, 'Runs'),
    runs.length ? runsTable(runs, false) : h('p', { class: 'muted' }, 'No runs yet.'),
  );
}

boot();
