// The form for a new chain or a changed one.

import { chainFlow } from './chainFlow.js';
import { WHEN_WORDS } from './chains.js';
import { api, h, icon, infoTip, listWords, state, toast } from './core.js';
import { fetchActions } from './data.js';
import { notifyPicker } from './notify.js';
import { navigate } from './router.js';
import { collectInputs, inputField, tagsField } from './scheduleForm.js';
import { branchPicker, scheduleChanged } from './schedules.js';

import { MAX_CHAIN_STEPS, MAX_NAME, MAX_TAGS } from '../shared/rules.js';

/** The tallest the flow is drawn, in pixels, so the step under it stays in view. */
const MAX_FLOW_HEIGHT = 340;

/** Every workflow of a repo, as the workflows list has them (read once if the list hasn't yet). */
export async function repoWorkflowsFor(repo) {
  const have = state.actions.get(repo.id)?.data?.workflows;
  if (have) return have;
  return (await fetchActions(repo)).workflows;
}

/**
 * Picks a step's workflow from every workflow of the account's repos that this
 * person can push to: a search, the repos as groups, and first the workflows
 * with the same file as the step before, in the other repos.
 */
function workflowPicker({ repos, sameAs, usedAt, onPick, trigger = () => false }) {
  let picked = null; // { repo, w }
  const label = h('span', { class: 'ph' }, 'Pick a workflow…');
  const button = h('button', { type: 'button', class: 'wf-combo', 'aria-haspopup': 'listbox' }, label, icon('back', 'glyph chev'));
  const search = h('input', { type: 'search', placeholder: 'Search workflows', 'aria-label': 'Search workflows', autocomplete: 'off', spellcheck: 'false' });
  const list = h('div', { class: 'wf-options', role: 'listbox' });
  const panel = h('div', { class: 'wf-panel', hidden: true }, search, list);
  const box = h('div', { class: 'wf-picker' }, button, panel);
  const loaded = new Map(); // repo id → workflows, or an Error
  let loading = false;

  const load = async () => {
    if (loading) return;
    loading = true;
    const todo = repos().filter((r) => !loaded.has(r.id));
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const r = todo[i++];
        try {
          loaded.set(r.id, await repoWorkflowsFor(r));
        } catch (e) {
          loaded.set(r.id, e);
        }
        if (!panel.hidden) draw();
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    loading = false;
    if (!panel.hidden) draw();
  };

  const option = (r, w, showRepo) => {
    const file = w.path.replace('.github/workflows/', '');
    // The trigger starts the chain by finishing, so it needs no workflow_dispatch (only Run now does).
    const off = w.state !== 'active' || (!w.dispatchable && !trigger());
    const used = usedAt(r.id, w.id);
    return h(
      'div',
      {
        class: `wf-option${off ? ' off' : ''}`,
        role: 'option',
        title: off ? (w.state !== 'active' ? `This workflow is ${w.state.replace(/_/g, ' ')}` : 'It needs a workflow_dispatch trigger first: Run now or Schedule on its row offers to add it') : `${w.name} · ${r.full_name} · ${file}`,
        onclick: () => !off && pick(r, w),
      },
      h('div', {}, h('div', {}, w.name), h('div', { class: 'sub' }, showRepo ? `${r.full_name} · ${file}` : file)),
      off ? h('span', { class: 'badge' }, w.state !== 'active' ? w.state.replace(/_/g, ' ') : 'no workflow_dispatch') : used ? h('span', { class: 'badge' }, used) : !w.dispatchable && h('span', { class: 'badge', title: 'It starts the chain when it finishes; Run now can’t start it' }, 'no workflow_dispatch'),
    );
  };

  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const matches = (r, w) => !q || `${w.name} ${w.path} ${r.full_name}`.toLowerCase().includes(q);
    const out = [];
    const prev = sameAs();
    if (prev && !q) {
      const file = prev.path.split('/').pop();
      const same = repos().flatMap((r) => (loaded.get(r.id) instanceof Array ? loaded.get(r.id) : []).filter((w) => w.path.split('/').pop() === file && !(r.id === prev.repoId && w.id === prev.workflowId)).map((w) => [r, w]));
      if (same.length) out.push(h('div', { class: 'wf-group' }, 'Same file as the step above, in other repositories'), ...same.map(([r, w]) => option(r, w, true)));
    }
    for (const r of [...repos()].sort((a, b) => a.name.localeCompare(b.name))) {
      const ws = loaded.get(r.id);
      if (ws instanceof Error) {
        if (!q) out.push(h('div', { class: 'wf-group' }, r.full_name), h('div', { class: 'wf-option off' }, h('span', { class: 'sub' }, `Could not read its workflows: ${ws.message}`)));
        continue;
      }
      if (!ws) continue;
      const shown = ws.filter((w) => matches(r, w));
      if (shown.length) out.push(h('div', { class: 'wf-group' }, r.full_name), ...shown.map((w) => option(r, w, false)));
    }
    const pending = repos().filter((r) => !loaded.has(r.id)).length;
    if (pending) out.push(h('div', { class: 'wf-option off' }, h('span', { class: 'sub' }, `Reading ${pending} more ${pending === 1 ? 'repository' : 'repositories'}…`)));
    else if (!out.length) out.push(h('div', { class: 'wf-option off' }, h('span', { class: 'sub' }, q ? 'No workflow matches.' : 'No repositories you can push to here.')));
    list.replaceChildren(...out);
  };

  const outside = (ev) => !box.contains(ev.target) && close();
  // In a window, which scrolls, the list floats over the page, below the field or above it, wherever there's more room.
  const scroller = () => box.closest('.page-modal');
  const onScroll = (ev) => ev.target === scroller() && close();
  const place = () => {
    const r = button.getBoundingClientRect();
    const below = innerHeight - r.bottom - 12;
    const above = r.top - 12;
    const down = below >= 330 || below >= above;
    panel.classList.add('floating');
    Object.assign(panel.style, { left: `${r.left}px`, width: `${r.width}px`, top: down ? `${r.bottom + 4}px` : 'auto', bottom: down ? 'auto' : `${innerHeight - r.top + 4}px` });
    list.style.maxHeight = `${Math.max(120, Math.min(288, (down ? below : above) - 50))}px`;
  };
  const open = () => {
    panel.hidden = false;
    box.classList.add('open');
    draw();
    load();
    if (scroller()) {
      place();
      document.addEventListener('scroll', onScroll, true);
    }
    search.focus();
    document.addEventListener('pointerdown', outside, true);
  };
  const close = () => {
    panel.hidden = true;
    box.classList.remove('open');
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('scroll', onScroll, true);
  };
  const pick = (r, w) => {
    picked = { repo: r, w };
    label.className = '';
    label.replaceChildren(w.name, h('span', { class: 'sub' }, ` · ${r.full_name}`));
    close();
    onPick(r, w);
  };
  button.addEventListener('click', () => (panel.hidden ? open() : close()));
  search.addEventListener('input', draw);
  search.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      close();
      button.focus();
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      list.querySelector('.wf-option:not(.off)')?.click();
    }
  });
  return {
    box,
    get value() {
      return picked;
    },
    /** Show a workflow as picked, reading its repo's workflows first. */
    async set(repoId, workflowId) {
      const r = repos().find((x) => x.id === repoId);
      if (!r) return false;
      try {
        const ws = loaded.get(r.id) instanceof Array ? loaded.get(r.id) : await repoWorkflowsFor(r);
        loaded.set(r.id, ws);
        const w = ws.find((x) => x.id === workflowId);
        if (!w) return false;
        pick(r, w);
        return true;
      } catch {
        return false;
      }
    },
    reset() {
      picked = null;
      loaded.clear();
      label.className = 'ph';
      label.replaceChildren('Pick a workflow…');
    },
  };
}

