// The main page's right pane: Activity, the runs of what's selected, with the run flow and chain panels under it.

import { activityRow, activityTable, RUN_FILTERS, runMatches, syncRows } from './activity.js';
import { chainFlowPanel } from './chainFlow.js';
import { api, h, icon, state, toast } from './core.js';
import { runFlowPanel } from './flow.js';
import { homeHref } from './router.js';

/**
 * Builds this part of the main page into `page`, which renderHome (home.js) shares between its parts:
 * what's selected and the data, as properties (`page.sel`), and each part's elements and functions.
 */
export function buildRunsPane(page) {
  const {
    acctOf, alive, backTo, dataFor, errors, go, needle, noOlder, olderByRepo, progress, repoOf,
    shownRepos, wfName
  } = page;
  const runTitle = h('div', { class: 'pane-title' });
  const statusChips = RUN_FILTERS.map(([k, label]) =>
    h('a', { class: 'chip', href: '/', 'data-status': k, onclick: (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return;
      ev.preventDefault();
      setStatus(k);
    } }, label),
  );
  const setStatus = (k) => {
    if (page.sel.status === k) return;
    page.sel = { ...page.sel, status: k };
    page.home.sel = page.sel;
    history.replaceState(null, '', homeHref(page.sel));
    state.homeHref = homeHref(page.sel);
    drawRuns(true);
  };
  const tbody = h('tbody', {});
  const table = activityTable(tbody);
  const runBanner = h('div', {});
  const runBody = h('div', {}, h('div', { class: 'loading' }, 'Loading runs…'));
  const more = h('button', { class: 'btn more-btn', type: 'button', onclick: () => showOlder() }, 'Show older');
  const moreRow = h('div', { class: 'more-row' }, more);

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
  /** The chain picked in Workflows, whichever of All, Scheduled or Chained is on. */
  const chainPicked = () => (page.sel.chain ? page.chains.find((x) => x.id === page.sel.chain) || null : null);
  /** The repos whose runs Activity lists: the ones shown, or with a chain picked, every repo it runs in. */
  const runRepos = () => {
    const a = chainPicked();
    return a ? page.filters.shown.filter((r) => a.repo_ids.includes(r.id)) : shownRepos();
  };
  const showOlder = async () => {
    more.disabled = true;
    more.textContent = 'Loading…';
    page.limit += 100;
    const want = runRepos().filter((r) => !noOlder.has(r.id) && dataFor.has(r.id));
    await Promise.all(
      want.map(async (repo) => {
        const mine = runsOf(repo);
        const before = mine.length ? Math.min(...mine.map((r) => r.created_at)) : Date.now();
        try {
          const older = await api(`/repos/${repo.id}/runs?before=${before}`);
          olderByRepo.set(repo.id, [...(olderByRepo.get(repo.id) || []), ...older.runs]);
          if (!older.more) noOlder.add(repo.id);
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
      c.classList.toggle('on', c.dataset.status === page.sel.status);
      c.href = homeHref({ ...page.sel, status: c.dataset.status });
    }
    const chained = page.sel.show === 'chained';
    const pickedChain = chainPicked();
    const wf = pickedChain ? null : page.sel.wf;
    runPane.classList.toggle('one-wf', Boolean(wf));
    const acct = acctOf();
    const repo = repoOf();
    // Out of a chain: to every chain's runs under Chained, else to the workflow its line is under.
    const unpick = chained ? 'Show every chain’s runs' : 'Show the workflow’s runs';
    runTitle.replaceChildren(
      ...(pickedChain
        ? [h('span', { class: 'ttl' }, pickedChain.name), h('button', { class: 'btn icon-btn clear', type: 'button', 'aria-label': unpick, title: unpick, onclick: () => go(chained ? { chain: null, wf: null } : { chain: null }) }, icon('close', 'glyph'))]
        : wf
        ? [h('span', { class: 'ttl' }, wfName(wf) || 'Workflow'), h('button', { class: 'btn icon-btn clear', type: 'button', 'aria-label': 'Show every workflow’s runs', title: 'Show every workflow’s runs', onclick: () => go({ wf: null }) }, icon('close', 'glyph'))]
        : [h('span', { class: 'ttl' }, 'Activity'), h('span', { class: 'muted scope' }, `${chained ? 'chains · ' : ''}${repo ? repo.full_name : acct ? acct.login : 'all repositories'}${needle() ? ` · “${page.sel.q.trim()}”` : ''}`)]),
    );
    const repos = runRepos();
    const shownErrors = repos.filter((r) => errors.has(r.id) && !dataFor.has(r.id));
    runBanner.replaceChildren(shownErrors.length ? h('div', { class: 'banner warn' }, `Could not read ${shownErrors.length} ${shownErrors.length === 1 ? 'repository' : 'repositories'}: ${errors.get(shownErrors[0].id)}`) : '');
    if (!repos.length) {
      tbody.replaceChildren();
      return runBody.replaceChildren(h('p', { class: 'muted pane-empty' }, 'No repositories here.'));
    }
    // Nothing picked, a search on: the runs of the workflows it leaves.
    const wanted = (id) => (wf ? id === wf : !page.matchedWfs || page.matchedWfs.has(id));
    // With a chain picked, its runs, across its workflows; else under Chained, only runs that were part of a chain.
    const inChains = (run) => (pickedChain ? (page.chainRuns.get(run.id) || []).includes(pickedChain.id) : !chained || page.chainRuns.has(run.id));
    const all = repos.flatMap((r) => runsOf(r).filter((run) => (pickedChain || wanted(run.workflow_id)) && inChains(run)).map((run) => ({ repo: r, run, ours: page.ourRun.get(run.id), step: page.stepByRun.get(run.id) })));
    const byName = new Map(repos.map((r) => [r.full_name, r]));
    const failedDispatches = !chained && !pickedChain && (page.sel.status === 'all' || page.sel.status === 'failed')
      ? page.refused
          .filter((r) => byName.has(`${r.owner}/${r.repo}`) && wanted(page.scheduleById.get(r.schedule_id)?.workflow_id))
          .map((r) => ({ repo: byName.get(`${r.owner}/${r.repo}`), refused: r, at: r.dispatched_at }))
      : [];
    // Running (and queued) runs first, then the newest.
    const matching = [...all.filter((x) => runMatches(x.run, page.sel.status)).map((x) => ({ ...x, at: x.run.created_at, live: x.run.status !== 'completed' })), ...failedDispatches].sort(
      (a, b) => Number(Boolean(b.live)) - Number(Boolean(a.live)) || b.at - a.at,
    );
    const rows = matching.slice(0, page.limit);
    // More to show: rows past the limit, or a repo not yet read back to its first run.
    moreRow.hidden = !(matching.length > page.limit || repos.some((r) => dataFor.has(r.id) && !noOlder.has(r.id)));
    if (!rows.length) {
      tbody.replaceChildren();
      return runBody.replaceChildren(h('p', { class: 'muted pane-empty' }, progress.busy ? 'Loading runs…' : pickedChain && page.sel.status === 'all' ? 'No recent runs of this chain.' : 'No runs match.'), moreRow);
    }
    if (!runBody.contains(table)) {
      runBody.replaceChildren(table, moreRow);
      animate = false;
    }
    const trs = rows.map(rowOf);
    for (const tr of trs) tr.classList.toggle('kbd-cursor', tr.dataset.key === page.runKey);
    syncRows(tbody, trs, animate);
    runFlow.update();
  };

  Object.assign(page, { setStatus, tbody, runFlow, chainPanel, runPane, runsOf, drawRuns });
}
