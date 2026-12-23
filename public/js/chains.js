// Chains: their state, list entries, runs and the chain window.

import { chainStepState, runPath } from './chainFlow.js';
import { chainForm, repoWorkflowsFor } from './chainForm.js';
import { api, h, icon, listWords, pill, state, toast } from './core.js';
import { expectRun } from './data.js';
import { ask } from './dialogs.js';
import { spanOf } from './flow.js';
import { absTime, when } from './format.js';
import { modalState } from './modals.js';
import { homeHref } from './router.js';
import { loadRepos } from './scheduleForm.js';
import { scheduleChanged } from './schedules.js';
import { tile } from './stats.js';
import { PILL_TONE } from './status.js';
import { accountOf, openRunDialog } from './workflowFiles.js';

/** Delete a chain, after asking. Calls `gone` once it's deleted. */
export async function deleteChain(a, gone = null) {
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

// A workflow (the trigger) and what runs when it finishes, as a tree: each
// step runs when the one above it succeeds, fails, or either way. One row each
// under the Chains filter; its window has its steps, its runs, and its
// settings. Times stay with schedules: to run one at 09:00, schedule its trigger.

export const WHEN_WORDS = [
  ['success', 'succeeds'],
  ['failure', 'fails'],
  ['always', 'either way'],
];

export const WHEN_LANE = { success: 'ok', failure: 'bad', always: 'either' };

/** The steps that follow step i, success first. */
export function chainChildren(steps, i) {
  const order = { success: 0, failure: 1, always: 2 };
  return steps.map((st, k) => [st, k]).filter(([st, k]) => k > 0 && st.parent === i).sort((a, b) => order[a[0].when] - order[b[0].when]).map(([, k]) => k);
}

/** A chain run as a dot kind and a word. */
export function chainRunState(r) {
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

/** Which of its trigger's runs start it, if not all: "started by Exectly with target = dev". */
export function chainOnly(a) {
  if (!a.trigger_inputs) return '';
  const pairs = Object.entries(a.trigger_inputs).map(([k, v]) => `${k} = ${v}`);
  return `started by Exectly${pairs.length ? ` with ${listWords(pairs)}` : ''}`;
}

/** "When Build notes finishes (notes, main)": what starts it. */
export function chainTrigger(a) {
  const t = a.steps[0];
  return t ? `When ${t.workflow_name} finishes${a.trigger_inputs ? `, ${chainOnly(a)}` : ''} · ${t.repo}, ${a.trigger_branch}` : '';
}

const canStart = (a) => a.can_write && a.steps[0]?.dispatchable !== false;

export function chainGear(a) {
  return h('a', { class: 'row-icon', href: `/chain/${a.id}`, 'aria-label': 'Chain details', title: 'This chain: its settings and runs, and Run now, Pause and Delete' }, icon('gear', 'glyph'));
}

/** A chain on its trigger's row, like a schedule there: its name (what follows, on hover) and how it
 * last went. A click shows its flow under the list; the gear opens it. */
export function chainCell(a, tagLink = (t) => h('span', { class: 'stag' }, t)) {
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
      a.tags.length > 0 && h('span', { class: 'sched-tags' }, a.tags.map((t) => tagLink(t))),
    ),
  );
}

/** On a workflow's row: the chains it starts, or is a step of. */
export function chainNote(chainList) {
  return h(
    'span',
    { class: 'sub chain-note' },
    chainList.map(({ a, i }, k) => [k ? ', ' : '', i === 0 ? 'Starts ' : `Step ${i + 1} of `, h('a', { href: `/chain/${a.id}`, title: `${a.name}: ${a.steps_line}` }, a.name)]),
  );
}

/** The pill for a chain run: kind and word. */
export function chainRunPill(r) {
  const [kind, word] = chainRunState(r);
  return [PILL_TONE[kind], word.split(':')[0]];
}

