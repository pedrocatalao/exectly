// The main page: organizations and repos, workflows, and activity, with keyboard navigation.

import { api, h, icon, state, toast } from './core.js';
import { goLive, loadOverview, progressMeter, sameActions } from './data.js';
import { absTime, rel } from './format.js';
import { buildKeyboard } from './homeKeys.js';
import { applyRepoFilters, buildNavPane } from './homeNav.js';
import { buildRunsPane } from './homeRuns.js';
import { buildWorkflowsPane } from './homeWorkflows.js';
import { onboarding, shell } from './layout.js';
import { here, homeHref, navigate, showError } from './router.js';
import { loadRepos } from './scheduleForm.js';
import { figures } from './stats.js';

/** Narrow screens show one pane at a time (see .home[data-level] in style.css). */
export const narrowScreen = matchMedia('(max-width: 1099px)');

// Crossing into or out of one pane at a time shows rows again, which restarts their wave.
narrowScreen.addEventListener('change', () => state.home && requestAnimationFrame(() => syncWaves(state.home.root)));

/**
 * Everything on one page: the figures on top, then three panes. On the left
 * the organizations, and their repositories that have workflows; in the middle
 * the workflows of the repository picked (or of all); on the right the runs of
 * the workflow picked (or of all), with Exectly's delay where Exectly started
 * them. Each repo's workflows and runs come from GitHub (see loadOverview),
 * Exectly's schedules and dispatches from its database. Picking something
 * changes the address, and the page redraws in place from what it has.
 */
/** Put every selected row's wave on one clock (the page's), so a redraw that
 * re-inserts the row carries on the wave instead of restarting it. */
function syncWaves(root) {
  for (const el of root.querySelectorAll('.wf-item.on, .nav-item.on, tr.kbd-cursor')) {
    for (const a of el.getAnimations()) if (a.animationName === 'selected-wave' && a.startTime !== 0) a.startTime = 0;
  }
}

// The page's keyboard: Tab between panes, arrows within them, typing goes to the search.
// A modal keeps the browser's own keys (Tab through its fields, Esc closes it).
document.addEventListener('keydown', (ev) => {
  if (!state.home?.root.isConnected || document.querySelector('dialog[open]')) return;
  state.home.onKey(ev);
});

