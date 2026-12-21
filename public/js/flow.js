// A run's flow: its jobs as boxes and lines, and the panel under Activity that shows it.

import { api, h, icon } from './core.js';
import { duration } from './format.js';
import { FLOW_TONE, ghRunPill, ghState } from './status.js';

/** "ok", "bad", "run", "wait" or "skip": a job's or step's state, from GitHub's status and conclusion. */
export function flowState(x) {
  return FLOW_TONE[ghState(x)[0]];
}

/** "12s", "3m 4s", "1h 2m": how long it took, or has taken so far. */
export function spanOf(start, end, status) {
  if (!start) return '';
  const s = Math.max(0, Math.round(((end || (status === 'completed' ? start : Date.now())) - start) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export function runTime(r) {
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
export function flowNodes(jobs, runJobs, run) {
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
export function flowGraph(nodes, onOpen) {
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
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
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

/** The height last dragged for the panel under Activity (a workflow's jobs, or a chain's flow). */
export const flowHeight = () => `${Number(localStorage.getItem('flowHeight')) || 260}px`;

/** A panel under a pane's list whose top edge drags to resize it; its height is kept for next time. */
export function resizablePanel(panel, grip, key) {
  const MIN = 120;
  panel.style.height = `${Number(localStorage.getItem(key)) || 260}px`;
  grip.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    const startY = ev.clientY;
    const startH = panel.offsetHeight;
    grip.setPointerCapture(ev.pointerId);
    const move = (e) => {
      const max = Math.max(MIN, panel.parentElement.clientHeight - 140);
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

/**
 * The panel under Activity that shows the picked workflow's jobs, or how the picked run went, job by job;
 * a job opens to its steps. `ctx` is the page: what's selected, the workflows and runs, and whether it's still showing.
 */
export function runFlowPanel(ctx) {
  const head = h('div', { class: 'flow-head' });
  const body = h('div', { class: 'flow-body' });
  const grip = h('div', { class: 'flow-grip', title: 'Drag to resize', 'aria-hidden': 'true' });
  const el = h('div', { class: 'flow-panel', hidden: true }, grip, head, body);
  resizablePanel(el, grip, 'flowHeight');
  let flowKey = null; // what the panel shows: a run (and its attempt) or a workflow file
  let flowCtx = null; // { repo, w, run }
  let flowData = null; // the server's answer: { path, jobs, run?, run_jobs? }
  let flowError = null;
  let flowJob = null; // the box whose steps are open
  let flowSeq = 0;
  let flowTimer = 0;
  /** The selected workflow, and the repo it's in. */
  const wfIn = (id) => {
    for (const repo of ctx.filters.shown) {
      const w = ctx.dataFor.get(repo.id)?.workflows.find((x) => x.id === id);
      if (w) return { repo, w };
    }
    return null;
  };
  /** Show what's selected: the picked run, or the workflow's own jobs. Fetches only when that changes. */
  const update = () => {
    // A chain picked shows its own flow here instead.
    const found = ctx.sel.wf && !ctx.sel.chain ? wfIn(ctx.sel.wf) : null;
    if (found && el.hidden) el.style.height = flowHeight();
    el.hidden = !found;
    if (!found) {
      clearTimeout(flowTimer);
      flowKey = flowCtx = flowData = flowJob = null;
      return;
    }
    const { repo, w } = found;
    const run = ctx.runKey?.startsWith('run-') ? ctx.runsOf(repo).find((r) => `run-${r.id}` === ctx.runKey && r.workflow_id === w.id) || null : null;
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
      if (mine !== flowSeq || !ctx.alive()) return;
      flowData = data;
    } catch (e) {
      if (mine !== flowSeq || !ctx.alive()) return;
      if (e.message === 'Signed out') return;
      flowError = e.message;
    }
    drawFlow();
    // A run still going is followed until it's done, while the panel shows it.
    if (run && flowData?.run && flowData.run.status !== 'completed') {
      flowTimer = setTimeout(() => mine === flowSeq && ctx.alive() && ctx.root.isConnected && !el.hidden && loadFlow(), 5000);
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
    head.replaceChildren(
      ...(run
        ? [
            h('span', { class: 'flow-ttl' }, `Run #${run.number}`),
            ghRunPill(run, ctx.stepByRun?.get(run.id)?.chain_id),
            h('span', { class: 'sub' }, [run.title, run.branch, runTime(run)].filter(Boolean).join(' · ')),
            h('a', { class: 'flow-gh', href: run.html_url, target: '_blank', rel: 'noopener' }, 'Open on GitHub ↗'),
          ]
        : [
            h('span', { class: 'flow-ttl' }, 'Jobs'),
            h('span', { class: 'sub' }, `${file} on ${repo.default_branch || 'the default branch'} · pick a run to see how it went`),
          ]),
    );
    if (flowError) return body.replaceChildren(h('p', { class: 'muted flow-empty' }, `Could not read the flow: ${flowError}`));
    if (!flowData) return body.replaceChildren(h('p', { class: 'muted flow-empty' }, 'Loading…'));
    const nodes = flowNodes(flowData.jobs, flowData.run ? flowData.run_jobs : null, flowData.run);
    if (!nodes.length) return body.replaceChildren(h('p', { class: 'muted flow-empty' }, 'No jobs to show for this workflow.'));
    const open = flowJob && nodes.find((n) => n.key === flowJob);
    if (!open) flowJob = null;
    const keepX = body.scrollLeft;
    const keepY = body.scrollTop;
    body.replaceChildren(open ? stepsView(open) : flowGraph(nodes, (n) => ((flowJob = n.key), drawFlow())));
    if (!open) [body.scrollLeft, body.scrollTop] = [keepX, keepY];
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
  return { el, update, closeSteps, get stepsOpen() { return flowJob !== null; } };
}