/** Whether an input can hold a value. */
const fits = (spec, v) => (spec.type === 'boolean' ? v === 'true' || v === 'false' : spec.type === 'choice' ? spec.options.includes(v) : spec.type !== 'number' || !Number.isNaN(Number(v)));
/** The inputs to carry from one workflow to the one that replaces it: those set to something else than
 * their default, where the new workflow has an input of that name that can hold the value. */
function keptInputs(from, values, to) {
  const usual = (spec) => String(spec?.default ?? (spec?.type === 'boolean' ? 'false' : ''));
  return Object.fromEntries(Object.entries(values).filter(([name, v]) => to?.[name] && v !== usual(from?.[name]) && fits(to[name], v)));
}

/**
 * The trigger only: whether any of its runs start the chain, or just the ones Exectly started, and then only with
 * the inputs picked here (what the others were is free). `any` is what shows under the first choice.
 */
function startsAfter(initial, any) {
  let only = Boolean(initial);
  let w = null;
  let fields = new Map(); // name -> its field
  let gone = []; // saved ones the workflow doesn't take any more
  const name = `starts-after-${Math.random().toString(36).slice(2)}`;
  const radio = (value) => h('input', { type: 'radio', name, checked: only === value, onchange: () => ((only = value), draw()) });
  const anyRadio = radio(false);
  const onlyRadio = radio(true);
  const more = h('div', { class: 'starts-inputs' });
  const box = h(
    'fieldset',
    { class: 'modes starts-after', hidden: true },
    h('legend', {}, 'Starts after'),
    h('label', {}, anyRadio, ' Any run of this workflow'),
    any,
    h('label', {}, onlyRadio, ' Only runs started by Exectly ', infoTip('By a schedule here, or with Run now. A push, a pull request or a run started on GitHub doesn’t start the chain.')),
    more,
  );
  const add = (k, value) => {
    const el = inputField(k, { ...w.inputs[k], description: '', required: false }, value);
    const input = el.querySelector('[data-input]');
    if (input.type !== 'checkbox') input.required = true; // an empty one would mean nothing
    fields.set(k, el);
  };
  const draw = () => {
    anyRadio.checked = !only;
    onlyRadio.checked = only;
    onlyRadio.disabled = !w?.dispatchable;
    any.hidden = only;
    more.hidden = !only;
    if (!only) return more.replaceChildren(); // a hidden required field would block saving
    const rest = Object.keys(w?.inputs || {}).filter((k) => !fields.has(k));
    more.replaceChildren(
      gone.length ? h('p', { class: 'hint warn-text' }, `This workflow doesn’t take ${listWords(gone)} (any more).`) : '',
      ...[...fields].map(([k, el]) => h('div', { class: 'starts-input' }, el, h('button', { class: 'btn icon-btn', type: 'button', 'aria-label': `Remove ${k}`, title: 'Remove', onclick: () => (fields.delete(k), draw()) }, icon('trash', 'glyph')))),
      rest.length
        ? h('div', { class: 'notify-add' }, h('select', { 'data-placeholder': '+ Only with this input', onchange: (e) => (e.target.value && add(e.target.value), draw()) }, h('option', { value: '' }, '+ Only with this input'), rest.map((k) => h('option', { value: k }, k))))
        : '',
      fields.size && rest.length ? h('p', { class: 'hint' }, 'Inputs not listed here can be anything.') : '',
    );
  };
  return {
    box,
    /** Another workflow was picked: what it can't take is dropped. */
    set(next) {
      const had = w ? collectInputs(more) : initial || {};
      w = next;
      if (!w.dispatchable) only = false;
      fields = new Map();
      gone = [];
      for (const [k, v] of Object.entries(had)) {
        if (w.inputs?.[k] && fits(w.inputs[k], v)) add(k, v);
        else gone.push(`${k} = ${v}`);
      }
      box.hidden = false;
      draw();
    },
    value: () => (only ? collectInputs(more) : null),
  };
}

