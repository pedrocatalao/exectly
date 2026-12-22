// The form for a new schedule or a changed one.

import { api, h, state, toast } from './core.js';
import { absTime, localZone, timeZones } from './format.js';
import { notifyPicker } from './notify.js';
import { navigate } from './router.js';
import { branchHint, branchPicker, sameTag, scheduleChanged } from './schedules.js';
import { openEditDialog } from './workflowFiles.js';

import { MAX_TAG_LENGTH, MAX_TAGS } from '../shared/rules.js';

export async function loadRepos() {
  if (!state.repos) state.repos = (await api('/repos')).repos;
  return state.repos;
}

/**
 * The create/edit form. With `schedule`, or `fixed` (a new schedule for the
 * workflow in `prefill`), repo and workflow are set and not shown.
 *
 * @param {{
 *   schedule?: any, account?: any, fixed?: boolean, onCancel?: () => void,
 *   prefill?: { repoId?: number, workflowId?: number, cron?: string, timezone?: string },
 * }} [opts]
 */
export function scheduleForm({ schedule, account, prefill = {}, fixed = false, onCancel } = {}) {
  const editing = Boolean(schedule);
  const errorBox = h('span', { class: 'form-error', role: 'alert' });
  const inputsBox = h('div');
  const refInput = branchPicker(null);
  if (schedule?.ref) refInput.append(h('option', { value: schedule.ref, selected: true }, schedule.ref));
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
  const wfSel = h('select', { required: true, disabled: true, 'data-placeholder': 'Choose a repository first' });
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
    refInput.load(repoId, schedule?.ref ?? '');
    wfSel.disabled = true;
    wfSel.replaceChildren(h('option', {}, 'Loading workflows…'));
    try {
      const data = await api(`/repos/${repoId}/workflows`);
      workflows = data.workflows;
      wfSel.replaceChildren(
        h('option', { value: '' }, workflows.length ? 'Choose a workflow' : 'No workflow with workflow_dispatch'),
        ...workflows.map((w) => h('option', { value: w.id, selected: w.id === selectId }, `${w.name} — ${w.path.replace('.github/workflows/', '')}`)),
      );
      wfSel.disabled = !workflows.length;
      wfHint.replaceChildren(
        workflows.length ? 'Only workflows with a workflow_dispatch trigger on the default branch are listed. ' : 'No workflow here has a workflow_dispatch trigger yet. ',
        'For any other workflow, use its Schedule button in the workflows list: Exectly adds the trigger first.',
      );
      if (selectId) renderInputs(values);
      refHint.update();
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
  wfSel.addEventListener('change', () => (renderInputs(), refHint.update()));
  const refHint = branchHint(refInput, () => (editing ? { repoId: schedule.repo_id, workflowId: schedule.workflow_id } : { repoId: Number(repoSel.value), workflowId: Number(wfSel.value) }));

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

  const accountId = () => (editing ? schedule.account_id : Number(accountSel.value));
  const notify = notifyPicker(accountId, schedule?.notify, ' They also get runs of this workflow you start from Exectly.');
  accountSel.addEventListener('change', notify.redraw);
  const tags = tagsField(schedule?.tags || [], accountId);

  const enabledBox = h('input', { type: 'checkbox', role: 'switch', checked: true });
  const removeCronBox = !editing && prefill.cron ? h('input', { type: 'checkbox', role: 'switch', checked: true }) : null;
  const submit = h('button', { class: 'btn primary', type: 'submit' }, editing ? 'Save changes' : 'Create schedule');

  const form = h(
    'form',
    {
      onsubmit: async (ev) => {
        ev.preventDefault();
        errorBox.textContent = '';
        submit.disabled = true;
        const body = { ref: refInput.value, inputs: collectInputs(inputsBox), cron: cronInput.value, timezone: tzSel.value, tags: tags.value(), notify: notify.value() };
        try {
          if (editing) {
            await api(`/schedules/${schedule.id}`, { method: 'PATCH', body });
            toast('Saved');
            scheduleChanged();
          } else {
            const { schedule: created } = await api('/schedules', {
              method: 'POST',
              body: { ...body, repo_id: Number(repoSel.value), workflow_id: Number(wfSel.value), enabled: enabledBox.checked },
            });
            toast('Schedule created');
            scheduleChanged();
            navigate(`/s/${created.id}`);
            if (removeCronBox?.checked) {
              const repo = state.repos.find((r) => r.id === created.repo_id);
              const wf = currentWorkflow();
              if (repo) openEditDialog(repo, { id: created.workflow_id, name: wf?.name, path: wf?.path }, 'remove_schedule');
            }
          }
        } catch (e) {
          errorBox.textContent = e.message;
        } finally {
          submit.disabled = false;
        }
      },
    },
    !editing &&
      !fixed &&
      h(
        'div',
        { class: 'row' },
        h('label', { class: 'field' }, h('span', {}, 'Account'), accountSel),
        h('label', { class: 'field' }, h('span', {}, 'Repository'), repoSel),
      ),
    !editing && !fixed && h('label', { class: 'field' }, h('span', {}, 'Workflow'), wfSel, wfHint),
    h(
      'div',
      { class: 'row' },
      h('label', { class: 'field' }, h('span', {}, 'Cron'), cronInput, h('small', {}, 'minute hour day month weekday')),
      h('label', { class: 'field' }, h('span', {}, 'Time zone'), tzSel, h('small', {}, 'Daylight saving is handled for you.')),
    ),
    h('div', { class: 'chips' }, presets.map(([label, expr]) => h('button', { type: 'button', class: 'chip', onclick: () => ((cronInput.value = expr), updatePreview()) }, label))),
    h('div', { style: 'height:0.75rem' }),
    preview,
    h('label', { class: 'field' }, h('span', {}, 'Branch'), refInput, refHint),
    inputsBox,
    h('div', { class: 'field' }, h('span', {}, 'Tags'), tags.box, h('small', {}, `Up to ${MAX_TAGS}, to tell this schedule apart: they show on its line in the list and in its notifications, and clicking one shows every schedule and chain that has it.`)),
    notify.box,
    !editing && h('label', { class: 'check' }, enabledBox, 'Start enabled'),
    removeCronBox && h('label', { class: 'check' }, removeCronBox, 'Then remove the cron from the workflow file, so GitHub doesn’t run it too (you’ll see the change first)'),
    h('div', { class: 'form-foot' }, errorBox, !editing && onCancel ? h('button', { class: 'btn ghost', type: 'button', onclick: onCancel }, 'Cancel') : null, submit),
  );

  if (editing) loadWorkflows(schedule.repo_id, schedule.workflow_id, schedule.inputs).then((loaded) => {
    if (loaded && !currentWorkflow()) inputsBox.replaceChildren(h('div', { class: 'banner warn' }, 'This workflow no longer has a workflow_dispatch trigger on the default branch, so dispatches will fail.'));
  });
  else {
    fillRepos();
    if (prefill.repoId && writable.some((r) => r.id === prefill.repoId)) {
      repoSel.value = String(prefill.repoId);
      loadWorkflows(prefill.repoId, prefill.workflowId).then((loaded) => {
        // Its picker isn't shown, so say here why it can't be scheduled.
        if (fixed && loaded && !currentWorkflow())
          inputsBox.replaceChildren(h('div', { class: 'banner warn' }, 'This workflow has no workflow_dispatch trigger on the default branch yet, so it can’t be scheduled.'));
      });
    }
  }
  return form;
}

/**
 * A schedule's tags, as chips: Enter or a comma adds what's typed, Backspace
 * in the empty box takes the last one off. It suggests the tags the account's
 * other schedules use, so `prod` doesn't turn into `production` next time.
 */
export function tagsField(initial, accountId) {
  let tags = [...initial];
  const list = h('datalist', { id: `tags-${Math.random().toString(36).slice(2)}` });
  const input = h('input', { type: 'text', class: 'tags-input', maxlength: MAX_TAG_LENGTH, list: list.id, autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Add a tag' });
  const chips = h('span', { class: 'tags-chips' });
  const box = h('div', { class: 'tags-field', onclick: (ev) => ev.target === box && input.focus() }, chips, input, list);
  const known = () => {
    const seen = new Map();
    for (const s of state.schedules || []) if (s.account_id === accountId()) for (const t of s.tags || []) if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  };
  const draw = () => {
    chips.replaceChildren(
      ...tags.map((t, i) =>
        h('span', { class: 'stag' }, t, h('button', { type: 'button', class: 'stag-x', 'aria-label': `Remove the tag ${t}`, title: 'Remove', onclick: () => ((tags = tags.filter((_, j) => j !== i)), draw(), input.focus()) }, '×')),
      ),
    );
    const full = tags.length >= MAX_TAGS;
    input.hidden = full;
    input.placeholder = tags.length ? '' : 'prod, eu-1, nightly…';
    list.replaceChildren(...known().filter((t) => !tags.some((x) => sameTag(x, t))).map((t) => h('option', { value: t })));
  };
  const add = () => {
    const raw = input.value.replace(/,/g, ' ').trim().replace(/\s+/g, ' ');
    input.value = '';
    if (!raw || tags.length >= MAX_TAGS || tags.some((t) => sameTag(t, raw))) return draw();
    // A tag the account already uses keeps its spelling.
    tags.push(known().find((t) => sameTag(t, raw)) || raw.slice(0, MAX_TAG_LENGTH));
    draw();
  };
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ',') {
      ev.preventDefault(); // Enter would send the form
      add();
    } else if (ev.key === 'Backspace' && !input.value && tags.length) {
      tags.pop();
      draw();
    }
  });
  // Picking a suggestion fills the box without a key: take it right away.
  input.addEventListener('input', (ev) => {
    if (ev.inputType === 'insertReplacementText' || (!ev.inputType && known().some((t) => t === input.value))) add();
  });
  input.addEventListener('blur', () => input.value.trim() && add());
  draw();
  return {
    box,
    /** The tags, with anything still typed. */
    value: () => {
      if (input.value.trim()) add();
      return tags;
    },
  };
}

export function inputField(name, spec, value) {
  const v = value ?? spec.default ?? '';
  const label = h('span', {}, name, spec.required ? ' *' : '');
  const hint = spec.description ? h('small', {}, spec.description) : null;
  if (spec.type === 'boolean') {
    return h('label', { class: 'check' }, h('input', { type: 'checkbox', role: 'switch', 'data-input': name, 'data-kind': 'boolean', checked: String(v) === 'true' }), name, hint);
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

export function collectInputs(box) {
  const out = {};
  for (const el of box.querySelectorAll('[data-input]')) {
    const name = el.getAttribute('data-input');
    if (el.getAttribute('data-kind') === 'boolean') out[name] = el.checked ? 'true' : 'false';
    else if (el.value !== '') out[name] = el.value;
  }
  return out;
}
