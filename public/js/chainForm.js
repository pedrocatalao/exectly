// The form for a new chain or a changed one.

import { chainFlow } from './chainFlow.js';
import { WHEN_WORDS } from './chains.js';
import { api, h, icon, infoTip, state, toast } from './core.js';
import { fetchActions } from './data.js';
import { navigate } from './router.js';
import { collectInputs, inputField, tagsField } from './scheduleForm.js';
import { branchPicker, scheduleChanged } from './schedules.js';

import { MAX_CHAIN_STEPS, MAX_NAME } from '../shared/rules.js';

/** Every workflow of a repo, as the workflows list has them (read once if the list hasn't yet). */
async function repoWorkflowsFor(repo) {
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
      off ? h('span', { class: 'badge' }, w.state !== 'active' ? w.state.replace(/_/g, ' ') : 'no workflow_dispatch') : used ? h('span', { class: 'badge' }, used) : !w.dispatchable && h('span', { class: 'badge', title: 'It starts the chain when it finishes; Run now can’t start it' }, 'no Run now'),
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
  // In a box that scrolls (a chain's step), the list floats over the page, below the field or above it, wherever there's more room.
  const scroller = () => box.closest('.chain-modal .chain-step');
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

/**
 * The chain's form, filling its modal without scrolling: the name and tags on
 * top, then the flow (scaled down to fit) and the picked step's editor (its
 * workflow, branch, inputs, and when it runs), half the room each. Clicking
 * a box picks the step to edit; a (+) beside one adds a step after it. Steps
 * are sent as a list, each after the one it follows, naming it.
 *
 * @param {{ chain?: any, account?: any, prefill?: { repoId?: number, workflowId?: number }, onCancel?: () => void }} [opts]
 */
export function chainForm({ chain, account, prefill = {}, onCancel } = {}) {
  const editing = Boolean(chain);
  const errorBox = h('span', { class: 'form-error', role: 'alert' });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, editing ? 'Save' : 'Create chain');
  const writable = (state.repos || []).filter((r) => r.can_write);
  const accounts = state.me.accounts.filter((a) => writable.some((r) => r.account_id === a.id));
  let accountId = editing ? chain.account_id : (accounts.find((a) => a.login === account) || accounts[0])?.id;
  const accountSel = h('select', {}, accounts.map((a) => h('option', { value: a.id, selected: a.id === accountId }, a.login)));
  const reposOfAccount = () => writable.filter((r) => r.account_id === accountId);
  const nameInput = h('input', { type: 'text', value: chain?.name ?? '', required: true, maxlength: MAX_NAME, placeholder: 'Release chain' });

  const graphBox = h('div', { class: 'chain-edit-graph' });
  const editorBox = h('div', { class: 'chain-editor' });
  let root = null;
  let selected = null;
  const order = { success: 0, failure: 1, always: 2 };
  /** The steps in the order they're sent: each one after the one it follows. */
  const all = () => {
    const out = [];
    const walk = (n) => {
      out.push(n);
      for (const c of [...n.kids].sort((x, y) => order[x.when] - order[y.when])) walk(c);
    };
    if (root) walk(root);
    return out;
  };
  /** What can still follow a step: one next step per result, or one either way. */
  const freeAfter = (n) => {
    const taken = n.kids.map((k) => k.when);
    if (taken.includes('always')) return [];
    return taken.length ? ['success', 'failure'].filter((w) => !taken.includes(w)) : ['success', 'failure', 'always'];
  };
  const draw = () => {
    const list = all();
    const steps = list.map((n) => {
      const v = n.picker.value;
      return { workflow_name: v?.w.name || '', repo: v?.repo.name || '', empty: !v, parent: n.parent ? list.indexOf(n.parent) : null, when: n.when };
    });
    graphBox.replaceChildren(
      chainFlow(steps, null, {
        selected: list.indexOf(selected),
        onSelect: (i) => select(list[i]),
        free: (i) => (list.length >= MAX_CHAIN_STEPS ? [] : freeAfter(list[i])),
        onAdd: (i, when) => {
          const kid = makeNode({}, list[i], when);
          list[i].kids.push(kid);
          select(kid);
          kid.picker.box.querySelector('.wf-combo').click();
        },
      }),
    );
    fit();
    list.forEach((n, i) => n.number(i));
    if (selected) selected.drawSeg();
    editorBox.replaceChildren(selected ? selected.card : '');
  };
  const select = (n) => {
    selected = n;
    draw();
  };
  /** The flow never scrolls: bigger than its half of the modal, it's drawn smaller. */
  let fitSize = '';
  const fit = () => {
    const g = graphBox.firstElementChild;
    if (!g || !graphBox.isConnected) return;
    fitSize = `${graphBox.clientWidth}x${graphBox.clientHeight}`;
    const k = Math.min(1, (graphBox.clientWidth - 2) / g.offsetWidth, (graphBox.clientHeight - 2) / g.offsetHeight);
    g.style.transformOrigin = '0 0';
    g.style.transform = k < 1 ? `scale(${k})` : '';
  };
  new ResizeObserver(() => requestAnimationFrame(() => `${graphBox.clientWidth}x${graphBox.clientHeight}` !== fitSize && fit())).observe(graphBox);

  const makeNode = (init = {}, parent = null, when = 'success') => {
    const n = { parent, when, kids: [] };
    const isTrigger = () => n.parent === null;
    const no = h('span', { class: 'step-no' });
    const seg = h('span', { class: 'seg', role: 'group', 'aria-label': 'Runs when the step before it' });
    n.drawSeg = () => {
      const taken = n.parent ? n.parent.kids.filter((k) => k !== n).map((k) => k.when) : [];
      seg.replaceChildren(
        ...WHEN_WORDS.map(([k, word]) => {
          // A step has one next step per result: one for success and one for failure, or one either way.
          const clash = taken.includes(k) || taken.includes('always') || (k === 'always' && taken.length > 0);
          return h('button', { type: 'button', 'data-k': k, class: k === n.when ? 'on' : '', disabled: clash && k !== n.when, title: clash ? 'Another step already follows this result' : null, onclick: () => ((n.when = k), draw()) }, word);
        }),
      );
    };
    const remove = h('button', { type: 'button', class: 'btn ghost small danger', onclick: () => {
      if (n.kids.length && !confirm('Remove this step and the steps after it?')) return;
      n.parent.kids.splice(n.parent.kids.indexOf(n), 1);
      select(n.parent);
    } }, icon('trash', 'glyph'), 'Remove step');
    const ref = branchPicker(null);
    const refHint = h('small');
    const inputsBox = h('div');
    const branchField = h('label', { class: 'field step-branch', hidden: true }, h('span', {}, 'Branch'), ref, refHint);
    // The trigger only: whether runs of code from another repo (pull requests from forks) start the chain too.
    n.outsideBox = !parent && h('input', { type: 'checkbox', role: 'switch', checked: !!chain?.trigger_outside });
    const outsideField =
      n.outsideBox &&
      h('label', { class: 'check step-outside', hidden: true }, n.outsideBox, 'Also run when triggered from outside its repo',
        infoTip('For example, pull requests from forks. Off, only runs from this repo start the chain.'));
    const details = h('div', { class: 'step-details', hidden: true }, inputsBox);
    const picker = workflowPicker({
      repos: reposOfAccount,
      trigger: isTrigger,
      sameAs: () => {
        const above = n.parent?.picker.value;
        return above ? { path: above.w.path, repoId: above.repo.id, workflowId: above.w.id } : null;
      },
      usedAt: (repoId, workflowId) => {
        const k = all().findIndex((x) => x !== n && x.picker.value?.repo.id === repoId && x.picker.value?.w.id === workflowId);
        return k < 0 ? null : k === 0 ? 'trigger' : `step ${k + 1}`;
      },
      onPick: (repo, w) => {
        ref.load(repo.id, n.pendingRef ?? '');
        n.pendingRef = null;
        refHint.textContent = isTrigger() ? 'Its runs on this branch start the chain' + (w.dispatchable ? ', and Run now starts it here.' : '.') : '';
        const entries = Object.entries(w.inputs || {});
        inputsBox.replaceChildren(
          !w.dispatchable
            ? h('p', { class: 'hint' }, 'It has no workflow_dispatch trigger, so Run now can’t start it: the chain starts only when it finishes.')
            : entries.length
              ? h('fieldset', {}, h('legend', {}, isTrigger() ? 'Inputs, for Run now' : 'Inputs'), entries.map(([name, spec]) => inputField(name, spec, n.pendingInputs?.[name])))
              : h('p', { class: 'hint' }, 'This workflow takes no inputs.'),
        );
        n.pendingInputs = null;
        details.hidden = false;
        branchField.hidden = false;
        if (outsideField) outsideField.hidden = false;
        if (root) draw(); // the box shows its name
      },
    });
    n.picker = picker;
    const head = h(
      'div',
      { class: 'chain-step-head' },
      no,
      parent ? h('span', { class: 'step-cond' }, h('span', { class: 'sub' }, 'runs when the step before it'), seg) : h('span', { class: 'sub' }, 'the chain starts when it finishes'),
      parent && h('span', { class: 'step-tools' }, remove),
    );
    n.card = h('div', { class: 'chain-step' }, head, h('div', { class: 'step-main' }, h('div', { class: 'field' }, h('span', {}, 'Workflow'), picker.box), branchField), outsideField, details);
    n.number = (i) => (no.textContent = i === 0 ? 'Trigger' : `Step ${i + 1}`);
    n.value = () => {
      const v = picker.value;
      return v && { repo_id: v.repo.id, workflow_id: v.w.id, ref: ref.value, inputs: v.w.dispatchable ? collectInputs(inputsBox) : {}, when: n.when };
    };
    n.reset = () => {
      picker.reset();
      details.hidden = true;
      branchField.hidden = true;
      if (outsideField) outsideField.hidden = true;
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

  accountSel.addEventListener('change', () => {
    accountId = Number(accountSel.value);
    for (const n of all()) n.reset();
    draw();
  });

  const form = h(
    'form',
    {
      class: 'chain-form',
      onsubmit: async (ev) => {
        ev.preventDefault();
        errorBox.textContent = '';
        const nodes = all();
        const missing = nodes.find((n) => !n.value());
        if (missing) {
          select(missing);
          errorBox.textContent = missing === root ? 'Pick the trigger workflow.' : `Pick a workflow for step ${nodes.indexOf(missing) + 1}.`;
          return;
        }
        // A required input left empty in a step that isn't shown: show it, so the browser can point at it.
        const invalid = nodes.find((n) => n.card.querySelector(':invalid'));
        if (invalid && invalid !== selected) {
          select(invalid);
          return form.reportValidity();
        }
        const steps = nodes.map((n) => ({ ...n.value(), parent: n.parent ? nodes.indexOf(n.parent) : null }));
        submit.disabled = true;
        const body = { name: nameInput.value, steps, tags: tags.value(), trigger_outside: root.outsideBox.checked };
        try {
          if (editing) {
            await api(`/chains/${chain.id}`, { method: 'PATCH', body });
            toast('Saved');
            scheduleChanged();
            navigate(`/chain/${chain.id}`);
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
      { class: 'page-head chain-form-head' },
      h('h1', {}, editing ? `Edit ${chain.name}` : 'New chain'),
      h('div', { class: 'actions' }, errorBox, !editing && h('label', { class: 'check' }, enabledBox, 'Enabled'), onCancel && h('button', { class: 'btn ghost', type: 'button', onclick: onCancel }, 'Cancel'), submit),
    ),
    h(
      'div',
      { class: `chain-top${editing ? '' : ' three'}` },
      h('label', { class: 'field' }, h('span', {}, 'Name'), nameInput),
      !editing && h('label', { class: 'field' }, h('span', {}, 'Organization'), accountSel),
      h('div', { class: 'field' }, h('span', {}, 'Tags'), tags.box),
    ),
    graphBox,
    editorBox,
  );

  if (editing && chain.steps.length) {
    const nodes = [];
    chain.steps.forEach((st, i) => {
      const parent = i === 0 ? null : nodes[st.parent];
      const n = makeNode(st, parent, i === 0 ? 'success' : st.when);
      nodes.push(n);
      if (parent) parent.kids.push(n);
    });
    root = nodes[0];
  } else {
    root = makeNode(prefill.repoId && prefill.workflowId ? { repo_id: prefill.repoId, workflow_id: prefill.workflowId } : {});
  }
  select(root);
  return form;
}
