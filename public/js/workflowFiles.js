// Run now with inputs, and changing a workflow file (with a diff).

import { api, h, runStarted, state, toast } from './core.js';
import { expectRun, refreshRepo } from './data.js';
import { editPermissionBanner } from './layout.js';
import { collectInputs, inputField } from './scheduleForm.js';
import { branchHint, branchPicker } from './schedules.js';

/**
 * Asks for the branch and inputs, and runs the workflow. With `chain`, it starts that chain by running its
 * trigger (this workflow): on the chain's branch, as its runs on another one don't start it. `started` is called once it has.
 */
export function openRunDialog(repo, w, chain = null, started = null) {
  const refInput = branchPicker(repo.default_branch);
  refInput.defaultBranch = repo.default_branch;
  const refHint = branchHint(refInput, () => ({ repoId: repo.id, workflowId: w.id }));
  if (!chain) refInput.load(repo.id);
  const inputsBox = h('div');
  const entries = Object.entries(w.inputs || {});
  // The inputs a chain starts only with are fixed: with others it isn't a run of that chain.
  const field = (name, spec) => {
    const fixed = chain?.trigger_inputs?.[name];
    const box = inputField(name, spec, fixed ?? chain?.steps[0].inputs?.[name]);
    if (fixed !== undefined) {
      box.querySelector('[data-input]').disabled = true;
      box.title = 'This chain only runs with this value';
    }
    return box;
  };
  if (entries.length) inputsBox.append(h('fieldset', {}, h('legend', {}, 'Inputs'), entries.map(([name, spec]) => field(name, spec))));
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
            const inputs = collectInputs(inputsBox);
            const r = chain
              ? await api(`/chains/${chain.id}/run`, { method: 'POST', body: { inputs } })
              : await api(`/repos/${repo.id}/workflows/${w.id}/dispatch`, { method: 'POST', body: { ref: refInput.value, inputs } });
            dialog.close();
            toast(chain ? `Started ${chain.name}` : runStarted(`Started ${w.name}`, r.html_url));
            expectRun(repo);
            started?.();
          } catch (e) {
            errorBox.textContent = e.message;
            submit.disabled = false;
          }
        },
      },
      h('h2', {}, `Run ${chain ? chain.name : w.name}`),
      chain
        ? h('p', { class: 'muted' }, 'Runs ', h('strong', {}, w.name), ` on ${chain.trigger_branch} first, then the rest of the chain.`)
        : h('p', { class: 'muted' }, `${repo.full_name} · ${w.path.replace('.github/workflows/', '')}`),
      !chain && h('label', { class: 'field' }, h('span', {}, 'Branch'), refInput, refHint),
      inputsBox,
      h('div', { class: 'form-foot' }, errorBox, h('button', { class: 'btn ghost', type: 'button', onclick: () => dialog.close() }, 'Cancel'), submit),
    ),
  );
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

export function accountOf(repo) {
  return state.me.accounts.find((a) => a.id === repo.account_id);
}

/**
 * Run now and Schedule need a workflow_dispatch trigger. A workflow without one
 * gets it first (after asking), then the action carries on.
 */
export function withDispatch(repo, w, action, then) {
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
export function openEditDialog(repo, w, change, next) {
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
