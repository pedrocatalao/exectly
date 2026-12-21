// The main page: organizations and repos, workflows, and activity, with keyboard navigation.

import { activityRow, activityTable, RUN_FILTERS, runMatches, syncRows } from './activity.js';
import { chainFlowPanel } from './chainFlow.js';
import { chainCell, chainGear, chainNote, deleteChain } from './chains.js';
import { api, avatar, h, icon, pill, state, toast } from './core.js';
import { ENTRY, goLive, loadOverview, progressMeter, sameActions, showWhole } from './data.js';
import { runFlowPanel } from './flow.js';
import { absTime, eventLabel, rel, when } from './format.js';
import { noReposCard, onboarding, shell, workflowsHref } from './layout.js';
import { homeHref, route, showError } from './router.js';
import { loadRepos } from './scheduleForm.js';
import { deleteSchedule, enabledSwitch, inputPairs, newScheduleHref, sameTag, scheduleCell } from './schedules.js';
import { figures } from './stats.js';
import { lastRuns, runDots, runPill } from './status.js';
import { openEditDialog, openRunDialog, withDispatch } from './workflowFiles.js';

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

export async function renderHome(seq, sel, force = false) {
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
        if (shown && shown === state.home && seq === state.renderSeq) return shown.refresh();
        const again = ++state.renderSeq;
        state.quietSeq = again;
        renderHome(again, sel, true).catch((e) => again === state.renderSeq && e.message !== 'Signed out' && showError(e));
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
  if (seq !== state.renderSeq) return;
  const alive = () => seq === state.renderSeq;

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
    runFlow.update();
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
    if (runFlow.stepsOpen) return runFlow.closeSteps();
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
  // What the panels read from this page. These change as the page does, so most are getters.
  const page = {
    get sel() { return sel; },
    get filters() { return filters; },
    get schedules() { return schedules; },
    get chains() { return chains; },
    get stepByRun() { return stepByRun; },
    get runKey() { return runKey; },
    get root() { return root; },
    get home() { return home; },
    dataFor,
    alive,
    acctOf,
    norm,
    wfName,
    runsOf: (repo) => runsOf(repo),
  };
  // Under the runs, one at a time and one height for both: the picked workflow's jobs (or a run's), or the
  // chain picked in Workflows.
  const runFlow = runFlowPanel(page);
  const chainPanel = chainFlowPanel(page);
  const runPane = h(
    'section',
    { class: 'pane runs-pane', 'aria-label': 'Runs' },
    h('div', { class: 'pane-head' }, backTo('wfs', 'Back to workflows'), runTitle, h('div', { class: 'chips filters' }, statusChips)),
    h('div', { class: 'pane-scroll' }, runBanner, runBody),
    runFlow.el,
    chainPanel.el,
  );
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
    runFlow.update();
  };

  const figs = figures(page);
  const root = h('div', { class: 'home' }, figs.el, h('div', { class: 'panes' }, navPane, wfPane, runPane));

  let drawQueued = false;
  const drawAll = (animate = false) => {
    drawNav(animate);
    drawWorkflows(animate);
    drawRuns(animate);
    figs.drawUpNext();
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
  const ticker = setInterval(() => (alive() && root.isConnected ? (showUpdated(), figs.drawUpNext()) : clearInterval(ticker)), 15_000);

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
        chainPanel.draw();
      }
      drawRuns(scope || searched || retagged || prev.status !== sel.status || prev.chain !== sel.chain || prev.show !== sel.show);
      if (clicked) requestAnimationFrame(showClicked);
      // The figures follow the org and repo; arrow keys can step through several, so they wait a moment.
      if (prev.org !== sel.org || prev.repo !== sel.repo) {
        figs.drawUpNext();
        figs.loadSoon();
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
        chainPanel.draw();
      }
      figs.reload();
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
  chainPanel.draw();
  setLevel(level);
  await figs.load();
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
