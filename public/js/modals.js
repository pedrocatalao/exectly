// The modal that shows a schedule, or a new one, over the main page.

import { api, h, icon, state } from './core.js';
import { loadRepos, scheduleForm } from './scheduleForm.js';
import { scheduleView } from './schedules.js';
import { accountOf } from './workflowFiles.js';

// A schedule, or a new one, opens over the page; its address is in the hash,
// so links and Back open and close it. Closing it puts back the page's address.

export let modalState = null;

 // { key, dialog, refresh }

export function syncModal(modal) {
  if (modalState && modalState.key === modal?.key) return;
  if (modalState) {
    const { dialog } = modalState;
    modalState = null;
    dialog.close();
  }
  if (!modal) return;
  // The body takes the focus first, so no button starts out highlighted.
  const body = h('div', { class: 'modal-body', tabindex: '-1', autofocus: true }, h('div', { class: 'loading' }, 'Loading…'));
  const dialog = h('dialog', { class: 'dialog page-modal' });
  dialog.append(h('button', { class: 'btn icon-btn modal-close', type: 'button', 'aria-label': 'Close', title: 'Close', onclick: () => dialog.close() }, icon('close', 'glyph')), body);
  // A click on the backdrop (outside the body) closes it.
  dialog.addEventListener('click', (ev) => ev.target === dialog && dialog.close());
  const entry = { key: modal.key, dialog };
  modalState = entry;
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (modalState !== entry) return; // closed by a page change
    modalState = null;
    history.replaceState(null, '', state.homeHref || '#/');
  });
  document.body.append(dialog);
  dialog.showModal();
  modal.open(dialog).catch((e) => dialog.open && e.message !== 'Signed out' && body.replaceChildren(h('div', { class: 'banner bad' }, e.message)));
}

export async function fillScheduleModal(dialog, id) {
  const body = dialog.querySelector('.modal-body');
  const [{ schedule: s, runs, github }] = await Promise.all([api(`/schedules/${id}`), loadRepos()]);
  if (!dialog.isConnected) return;
  if (modalState?.dialog === dialog) {
    modalState.refresh = async () => {
      const top = dialog.scrollTop;
      await fillScheduleModal(dialog, id);
      dialog.scrollTop = top;
    };
  }
  // The workflow is picked underneath, so its runs are there when this closes.
  if (state.home && state.home.seq === state.renderSeq) {
    if (state.home.sel.wf !== s.workflow_id) state.home.reveal(s);
  } else state.pendingReveal = s;
  body.replaceChildren(...scheduleView(s, runs, github, dialog).filter((x) => x != null && x !== false));
}

export async function fillNewModal(dialog, params) {
  const body = dialog.querySelector('.modal-body');
  await loadRepos();
  if (!dialog.isConnected) return;
  // From a workflow's Schedule button: repo, workflow and maybe GitHub's cron are known.
  const prefill = {
    repoId: Number(params.get('repo')) || null,
    workflowId: Number(params.get('workflow')) || null,
    cron: params.get('cron'),
    timezone: params.get('tz'),
  };
  const repo = prefill.repoId ? state.repos.find((r) => r.id === prefill.repoId) : null;
  const account = repo ? accountOf(repo)?.login : params.get('account') || state.home?.sel.org;
  const fixed = Boolean(repo?.can_write && prefill.workflowId);
  const name = fixed ? state.home?.workflowName(prefill.workflowId) : null;
  body.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h('div', {}, fixed && h('div', { class: 'crumbs' }, repo.full_name), h('h1', {}, fixed ? `Schedule ${name || 'this workflow'}` : 'New schedule')),
    ),
    prefill.cron ? h('div', { class: 'banner info' }, 'Prefilled with the cron from this workflow’s ', h('code', {}, 'on: schedule'), ` (GitHub runs it in ${prefill.timezone || 'UTC'}).`) : '',
    h('div', { class: 'card' }, scheduleForm({ account, prefill, fixed, onCancel: () => dialog.close() })),
  );
}
