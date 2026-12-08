'use strict';

// Exectly UI: plain DOM, no build step. Routes live in the hash:
//   #/            all schedules        #/a/<login>  one organization
//   #/new         new schedule         #/s/<id>     one schedule

const app = document.getElementById('app');
const state = { me: null, repos: null };
let renderSeq = 0;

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
  try {
    state.me = await api('/me');
  } catch {
    state.me = null;
  }
  route();
}
window.addEventListener('hashchange', route);

// ---------- layout ----------

function shell(activeLogin, ...content) {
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
        { class: 'side', 'aria-label': 'Organizations' },
        h('div', { class: 'side-title' }, 'Organizations'),
        h('a', { href: '#/', class: activeLogin === null ? 'active' : '' }, h('span', { class: 'all-icon' }, '✱'), 'All'),
        me.accounts.map((a) =>
          h(
            'a',
            { href: `#/a/${encodeURIComponent(a.login)}`, class: activeLogin === a.login ? 'active' : '', title: a.type },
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

// ---------- new / edit ----------

async function loadRepos() {
  if (!state.repos) state.repos = (await api('/repos')).repos;
  return state.repos;
}

async function renderNew(seq, params) {
  shell(params.get('account'), h('div', { class: 'loading' }, 'Loading…'));
  await loadRepos();
  if (seq !== renderSeq) return;
  shell(
    params.get('account'),
    h('div', { class: 'page-head' }, h('div', {}, h('div', { class: 'crumbs' }, h('a', { href: '#/' }, 'Schedules')), h('h1', {}, 'New schedule'))),
    h('div', { class: 'card' }, scheduleForm({ account: params.get('account') })),
  );
}

/** The create/edit form. With `schedule`, repo and workflow are fixed. */
function scheduleForm({ schedule, account } = {}) {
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
      list.map((r) => h('option', { value: r.id }, r.name)),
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
        workflows.map((w) => h('option', { value: w.id, selected: w.id === selectId }, `${w.name} — ${w.path.replace('.github/workflows/', '')}`)),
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
  const cronInput = h('input', { type: 'text', class: 'mono', value: schedule?.cron ?? '0 * * * *', required: true, spellcheck: 'false', autocomplete: 'off' });
  const tzSel = h('select', {}, timeZones().map((z) => h('option', { value: z, selected: z === (schedule?.timezone ?? localZone) }, z)));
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
  else fillRepos();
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