/**
 * The chain's form, in the same order as a schedule's: what runs, then its tags
 * and notifications. What runs is the flow (scaled down to fit) and, under it,
 * the picked step's editor (its workflow, branch, inputs, and when it runs; the
 * trigger has no inputs, as Run now asks for them). Clicking
 * a box picks the step to edit; a (+) beside one adds a step after it, or
 * connects a loose one. Removing a step, or cutting a line, leaves what came
 * after it loose: it can't be saved until it's connected or removed. Steps are
 * sent as a list, each after the one it follows, naming it.
 *
 * @param {{ chain?: any, account?: any, prefill?: { repoId?: number, workflowId?: number }, onCancel?: () => void }} [opts]
 */
export function chainForm({ chain, account, prefill = {}, onCancel } = {}) {
  const editing = Boolean(chain);
  const errorBox = h('span', { class: 'form-error', role: 'alert' });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, editing ? 'Save changes' : 'Create chain');
  const writable = (state.repos || []).filter((r) => r.can_write);
  const accounts = state.me.accounts.filter((a) => writable.some((r) => r.account_id === a.id));
  let accountId = editing ? chain.account_id : (accounts.find((a) => a.login === account) || accounts[0])?.id;
  const accountSel = h('select', {}, accounts.map((a) => h('option', { value: a.id, selected: a.id === accountId }, a.login)));
  const reposOfAccount = () => writable.filter((r) => r.account_id === accountId);
  const nameInput = h('input', { type: 'text', value: chain?.name ?? '', required: true, maxlength: MAX_NAME, placeholder: 'Release chain' });

  const graphBox = h('div', { class: 'chain-edit-graph' });
  const editorBox = h('div', { class: 'chain-editor' });
  // Every step, connected or not. A connected one has the step it follows as its `parent`; a loose one (its
  // step before was removed, or its line cut) has none, and is drawn beside `near`, still with what follows it.
  let nodes = [];
  let root = null;
  let selected = null;
  const order = { success: 0, failure: 1, always: 2 };
  const kidsOf = (n) => nodes.filter((k) => k.parent === n);
  const looseOnes = () => nodes.filter((n) => n !== root && !n.parent);
  const topOf = (n) => (n.parent ? topOf(n.parent) : n);
  const walk = (from, next) => {
    const out = [];
    const visit = (n) => {
      out.push(n);
      for (const c of next(n).sort((x, y) => order[x.when] - order[y.when])) visit(c);
    };
    if (from) visit(from);
    return out;
  };
  /** The connected steps, in the order they're sent: each one after the one it follows. */
  const all = () => walk(root, kidsOf);
  /** All the steps as they're drawn: a loose one comes after the step it's beside. */
  const drawn = () => walk(root, (n) => [...kidsOf(n), ...looseOnes().filter((k) => k.near === n)]);
  /** What can still follow a step: one next step per result, or one either way. */
  const freeAfter = (n) => {
    const taken = kidsOf(n).map((k) => k.when);
    if (taken.includes('always')) return [];
    return taken.length ? ['success', 'failure'].filter((w) => !taken.includes(w)) : ['success', 'failure', 'always'];
  };
  /** Take a step's line away: it stays where it is, with what follows it. */
  const cut = (n) => {
    n.near = n.parent;
    n.parent = null;
  };
  /** Connect a loose step (and what follows it) after another. */
  const connect = (n, to, when) => {
    // If that other step is itself in a loose piece drawn beside this one, that piece takes this one's place.
    const top = topOf(to);
    if (top !== root) for (let x = top; x; x = x.parent || x.near) if (x === n) top.near = n.near;
    Object.assign(n, { parent: to, near: null, when });
  };
  /** Take one step out. What followed it stays, loose, and moves up beside the step before. */
  const removeStep = (n) => {
    const before = n.parent || n.near;
    const after = kidsOf(n);
    after.forEach(cut);
    for (const k of looseOnes()) if (k.near === n) k.near = before;
    nodes = nodes.filter((x) => x !== n);
    change(after[0] || before);
  };
  const addStep = (parent, when) => {
    const n = makeNode({}, parent, when);
    nodes.push(n);
    return n;
  };
  const pickWorkflow = (n) => {
    change(n);
    n.picker.box.querySelector('.wf-combo').click();
  };
  const draw = () => {
    const list = drawn();
    const chained = all();
    const steps = list.map((n) => {
      const v = n.picker.value;
      return { workflow_name: v?.w.name || '', repo: v?.repo.name || '', empty: !v, parent: n === root ? null : list.indexOf(n.parent || n.near), when: n.when, cut: n !== root && !n.parent, loose: !chained.includes(n) };
    });
    graphBox.replaceChildren(
      chainFlow(steps, null, {
        selected: list.indexOf(selected),
        onSelect: (i) => select(list[i]),
        free: (i) => freeAfter(list[i]),
        canAdd: list.length < MAX_CHAIN_STEPS,
        /** The loose pieces that can follow step i: all but its own. */
        connectable: (i) =>
          list.flatMap((n, k) => (steps[k].cut && n !== topOf(list[i]) ? [{ k, name: steps[k].workflow_name || 'Step without a workflow', when: n.when, more: walk(n, kidsOf).length - 1 }] : [])),
        onAdd: (i, when) => pickWorkflow(addStep(list[i], when)),
        onConnect: (i, k, when) => (connect(list[k], list[i], when), change(list[k])),
        // The new step takes the line's condition; the one it was going to follows on success.
        onInsert: (k) => {
          const n = addStep(list[k].parent, list[k].when);
          Object.assign(list[k], { parent: n, when: 'success' });
          pickWorkflow(n);
        },
        onCut: (k) => (cut(list[k]), change(list[k])),
      }),
    );
    fit();
    for (const n of list) n.number(chained.indexOf(n));
    if (selected) selected.drawSeg();
    editorBox.replaceChildren(selected ? selected.card : '');
  };
  const select = (n) => {
    selected = n;
    draw();
  };
  /** After the steps changed: what the last try to save said may no longer hold. */
  const change = (n) => {
    errorBox.textContent = '';
    select(n);
  };
  /** The flow never scrolls: wider than the form, or taller than its share of the window, it's drawn smaller. */
  let fitWidth = 0;
  const fit = () => {
    const g = graphBox.firstElementChild;
    if (!g || !graphBox.isConnected) return;
    fitWidth = graphBox.clientWidth;
    const k = Math.min(1, (fitWidth - 2) / g.offsetWidth, MAX_FLOW_HEIGHT / g.offsetHeight);
    graphBox.style.height = `${Math.ceil(g.offsetHeight * k) + 2}px`;
    g.style.transformOrigin = '0 0';
    g.style.transform = k < 1 ? `scale(${k})` : '';
    g.style.setProperty('--fit', k); // its menus keep their size
  };
  new ResizeObserver(() => requestAnimationFrame(() => graphBox.clientWidth !== fitWidth && fit())).observe(graphBox);

  const makeNode = (init = {}, parent = null, when = 'success') => {
    const n = { parent, near: null, when };
    const isTrigger = () => !parent; // only the trigger is made without a step before it
    const no = h('span', { class: 'step-no' });
    const seg = h('span', { class: 'seg', role: 'group', 'aria-label': 'Runs when the step before it' });
    const cond = h('span', { class: 'step-cond' }, h('span', { class: 'sub' }, 'runs when the step before it'), seg);
    const looseHint = h('span', { class: 'sub' }, 'use a (+) to connect it, or remove it');
    const disconnect = h('button', { type: 'button', class: 'btn ghost small', title: 'Take its line away; it stays here, with what follows it', onclick: () => (cut(n), change(n)) }, 'Disconnect');
    n.drawSeg = () => {
      cond.hidden = disconnect.hidden = !n.parent;
      looseHint.hidden = Boolean(n.parent);
      const taken = n.parent ? kidsOf(n.parent).filter((k) => k !== n).map((k) => k.when) : [];
      seg.replaceChildren(
        ...WHEN_WORDS.map(([k, word]) => {
          // A step has one next step per result: one for success and one for failure, or one either way.
          const clash = taken.includes(k) || taken.includes('always') || (k === 'always' && taken.length > 0);
          return h('button', { type: 'button', 'data-k': k, class: k === n.when ? 'on' : '', disabled: clash && k !== n.when, title: clash ? 'Another step already follows this result' : null, onclick: () => ((n.when = k), draw()) }, word);
        }),
      );
    };
    const remove = h('button', { type: 'button', class: 'btn ghost small danger', onclick: () => removeStep(n) }, icon('trash', 'glyph'), 'Remove step');
    const ref = branchPicker(null);
    const refHint = h('small');
    const inputsBox = h('div');
    const branchField = h('label', { class: 'field step-branch', hidden: true }, h('span', {}, 'Branch'), ref, refHint);
    // The trigger only: whether runs of code from another repo (pull requests from forks) start the chain too.
    n.outsideBox = !parent && h('input', { type: 'checkbox', role: 'switch', checked: !!chain?.trigger_outside });
    const outsideField =
      n.outsideBox &&
      h('label', { class: 'check step-outside' }, n.outsideBox, 'Also run when triggered from outside its repo',
        infoTip('For example, pull requests from forks. Off, only runs from this repo start the chain.'));
    n.starts = !parent && startsAfter(chain?.trigger_inputs, outsideField);
    const details = h('div', { class: 'step-details', hidden: true }, inputsBox);
    let shown = null; // the workflow whose inputs are in the form
    const picker = workflowPicker({
      repos: reposOfAccount,
      trigger: isTrigger,
      sameAs: () => {
        const above = n.parent?.picker.value;
        return above ? { path: above.w.path, repoId: above.repo.id, workflowId: above.w.id } : null;
      },
      usedAt: (repoId, workflowId) => {
        const used = drawn().find((x) => x !== n && x.picker.value?.repo.id === repoId && x.picker.value?.w.id === workflowId);
        const k = all().indexOf(used);
        return !used ? null : k < 0 ? 'not connected' : k === 0 ? 'trigger' : `step ${k + 1}`;
      },
      onPick: (repo, w) => {
        // Replacing a workflow keeps the branch, if the new one's repo has it, and the inputs that were set, if it takes them.
        const branch = shown && ref.value;
        const inputs = n.pendingInputs || (shown ? keptInputs(shown.inputs, collectInputs(inputsBox), w.inputs) : {});
        shown = w;
        ref.load(repo.id, n.pendingRef ?? '').then(() => {
          if (branch && shown === w && !ref.value && [...ref.options].some((o) => o.value === branch)) ref.value = branch;
        });
        n.pendingRef = null;
        refHint.textContent = isTrigger() ? 'Its runs on this branch start the chain.' : '';
        const entries = Object.entries(w.inputs || {});
        inputsBox.replaceChildren(
          isTrigger()
            ? w.dispatchable ? '' : h('p', { class: 'hint' }, 'It has no workflow_dispatch trigger, so Exectly can’t start it: the chain starts when any of its runs finishes.')
            : entries.length
              ? h('fieldset', {}, h('legend', {}, 'Inputs'), entries.map(([name, spec]) => inputField(name, spec, inputs[name])))
              : h('p', { class: 'hint' }, 'This workflow takes no inputs.'),
        );
        n.pendingInputs = null;
        details.replaceChildren(inputsBox); // in place of the note that the last one can't be found
        details.hidden = isTrigger() && w.dispatchable;
        branchField.hidden = false;
        n.starts?.set?.(w);
        if (root) draw(); // the box shows its name
      },
    });
    n.picker = picker;
    const head = h(
      'div',
      { class: 'chain-step-head' },
      no,
      parent ? [cond, looseHint] : h('span', { class: 'sub' }, 'the chain starts when it finishes'),
      parent && h('span', { class: 'step-tools' }, disconnect, remove),
    );
    n.card = h('div', { class: 'chain-step' }, head, h('div', { class: 'step-main' }, h('div', { class: 'field' }, h('span', {}, 'Workflow'), picker.box), branchField), n.starts && n.starts.box, details);
    n.number = (i) => (no.textContent = i < 0 ? 'Not connected' : i === 0 ? 'Trigger' : `Step ${i + 1}`);
    n.value = () => {
      const v = picker.value;
      return v && { repo_id: v.repo.id, workflow_id: v.w.id, ref: ref.value, inputs: collectInputs(inputsBox), when: n.when };
    };
    n.reset = () => {
      picker.reset();
      shown = null;
      details.hidden = true;
      branchField.hidden = true;
      if (n.starts) n.starts.box.hidden = true;
      inputsBox.replaceChildren();
    };
    if (init.repo_id) {
      n.pendingRef = init.ref && init.ref !== state.repos.find((r) => r.id === init.repo_id)?.default_branch ? init.ref : '';
      n.pendingInputs = init.inputs || {};
      picker.set(init.repo_id, init.workflow_id).then((ok) => {
        if (!ok && editing) {
          details.replaceChildren(h('div', { class: 'banner warn' }, `${init.workflow_name} in ${init.owner}/${init.repo} can’t be found any more: pick it again or remove this step.`));
          details.hidden = false;
        }
      });
    }
    return n;
  };

  const tags = tagsField(chain?.tags || [], () => accountId);
  const enabledBox = h('input', { type: 'checkbox', role: 'switch', checked: true });
  const notify = notifyPicker(() => accountId, chain?.notify, ' They get the steps after the trigger; its schedule posts the trigger’s own runs.');

  accountSel.addEventListener('change', () => {
    accountId = Number(accountSel.value);
    for (const n of nodes) n.reset();
    notify.redraw();
    draw();
  });

  const form = h(
    'form',
    {
      class: 'chain-form',
      onsubmit: async (ev) => {
        ev.preventDefault();
        errorBox.textContent = '';
        const loose = drawn().find((n) => n !== root && !n.parent);
        if (loose) {
          select(loose);
          errorBox.textContent = `${loose.picker.value?.w.name || 'A step'} isn’t connected: connect it or remove it.`;
          return;
        }
        const chained = all();
        const missing = chained.find((n) => !n.value());
        if (missing) {
          select(missing);
          errorBox.textContent = missing === root ? 'Pick the trigger workflow.' : `Pick a workflow for step ${chained.indexOf(missing) + 1}.`;
          return;
        }
        // A required input left empty in a step that isn't shown: show it, so the browser can point at it.
        const invalid = chained.find((n) => n.card.querySelector(':invalid'));
        if (invalid && invalid !== selected) {
          select(invalid);
          return form.reportValidity();
        }
        const steps = chained.map((n) => ({ ...n.value(), parent: n.parent ? chained.indexOf(n.parent) : null }));
        submit.disabled = true;
        const body = { name: nameInput.value, steps, tags: tags.value(), trigger_outside: root.outsideBox.checked, trigger_inputs: root.starts.value(), notify: notify.value() };
        try {
          if (editing) {
            await api(`/chains/${chain.id}`, { method: 'PATCH', body });
            toast('Saved');
            scheduleChanged();
          } else {
            const { chain: created } = await api('/chains', { method: 'POST', body: { ...body, account_id: accountId, enabled: enabledBox.checked } });
            toast('Chain created');
            scheduleChanged();
            navigate(`/chain/${created.id}`);
          }
        } catch (e) {
          errorBox.textContent = e.message;
        } finally {
          submit.disabled = false;
        }
      },
    },
    h(
      'div',
      { class: editing ? '' : 'row' },
      !editing && h('label', { class: 'field' }, h('span', {}, 'Account'), accountSel),
      h('label', { class: 'field' }, h('span', {}, 'Name'), nameInput),
    ),
    graphBox,
    editorBox,
    h('div', { class: 'field' }, h('span', {}, 'Tags'), tags.box, h('small', {}, `Up to ${MAX_TAGS}: they show on its line in the list, and clicking one shows every schedule and chain that has it.`)),
    notify.box,
    !editing && h('label', { class: 'check' }, enabledBox, 'Start enabled'),
    h('div', { class: 'form-foot' }, errorBox, onCancel && h('button', { class: 'btn ghost', type: 'button', onclick: onCancel }, 'Cancel'), submit),
  );

  if (editing && chain.steps.length) {
    chain.steps.forEach((st, i) => nodes.push(makeNode(st, i === 0 ? null : nodes[st.parent], i === 0 ? 'success' : st.when)));
    root = nodes[0];
  } else {
    root = makeNode(prefill.repoId && prefill.workflowId ? { repo_id: prefill.repoId, workflow_id: prefill.workflowId } : {});
    nodes.push(root);
  }
  select(root);
  return form;
}