export async function renderHome(seq, sel, force = false) {
  // What the parts of the page share (the panes and the keyboard in homeKeys.js, homeNav.js, homeWorkflows.js and
  // homeRuns.js, the panels and the figures): what's selected and the data as properties, read when needed, so a
  // part always sees the current value; and each part's elements and functions, added as it's built.
  const page = { sel };
  state.home = null;
  if (!state.me.accounts.length) return shell({}, onboarding());
  const updated = h('span', { class: 'updated' });
  // Loading the repos shows here in place of when the page last heard from GitHub.
  const progress = progressMeter();
  // The selected organization's Slack and Google Chat channels.
  const notifyLink = h('a', { class: 'btn icon-btn notify-btn', href: '/notify', 'aria-label': 'Notifications', title: 'Notifications: Slack and Google Chat' }, icon('bell', 'glyph'));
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
        renderHome(again, page.sel, true).catch((e) => again === state.renderSeq && e.message !== 'Signed out' && showError(e));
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

  page.schedVersion = 0;
  page.chains = [];
  page.chainsFor = new Map(); // workflow id → [{ a, i }]: the chains it's a step of
  const takeChains = (list) => {
    page.chains = list;
    state.chains = list;
    page.chainsFor = new Map();
    for (const a of list) a.steps.forEach((st, i) => page.chainsFor.set(st.workflow_id, [...(page.chainsFor.get(st.workflow_id) || []), { a, i }]));
    page.schedVersion++;
  };
  takeChains(firstChains);
  const takeSchedules = (list, ours, steps = []) => {
    // GitHub runs that were chain steps, by GitHub run id: Activity says which chain started them.
    page.stepByRun = new Map(steps.filter((x) => !x.triggered).map((x) => [x.workflow_run_id, x]));
    // Every GitHub run that was part of a chain, its trigger included: what Activity shows under Chained.
    page.chainRuns = new Map();
    for (const x of steps) page.chainRuns.set(x.workflow_run_id, [...(page.chainRuns.get(x.workflow_run_id) || []), x.chain_id]);
    page.schedules = list;
    // A workflow can have several schedules (say one per server, told apart by inputs or tags).
    page.scheduleFor = new Map();
    for (const s of list) page.scheduleFor.set(s.workflow_id, [...(page.scheduleFor.get(s.workflow_id) || []), s]);
    state.schedules = list; // for the tags the schedule form suggests
    page.scheduleById = new Map(list.map((s) => [s.id, s]));
    // Exectly's record of each run it started, by GitHub run id: that's where the delay is.
    page.ourRun = new Map(ours.filter((r) => r.workflow_run_id).map((r) => [r.workflow_run_id, r]));
    // Dispatches GitHub refused never became GitHub runs; they're listed from Exectly's side.
    page.refused = ours.filter((r) => r.error);
    page.schedVersion++;
  };
  takeSchedules(firstSchedules, firstOurs, firstSteps);
  let lastRead = JSON.stringify([firstSchedules, firstOurs, firstSteps, firstChains]); // what reloadSchedules last took

  page.filters = applyRepoFilters(state.repos);
  const dataFor = new Map(); // repo id → GitHub's workflows and runs
  const errors = new Map();
  // "Show older" reads further back, a page per repo at a time, and shows 100 more rows.
  const olderByRepo = new Map();
  const noOlder = new Set(); // repos read back to their first run
  page.limit = 100;

  const norm = (x) => {
    const acct = x.org ? state.me.accounts.find((a) => a.login === x.org) : null;
    const repo = x.repo ? page.filters.shown.find((r) => r.id === x.repo && (!acct || r.account_id === acct.id)) : null;
    // A tag is a filter of its own, over everything: never with Scheduled or Chained.
    return { org: acct ? acct.login : null, repo: repo ? repo.id : null, wf: x.wf || null, chain: x.chain || null, show: x.tag ? '' : x.show || '', status: x.status || 'all', q: x.q || '', tag: x.tag || '' };
  };
  page.sel = norm(page.sel);
  const acctOf = () => (page.sel.org ? state.me.accounts.find((a) => a.login === page.sel.org) : null);
  const allInOrg = () => {
    const a = acctOf();
    return state.repos.filter((r) => !a || r.account_id === a.id);
  };
  const inOrg = () => {
    const a = acctOf();
    return page.filters.shown.filter((r) => !a || r.account_id === a.id);
  };
  const repoOf = () => (page.sel.repo ? page.filters.shown.find((r) => r.id === page.sel.repo) : null);
  const shownRepos = () => (repoOf() ? [repoOf()] : inOrg());
  // The search, over what each workflow shows: its name, org/repo and file.
  const needle = () => page.sel.q.trim().toLowerCase();
  const itemMatches = (it) => !needle() || it.dataset.find.includes(needle());
  page.matchedWfs = null; // the workflows the search leaves, for the runs pane
  // Typing arms the search's own pick: when one workflow is left, it's selected (autoWf),
  // and unselected again once the search leaves more. A click disarms it.
  page.armed = false;
  page.autoWf = null;
  // A repo is listed once it's known to have workflows, so the list grows as GitHub answers rather than
  // starting with every repo and shrinking. Until then only a scheduled, picked or failed repo shows.
  const hasWorkflows = (r) =>
    dataFor.has(r.id) ? dataFor.get(r.id).workflows.length > 0 || page.schedules.some((s) => s.repo_id === r.id) : page.schedules.some((s) => s.repo_id === r.id) || page.sel.repo === r.id || errors.has(r.id);
  const wfName = (id) => {
    for (const d of dataFor.values()) {
      const w = d.workflows.find((x) => x.id === id);
      if (w) return w.name;
    }
    return page.scheduleFor.get(id)?.[0].workflow_name || null;
  };

  // Narrow screens: the pane showing, and the one a click moves to.
  page.level = page.sel.wf ? 'runs' : page.sel.repo ? 'wfs' : 'nav';
  let pendingLevel = null;
  const setLevel = (l) => {
    page.level = l;
    root.dataset.level = l;
    root.querySelector(`.${l}-pane .pane-scroll`)?.scrollTo?.(0, 0);
  };
  const go = (next, lvl) => {
    page.armed = false;
    if ('wf' in next) page.autoWf = null;
    const href = homeHref(norm({ ...page.sel, ...next }));
    if (href === here()) return void (lvl && setLevel(lvl));
    pendingLevel = lvl || null;
    navigate(href);
  };
  const link = (next, lvl, cls, ...kids) =>
    h(
      'a',
      {
        class: cls,
        href: homeHref(norm({ ...page.sel, ...next })),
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
    pendingLevel = page.level; // a narrow screen keeps the pane it shows
    home.select(next);
  };
  Object.assign(page, {
    progress, notifyLink, alive, dataFor, errors, olderByRepo, noOlder, norm, acctOf, allInOrg, inOrg,
    repoOf, shownRepos, needle, itemMatches, hasWorkflows, wfName, setLevel, go, link, quietSelect
  });
  buildKeyboard(page);
  buildNavPane(page);
  buildWorkflowsPane(page);
  buildRunsPane(page);
  const {
    chainPanel, drawNav, drawRuns, drawToggles, drawWorkflows, navPane, onClickDone, onKey, onPointer,
    runPane, searchBox, showClicked, wfPane
  } = page;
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
    page.filters = applyRepoFilters(state.repos);
    drawToggles();
    page.sel = norm(page.sel);
    home.sel = page.sel;
    const unloaded = page.filters.shown.filter((r) => !dataFor.has(r.id) && !errors.has(r.id));
    goLive(seq, page.filters.shown, onData);
    drawAll(true);
    if (unloaded.length) loadAll(unloaded);
  };

  const home = {
    seq,
    root,
    sel: page.sel,
    /** Show what `next` picks (from the address). */
    select(next) {
      const prev = page.sel;
      page.sel = norm(next);
      home.sel = page.sel;
      const lvl = pendingLevel;
      pendingLevel = null;
      setLevel(lvl || (page.sel.wf ? 'runs' : page.sel.repo ? 'wfs' : 'nav'));
      const scope = prev.org !== page.sel.org || prev.repo !== page.sel.repo || prev.wf !== page.sel.wf;
      const searched = prev.q !== page.sel.q;
      drawNav(prev.org !== page.sel.org);
      const retagged = prev.tag !== page.sel.tag;
      drawWorkflows(scope || searched || retagged || prev.show !== page.sel.show);
      if (prev.chain !== page.sel.chain || prev.show !== page.sel.show) {
        drawWorkflows();
        chainPanel.draw();
      }
      drawRuns(scope || searched || retagged || prev.status !== page.sel.status || prev.chain !== page.sel.chain || prev.show !== page.sel.show);
      if (page.clicked) requestAnimationFrame(showClicked);
      // The figures follow the org and repo; arrow keys can step through several, so they wait a moment.
      if (prev.org !== page.sel.org || prev.repo !== page.sel.repo) {
        figs.drawUpNext();
        figs.loadSoon();
      }
    },
    /** A schedule's modal opened: pick its workflow underneath, for when it closes. */
    reveal(s) {
      const next = { ...page.sel, org: page.sel.org && page.sel.org !== s.account ? null : page.sel.org, repo: page.sel.repo && page.sel.repo !== s.repo_id ? s.repo_id : page.sel.repo, wf: s.workflow_id, chain: null };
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
          loadAll(page.filters.shown, { force: true }),
        ]);
      } finally {
        refreshing = false;
      }
    },
    workflowName: wfName,
    onKey,
  };
  Object.assign(page, { root, onToggle, home });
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
  setLevel(page.level);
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
  goLive(seq, page.filters.shown, onData);
  await loadAll(page.filters.shown, { force });
}
