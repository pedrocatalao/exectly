// A chain's steps drawn as a flow, the path a run took, and the panel under Activity that shows them.

import { nextStep, runsAfter } from '../shared/rules.js';
import { chainChildren, chainRunPill, chainRunState, chainTrigger, WHEN_LANE } from './chains.js';
import { api, h, icon, infoTip, pill } from './core.js';
import { flowHeight, resizablePanel, spanOf } from './flow.js';
import { rel, when } from './format.js';
import { FLOW_TONE, ghState } from './status.js';

/** How a step of a run went: an icon kind and a word. A step the run never got to is "to come" while it runs, else "not needed" or "not run". */
export function chainStepState(steps, i, runStatus) {
  const st = steps[i];
  if (st.run) {
    if (st.run.error) return ['bad', 'not started'];
    const [tone, word] = ghState(st.run);
    return [FLOW_TONE[tone], tone === 'good' ? 'succeeded' : tone === 'queued' ? 'queued' : word];
  }
  const p = steps[st.parent];
  if (i > 0 && p?.run?.status === 'completed') {
    const chosen = runsAfter(st.when, p.run.conclusion);
    return chosen && runStatus === 'running' ? ['wait', 'to come'] : ['skip', chosen ? 'not run' : 'not needed'];
  }
  const above = i > 0 ? chainStepState(steps, st.parent, runStatus) : null;
  if (runStatus === 'running' && (!above || above[0] !== 'skip')) return ['wait', 'to come'];
  // Under a step that wasn't needed, nothing was.
  return ['skip', above?.[1] === 'not needed' ? 'not needed' : 'not run'];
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
export function chainFlow(steps, runStatus = null, edit = null) {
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
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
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
      t.setAttribute('x', String(x2 - 4));
      t.setAttribute('y', String(y1 === y2 ? y2 - 5 : y2 + 13));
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
export function runPath(steps) {
  const out = [];
  let cur = 0;
  while (cur >= 0 && steps[cur]) {
    out.push(cur);
    const r = steps[cur].run;
    if (!r || r.status !== 'completed') break;
    cur = nextStep(steps, cur, r.conclusion);
  }
  return out;
}

/**
 * The panel under Activity that shows the chain picked in Workflows: its steps, or the path a run took, with
 * dots to pick another run. A chain edited since its last run shows as it is now, until it runs again.
 * `ctx` is the page: what's selected, its chains, and whether it's still showing.
 */
export function chainFlowPanel(ctx) {
  const head = h('div', { class: 'flow-head' });
  const body = h('div', { class: 'flow-body' });
  const grip = h('div', { class: 'flow-grip', title: 'Drag to resize', 'aria-hidden': 'true' });
  const el = h('div', { class: 'flow-panel chain-flow', hidden: true }, grip, head, body);
  resizablePanel(el, grip, 'flowHeight');
  // What the panel shows: { id, a, steps, runId, followed }. runId null is the latest run, or the chain itself if
  // it was edited since; `followed` is a run seen going, which stays once it's done.
  let chainShown = null;
  let chainTimer = 0;
  let chainSeq = 0;
  const draw = () => {
    const a = ctx.sel.chain ? ctx.chains.find((x) => x.id === ctx.sel.chain) : null;
    if (a && el.hidden) el.style.height = flowHeight();
    el.hidden = !a;
    if (!a) {
      clearTimeout(chainTimer);
      chainShown = null;
      return;
    }
    const steps = JSON.stringify(a.steps);
    if (chainShown?.id !== a.id || chainShown.steps !== steps) chainShown = { id: a.id, a, steps, runId: null, followed: null };
    else chainShown.a = a;
    const runs = chainShown.a.runs.filter((r) => r.status !== 'skipped');
    const last = runs[0] || null;
    if (last?.status === 'running') chainShown.followed = last.id;
    // Edited since its last run: this version has no run to show yet.
    const edited = !!last && !last.latest;
    const now = edited && last.status !== 'running' && chainShown.followed !== last.id ? null : last;
    const run = (chainShown.runId && runs.find((r) => r.id === chainShown.runId)) || now;
    const pick = (r) => {
      chainShown.runId = r?.id ?? null;
      chainShown.followed = null;
      draw();
    };
    const dots = runs.slice(0, 8).reverse().map((r) => h('button', { type: 'button', class: `run-dot ${chainRunState(r)[0]}${r === run ? ' picked' : ''}`, title: `${chainRunState(r)[1]} · ${rel(r.started_at)}`, 'aria-label': `Show the run from ${rel(r.started_at)}`, onclick: () => pick(r) }));
    // The edited chain has a dot of its own, after its runs, to come back to.
    if (edited && last.status !== 'running') dots.push(h('button', { type: 'button', class: `run-dot unrun${run ? '' : ' picked'}`, title: 'Latest version · not run yet', 'aria-label': 'Show the latest version, not run yet', onclick: () => pick(null) }));
    // replaceChildren would print a false or null as text: only what's there goes in.
    head.replaceChildren(...[
      h('span', { class: 'flow-ttl' }, a.name),
      last && infoTip(run && !run.latest ? 'Older version' : 'Latest version'),
      run && pill(...chainRunPill(run)),
      h('span', { class: 'sub' }, run ? [when(run.started_at), ' · ', [run.kind === 'manual' ? `Run now${run.started_by ? ` by ${run.started_by}` : ''}` : `${run.steps[0]?.workflow_name} finished`, run.completed_at && run.completed_at - run.started_at >= 1000 ? `took ${spanOf(run.started_at, run.completed_at, 'completed')}` : ''].filter(Boolean).join(' · ')] : `${chainTrigger(a)} · ${last ? 'not run since it was edited' : 'no runs yet'}`),
      dots.length > 1 && h('span', { class: 'run-dots flow-runs', 'aria-label': 'Pick a run' }, dots),
      h('a', { class: 'flow-gh', href: `/chain/${a.id}` }, 'Details'),
    ].filter(Boolean));
    const keepX = body.scrollLeft;
    body.replaceChildren(chainFlow(run ? run.steps : a.steps, run?.status || null));
    body.scrollLeft = keepX;
    // A run going is followed until it's done.
    clearTimeout(chainTimer);
    if (run?.status === 'running') {
      const mine = ++chainSeq;
      chainTimer = setTimeout(async () => {
        if (mine !== chainSeq || !ctx.alive() || el.hidden) return;
        try {
          const { chain } = await api(`/chains/${a.id}`);
          if (mine !== chainSeq || !ctx.alive()) return;
          const i = ctx.chains.findIndex((x) => x.id === chain.id);
          if (i >= 0) ctx.chains[i] = chain;
          if (chain.runs[0]?.status !== 'running') return ctx.home.reloadSchedules();
        } catch {
          // read again on the next change
        }
        draw();
      }, 5000);
    }
  };
  return { el, draw };
}
