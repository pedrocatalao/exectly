// The main page's middle pane: the workflows (all, scheduled or chained, or by tag), and the search.

import { syncRows } from './activity.js';
import { chainCell, chainGear, chainNote, deleteChain } from './chains.js';
import { h, icon, pill, state } from './core.js';
import { eventLabel, when } from './format.js';
import { noReposCard, workflowsHref } from './layout.js';
import { homeHref, navigate } from './router.js';
import { deleteSchedule, enabledSwitch, inputPairs, newScheduleHref, sameTag, scheduleCell } from './schedules.js';
import { lastRuns, runDots, runPill } from './status.js';
import { openEditDialog, openRunDialog, withDispatch } from './workflowFiles.js';

/**
 * Builds this part of the main page into `page`, which renderHome (home.js) shares between its parts:
 * what's selected and the data, as properties (`page.sel`), and each part's elements and functions.
 */
export function buildWorkflowsPane(page) {
  const { alive, allInOrg, autoPick, backTo, dataFor, errors, go, itemMatches, needle, progress, shownRepos } = page;
  const scheduledCount = h('span', { class: 'count' });
  const chainCount = h('span', { class: 'count' });
  const showChips = [
    ['', 'All'],
    ['scheduled', 'Scheduled', scheduledCount],
    ['chained', 'Chained', chainCount],
  ].map(([k, label, extra]) =>
    h('a', { class: 'chip', href: '/', 'data-show': k, onclick: (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return;
      ev.preventDefault();
      setShow(k);
    } }, label, extra),
  );
  const setShow = (k) => {
    if (page.sel.show === k && !page.sel.tag) return;
    page.sel = { ...page.sel, show: k, tag: '' };
    page.home.sel = page.sel;
    history.replaceState(null, '', homeHref(page.sel));
    state.homeHref = homeHref(page.sel);
    drawWorkflows(true);
    // Under Chained, Activity shows only chain runs (with a chain picked, that chain's, under any of them).
    page.drawRuns(true);
  };
  /** Show only the schedules and chains with this tag ('' for all again), and the runs of their workflows. */
  const setTag = (t) => {
    if (t === page.sel.tag) return;
    page.sel = { ...page.sel, tag: t };
    page.home.sel = page.sel;
    history.replaceState(null, '', homeHref(page.sel));
    state.homeHref = homeHref(page.sel);
    drawWorkflows(true);
    page.drawRuns(true);
  };
  /** A tag on a schedule's or chain's line: a click shows only what has it, a second click all again. */
  const tagLink = (t) =>
    h('a', {
      class: `stag${sameTag(t, page.sel.tag) ? ' on' : ''}`,
      href: homeHref({ ...page.sel, tag: t }),
      title: sameTag(t, page.sel.tag) ? 'Show everything again' : `Show only what’s tagged “${t}”`,
      onclick: (ev) => {
        if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return;
        ev.preventDefault();
        setTag(sameTag(t, page.sel.tag) ? '' : t);
      },
    }, t);
  // The tag picked, next to All, Scheduled and Chained, with how many lines have it; a click clears it.
  const tagChip = h('a', { class: 'chip on tag-filter', href: '/', onclick: (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return;
    ev.preventDefault();
    setTag('');
  } });
  const drawTagChip = (count) => {
    tagChip.hidden = !page.sel.tag;
    if (!page.sel.tag) return;
    tagChip.href = homeHref({ ...page.sel, tag: '' });
    tagChip.title = 'Show everything again';
    tagChip.replaceChildren(icon('tag', 'glyph'), page.sel.tag, h('span', { class: 'count' }, String(count)), h('span', { class: 'x', 'aria-hidden': 'true' }, '×'));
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
    return page.chains.filter((x) => repos.some((r) => r.id === x.steps[0]?.repo_id));
  };
  /** With a tag picked, only the schedules and chains that have it (and the workflows they're of). */
  const tagged = (x) => !page.sel.tag || (x.tags || []).some((t) => sameTag(t, page.sel.tag));
  // Built items per repo, kept until its data, the schedules or the filter change,
  // so an update elsewhere doesn't rebuild (and unfocus) every item.
  const built = new Map();
  const itemsOf = (repo) => {
    const data = dataFor.get(repo.id);
    const key = `${page.sel.show}|${page.sel.tag}|${!page.sel.repo}|${page.schedVersion}`;
    const hit = built.get(repo.id);
    if (hit && hit.data === data && hit.key === key) return hit.items;
    const showRepo = !page.sel.repo;
    const mine = page.schedules.filter((s) => s.repo_id === repo.id && tagged(s));
    const schedsOf = (id) => (page.scheduleFor.get(id) || []).filter(tagged);
    /** The chains a workflow starts. */
    const startsOf = (id) => (page.chainsFor.get(id) || []).filter((x) => x.i === 0 && x.a.steps[0].repo_id === repo.id && tagged(x.a)).map((x) => x.a);
    let items;
    if (!data) items = page.sel.show === 'chained' ? [] : mine.map((s) => scheduledItem(repo, s, 'loading…', showRepo, tagLink));
    else {
      const known = new Set(data.workflows.map((w) => w.id));
      const { show, tag } = page.sel;
      const workflows = data.workflows.filter((w) =>
        show === 'chained' ? startsOf(w.id).length : show === 'scheduled' ? schedsOf(w.id).length : !tag || schedsOf(w.id).length || startsOf(w.id).length,
      );
      items = [
        ...workflows.map((w) => {
          const inChains = page.chainsFor.get(w.id) || [];
          // The tag hides its other lines, but its buttons still go by all it has.
          const has = { sched: page.scheduleFor.has(w.id), chain: inChains.some((x) => x.i === 0) };
          return workflowItem(repo, w, schedsOf(w.id), showRepo, data.runs, tagLink, inChains.filter((x) => x.i > 0 || tagged(x.a)), has);
        }),
        // A schedule whose workflow GitHub no longer lists (deleted or renamed) stays reachable.
        ...(page.sel.show === 'chained' ? [] : mine.filter((s) => !known.has(s.workflow_id)).map((s) => scheduledItem(repo, s, 'GitHub no longer lists this workflow', showRepo, tagLink))),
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
        // The chains it starts, by name and tags.
        ...(w ? startsOf(w.id).flatMap((a) => [a.name, ...(a.tags || [])]) : []),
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
      // With a tag picked, All goes without saying; Scheduled or Chained still narrows it.
      c.classList.toggle('on', c.dataset.show === page.sel.show && !(page.sel.tag && !page.sel.show));
      c.href = homeHref({ ...page.sel, show: c.dataset.show, tag: '' });
    }
    const repos = shownRepos();
    const inRepos = page.schedules.filter((s) => repos.some((r) => r.id === s.repo_id));
    scheduledCount.textContent = String(inRepos.length);
    const chainsHere = chainsShown();
    chainCount.textContent = String(chainsHere.length);
    drawTagChip([...(page.sel.show === 'chained' ? [] : inRepos), ...(page.sel.show === 'scheduled' ? [] : chainsHere)].filter(tagged).length);
    const shownErrors = repos.filter((r) => errors.has(r.id));
    wfProblems.replaceChildren(shownErrors.length ? h('div', { class: 'banner warn' }, `Could not read ${shownErrors.length} ${shownErrors.length === 1 ? 'repository' : 'repositories'}: ${errors.get(shownErrors[0].id)}`) : '');
    if (!repos.length) {
      page.matchedWfs = needle() || page.sel.tag ? new Set() : null;
      autoPick([]);
      return wfBody.replaceChildren(noReposCard(allInOrg()));
    }
    // The latest run first; workflows that never ran keep their order, at the end.
    const items = repos
      .flatMap(itemsOf)
      .filter(itemMatches)
      .sort((a, b) => Number(b.dataset.last) - Number(a.dataset.last));
    page.matchedWfs = needle() || page.sel.tag ? new Set(items.map((it) => Number(it.dataset.wf))) : null;
    for (const it of items) {
      it.classList.toggle('on', Number(it.dataset.wf) === page.sel.wf);
      for (const c of it.querySelectorAll('[data-chain]')) c.classList.toggle('on', Number(c.dataset.chain) === page.sel.chain);
    }
    autoPick(items);
    if (!items.length) {
      wfList.replaceChildren();
      return wfBody.replaceChildren(
        h('p', { class: 'muted pane-empty' }, needle() ? `No workflows match “${page.sel.q.trim()}”.` : page.sel.tag ? `${page.sel.show === 'chained' ? 'No chain' : page.sel.show === 'scheduled' ? 'No schedule' : 'Nothing'} here is tagged “${page.sel.tag}”.` : progress.busy ? 'Loading workflows…' : page.sel.show === 'scheduled' ? ['Nothing is scheduled here yet. Click ', h('strong', {}, 'Schedule'), ' next to a workflow under ', h('a', { href: homeHref({ ...page.sel, show: '' }) }, 'All'), '.'] : page.sel.show === 'chained' ? ['No workflow here starts a chain yet. Click ', h('strong', {}, 'Chain it'), ' next to a workflow under ', h('a', { href: homeHref({ ...page.sel, show: '' }) }, 'All'), '.'] : 'No workflows here.'),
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
   * Activity shows the chain's runs, not the workflow's. A click always picks: Esc goes back. */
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

  Object.assign(page, { setShow, wfList, wfPane, drawWorkflows });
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
          const text = /** @type {Text} */ (n).data.toLowerCase();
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
  return h('a', { class: 'row-icon', href: `/s/${s.id}`, 'aria-label': 'Schedule settings', title: 'This schedule: settings, runs and delays' }, icon('gear', 'glyph'));
}

function workflowItem(repo, w, scheds, showRepo, runs = [], tagLink = null, chainList = [], has = { sched: scheds.length > 0, chain: chainList.some((x) => x.i === 0) }) {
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
  const move = ghCron && !has.sched;
  const add =
    canRun &&
    h('a', {
      class: 'row-icon',
      'aria-label': move ? 'Move GitHub’s cron to Exectly' : has.sched ? 'Add another schedule' : 'Schedule',
      href: newScheduleHref(repo, w, move ? ghCron : null),
      onclick: (ev) => {
        if (w.dispatchable) return;
        ev.preventDefault();
        withDispatch(repo, w, 'Schedule', () => navigate(newScheduleHref(repo, w, move ? ghCron : null)));
      },
      title: move ? `Move GitHub’s cron to Exectly: schedule it here, prefilled with ${ghCron.cron} (${ghCron.timezone})` : has.sched ? 'Add another schedule for this workflow, say with other inputs' : 'Schedule it',
    }, icon(move ? 'move' : has.sched ? 'schedule-add' : 'schedule', 'glyph'));
  const run = canRun && h('button', { class: 'row-icon', type: 'button', 'aria-label': 'Run now', title: 'Run now, on a branch you pick', onclick: () => withDispatch(repo, w, 'Run now', (wf) => openRunDialog(repo, wf)) }, icon('run', 'glyph'));
  // A chain needs only the trigger to finish, so any workflow can start one.
  const chainIt =
    repo.can_write &&
    w.state === 'active' &&
    h('a', {
      class: 'row-icon',
      href: `/chain/new?repo=${repo.id}&workflow=${w.id}`,
      'aria-label': has.chain ? 'Add another chain' : 'Chain it',
      title: has.chain ? 'Another chain that starts when this workflow finishes' : 'Chain it: run other workflows when this one finishes',
    }, icon(has.chain ? 'chain-add' : 'chain', 'glyph'));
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
      !has.sched && (w.crons.length || !starts.length || (!w.dispatchable && !canRun)) && scheduleCell(w, null, canRun, removeCron, tagLink),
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
        starts.map((a) => h('div', { class: 'sched-line' }, h('div', { class: 'wf-info' }, chainCell(a, tagLink)), itemButtons(null, null, enabledSwitch(a, `/chains/${a.id}`, 'chain'), chainGear(a), trashButton(a, 'chain')))),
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