/** The runs, one line each: how it went, when, how it started, and the path it took. */
export function chainRuns(a) {
  if (!a.runs.length) return h('p', { class: 'muted' }, a.steps[0] ? `No runs yet. It starts the next time ${a.steps[0].workflow_name} finishes on ${a.trigger_branch}${a.trigger_inputs ? `, ${chainOnly(a)}` : ''}.` : 'No runs yet.');
  return h(
    'div',
    { class: 'chain-runs' },
    a.runs.map((r) => {
      const by = r.kind === 'manual' ? `Started${r.started_by ? ` by ${r.started_by}` : ' by hand'}` : `${r.steps[0]?.workflow_name || 'The trigger'} finished`;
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

/** A chain's window. A refresh passes its form back in, so a Pause or a Run now doesn't lose what's being edited. */
export async function fillChainModal(dialog, id, form = null) {
  const body = dialog.querySelector('.modal-body');
  const [{ chain: a }] = await Promise.all([api(`/chains/${id}`), loadRepos()]);
  if (!dialog.isConnected) return;
  form = a.can_write ? form || chainForm({ chain: a }) : null;
  if (modalState?.dialog === dialog) {
    modalState.refresh = async () => {
      const top = dialog.scrollTop;
      await fillChainModal(dialog, id, form);
      dialog.scrollTop = top;
    };
  }
  const runsBox = h('div', {}, chainRuns(a));
  body.replaceChildren(...chainView(a, dialog, form, runsBox).filter((x) => x != null && x !== false));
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

function chainView(a, dialog, form, runsBox) {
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
          canStart(a) &&
          act('Run now', async () => {
            const repo = state.repos.find((r) => r.id === trig.repo_id);
            const w = repo && (await repoWorkflowsFor(repo)).find((x) => x.id === trig.workflow_id);
            if (!w?.dispatchable) throw new Error(`Exectly can’t start ${trig.workflow_name}: ${w ? 'it has no workflow_dispatch trigger any more' : 'it can’t be found any more'}`);
            openRunDialog(repo, w, a, () => {
              for (const id of a.repo_ids) {
                const other = state.repos.find((r) => r.id === id);
                if (other && other !== repo) expectRun(other);
              }
              scheduleChanged();
            });
            return false; // nothing has changed yet
          }, '', `Runs ${trig?.workflow_name}, and the rest follows`),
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
        a.tags.length > 0 && h('span', { class: 'sched-tags' }, a.tags.map((t) => h('a', { class: 'stag', href: homeHref({ org: a.account, tag: t }), title: `Show what’s tagged “${t}”` }, t))),
      ),
      actions,
    ),
    !a.enabled && h('div', { class: 'banner warn' }, a.paused_reason || `Paused: ${trig?.workflow_name} finishing doesn’t start it until you resume it.`),
    h(
      'div',
      { class: 'summary' },
      tile('Starts', trig ? `When ${trig.workflow_name} finishes` : '—', trig ? `${trig.owner}/${trig.repo} · on ${a.trigger_branch}${a.trigger_inputs ? ` · only if ${chainOnly(a)}` : ''}${canStart(a) ? ' · or Run now' : ''}` : ''),
      tile('Last run', last ? pill(...chainRunPill(last)) : 'never', last ? absTime(last.started_at) : ''),
      tile('Succeeded', done.length ? `${done.filter((r) => r.status === 'succeeded').length} of ${done.length}` : '—', done.length ? 'of its latest runs' : 'no finished runs yet'),
    ),
    form && h('div', { class: 'card' }, h('h2', {}, 'Settings'), form),
    h('h2', {}, 'Runs'),
    runsBox,
  ];
}

export async function fillNewChainModal(dialog, params) {
  const body = dialog.querySelector('.modal-body');
  await loadRepos();
  if (!dialog.isConnected) return;
  const repo = Number(params.get('repo')) ? state.repos.find((r) => r.id === Number(params.get('repo'))) : null;
  const account = repo ? accountOf(repo)?.login : params.get('account') || state.home?.sel.org;
  body.replaceChildren(
    h('div', { class: 'page-head' }, h('h1', {}, 'New chain')),
    h('div', { class: 'card' }, chainForm({ account, prefill: { repoId: repo?.id || null, workflowId: Number(params.get('workflow')) || null }, onCancel: () => dialog.close() })),
  );
}
