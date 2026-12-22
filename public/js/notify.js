// Notification channels (Slack, Google Chat) and the picker on a schedule or a chain.

import { MAX_NAME } from '../shared/rules.js';
import { api, h, icon, state, toast } from './core.js';
import { rel } from './format.js';
import { loadRepos } from './scheduleForm.js';

// Slack and Google Chat channels, per account. Each schedule and each chain
// picks its own in its settings, and what it posts there.

const KINDS = { slack: 'Slack', gchat: 'Google Chat' };

const NOTIFY_EVENTS = [
  ['started', 'Started'],
  ['succeeded', 'Succeeded'],
  ['failed', 'Failed'],
];

const KIND_HELP = {
  slack: 'In Slack, add an incoming webhook to the channel (an app with Incoming Webhooks turned on) and paste its URL.',
  gchat: 'In Google Chat, open the space, then Apps & integrations → Webhooks → Add webhook, and paste its URL.',
};

const counted = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;

function kindIcon(kind) {
  return h('span', { class: `dest-icon ${kind}`, title: KINDS[kind] }, icon(kind, 'glyph'));
}

async function loadDestinations() {
  const { destinations } = await api('/destinations');
  state.destinations = destinations;
  return destinations;
}

export async function fillNotifyModal(dialog, params) {
  const body = dialog.querySelector('.modal-body');
  await Promise.all([loadRepos(), loadDestinations()]);
  if (!dialog.isConnected) return;
  const accounts = state.me.accounts;
  let account = accounts.find((a) => a.login === params.get('org')) || accounts[0];
  let editing = null; // a destination's id, or 'new'

  const draw = () => {
    const list = state.destinations.filter((d) => d.account_id === account.id);
    const canAdd = (state.repos || []).some((r) => r.account_id === account.id && r.can_write);
    if (editing === null && !list.length && canAdd) editing = 'new';
    const head = h(
      'div',
      { class: 'page-head notify-head' },
      h(
        'div',
        {},
        h('h1', {}, 'Notifications'),
        h('div', { class: 'muted' }, 'Slack and Google Chat channels for ', h('b', {}, account.login), '. Each schedule and chain picks its channels, and what it posts there, in its settings.'),
      ),
      canAdd && editing !== 'new' && h('button', { class: 'btn', type: 'button', onclick: () => ((editing = 'new'), draw()) }, '+ Add'),
    );
    const switcher =
      accounts.length > 1 &&
      h(
        'div',
        { class: 'chips notify-orgs' },
        accounts.map((a) =>
          h('button', { type: 'button', class: `chip${a.id === account.id ? ' on' : ''}`, onclick: () => {
            account = a;
            editing = null;
            history.replaceState(null, '', `/notify?org=${encodeURIComponent(a.login)}`);
            draw();
          } }, a.login),
        ),
      );
    const rows = list.map((d) => (editing === d.id ? destinationForm(d) : destinationRow(d)));
    if (editing === 'new') rows.push(destinationForm(null));
    if (!rows.length) rows.push(h('p', { class: 'muted dest-empty' }, canAdd ? '' : 'No channels here yet. Someone who can push to a repository of this account can add one.'));
    body.replaceChildren(...[head, switcher, h('div', { class: 'card dest-list' }, rows)].filter(Boolean));
  };

  const saved = async () => {
    editing = null;
    await loadDestinations();
    if (dialog.isConnected) draw();
  };

  const destinationRow = (d) => {
    const facts = [
      KINDS[d.kind],
      counted(d.schedules, 'schedule'),
      d.chains ? counted(d.chains, 'chain') : null,
      d.blocked ? `${d.blocked} in repositories you can’t push to` : null,
      d.url_hint,
    ].filter(Boolean);
    const lockWhy = d.can_use
      ? 'It posts for schedules or chains in repositories you can’t push to, so you can’t change it. You can still use it, or add another.'
      : 'You need push access to a repository of this account to change its notifications.';
    return h(
      'div',
      { class: 'dest-row' },
      kindIcon(d.kind),
      h(
        'div',
        { class: 'dest-main' },
        h('div', { class: 'dest-name' }, d.name),
        h('div', { class: 'dest-sub' }, facts.join(' · ')),
        d.updated_by && h('div', { class: 'dest-sub' }, `Changed ${rel(d.updated_at)} by ${d.updated_by}`),
      ),
      d.can_use && h('button', { class: 'btn small', type: 'button', onclick: (ev) => sendTest(ev.currentTarget, { id: d.id }) }, 'Send test'),
      d.can_change
        ? h('button', { class: 'btn icon-btn', type: 'button', 'aria-label': `Edit ${d.name}`, title: 'Edit', onclick: () => ((editing = d.id), draw()) }, icon('edit', 'glyph'))
        : h('span', { class: 'dest-lock', title: lockWhy, 'aria-label': lockWhy, role: 'img' }, icon('lock', 'glyph')),
    );
  };

  const destinationForm = (d) => {
    let kind = d?.kind || 'slack';
    const error = h('span', { class: 'form-error', role: 'alert' });
    const help = h('small', {}, KIND_HELP[kind]);
    const name = h('input', { type: 'text', value: d?.name || '', placeholder: kind === 'slack' ? '#deploys' : 'Releases space', maxlength: MAX_NAME, required: true, autocomplete: 'off' });
    const url = h('input', {
      type: 'url',
      class: 'mono',
      placeholder: d ? 'Paste a new URL to replace it' : kind === 'slack' ? 'https://hooks.slack.com/services/…' : 'https://chat.googleapis.com/v1/spaces/…',
      required: !d,
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const kindChips = h(
      'div',
      { class: 'chips' },
      Object.entries(KINDS).map(([k, label]) =>
        h('button', { type: 'button', class: `chip${k === kind ? ' on' : ''}`, 'data-kind': k, onclick: () => {
          kind = k;
          kindChips.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c.dataset.kind === k));
          help.textContent = KIND_HELP[k];
          if (!d) url.placeholder = k === 'slack' ? 'https://hooks.slack.com/services/…' : 'https://chat.googleapis.com/v1/spaces/…';
          if (!d) name.placeholder = k === 'slack' ? '#deploys' : 'Releases space';
          // Another service needs its own URL.
          url.required = !d || k !== d.kind;
        } }, label),
      ),
    );
    const busy = async (btn, fn) => {
      error.textContent = '';
      btn.disabled = true;
      try {
        await fn();
      } catch (e) {
        error.textContent = e.message;
      } finally {
        btn.disabled = false;
      }
    };
    const test = h('button', { class: 'btn', type: 'button', onclick: (ev) => {
      if (!url.value && d) return sendTest(ev.currentTarget, { id: d.id });
      if (!url.reportValidity()) return;
      sendTest(ev.currentTarget, { kind, url: url.value, name: name.value }, error);
    } }, 'Send test');
    const form = h(
      'form',
      {
        class: 'dest-form',
        onsubmit: (ev) => {
          ev.preventDefault();
          busy(form.querySelector('button[type=submit]'), async () => {
            if (d) await api(`/destinations/${d.id}`, { method: 'PATCH', body: { name: name.value, kind, url: url.value } });
            else await api('/destinations', { method: 'POST', body: { account_id: account.id, kind, name: name.value, url: url.value } });
            toast(d ? 'Saved' : 'Destination added');
            await saved();
          });
        },
      },
      h('div', { class: 'dest-form-head' }, h('b', {}, d ? `Edit ${d.name}` : 'New destination'), kindChips),
      h('div', { class: 'row' }, h('label', { class: 'field' }, h('span', {}, 'Name'), name), h('label', { class: 'field' }, h('span', {}, 'Webhook URL'), url, help)),
      h(
        'div',
        { class: 'form-foot' },
        error,
        d &&
          h('button', { class: 'btn danger', type: 'button', onclick: (ev) => {
            const using = [d.schedules && counted(d.schedules, 'schedule'), d.chains && counted(d.chains, 'chain')].filter(Boolean).join(' and ');
            const users = using ? ` ${using} ${(d.schedules || 0) + (d.chains || 0) === 1 ? 'posts' : 'post'} to it and will stop.` : '';
            if (!confirm(`Delete “${d.name}”?${users}`)) return;
            busy(ev.currentTarget, async () => {
              await api(`/destinations/${d.id}`, { method: 'DELETE' });
              toast('Deleted');
              await saved();
            });
          } }, 'Delete'),
        (d || state.destinations.some((x) => x.account_id === account.id)) && h('button', { class: 'btn ghost', type: 'button', onclick: () => ((editing = null), draw()) }, 'Cancel'),
        test,
        h('button', { class: 'btn primary', type: 'submit' }, d ? 'Save' : 'Add'),
      ),
    );
    return form;
  };

  draw();
}

async function sendTest(btn, body, errorBox) {
  btn.disabled = true;
  try {
    await api('/destinations/test', { method: 'POST', body });
    toast('Test message sent');
  } catch (e) {
    if (errorBox) errorBox.textContent = e.message;
    else toast(e.message, 'bad');
  } finally {
    btn.disabled = false;
  }
}

/**
 * A schedule's or chain's channels in its form: one row per channel it posts to,
 * with what it posts, and a picker for the account's others. `accountId()` says
 * whose. `onChange` gets the channels picked, as { name, events }, each time they change.
 */
export function notifyPicker(accountId, initial = [], onChange = null) {
  const picks = new Map(initial.map((c) => [c.destination_id, new Set(c.events)]));
  let shownFor = accountId();
  const box = h('fieldset', { class: 'notify' });
  const tell = () =>
    onChange?.([...picks].map(([destId, events]) => ({ name: state.destinations?.find((d) => d.id === destId)?.name, events: NOTIFY_EVENTS.filter(([ev]) => events.has(ev)).map(([, label]) => label.toLowerCase()) })));
  const draw = () => {
    const id = accountId();
    if (id !== shownFor) {
      picks.clear(); // another account: its own channels
      shownFor = id;
    }
    const all = state.destinations ? state.destinations.filter((d) => d.account_id === id) : null;
    const org = state.me.accounts.find((a) => a.id === id)?.login;
    const setUp = h('a', { href: org ? `/notify?org=${encodeURIComponent(org)}` : '/notify' }, 'Notifications');
    const rows = [...picks].map(([destId, events]) => {
      const d = all?.find((x) => x.id === destId);
      if (!d) return null;
      return h(
        'div',
        { class: 'notify-row' },
        h('span', { class: 'notify-name' }, kindIcon(d.kind), h('span', { class: 'label', title: d.name }, d.name)),
        h(
          'span',
          { class: 'notify-events' },
          NOTIFY_EVENTS.map(([ev, label]) =>
            h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: events.has(ev), onchange: (e) => (e.target.checked ? events.add(ev) : events.delete(ev), tell()) }), label),
          ),
        ),
        h('button', { class: 'btn icon-btn', type: 'button', 'aria-label': `Stop posting to ${d.name}`, title: 'Remove', onclick: () => (picks.delete(destId), draw()) }, icon('trash', 'glyph')),
      );
    });
    const rest = (all || []).filter((d) => !picks.has(d.id));
    const adder =
      rest.length &&
      h(
        'select',
        { 'data-placeholder': '+ Add a destination', onchange: (e) => {
          const v = Number(e.target.value);
          if (v) picks.set(v, new Set());
          draw();
        } },
        h('option', { value: '' }, '+ Add a destination'),
        rest.map((d) => h('option', { value: d.id }, `${d.name} (${KINDS[d.kind]})`)),
      );
    const hint = !all
      ? h('p', { class: 'hint' }, 'Loading channels…')
      : !all.length
        ? h('p', { class: 'hint' }, 'No Slack or Google Chat channels for this account yet. Add them in ', setUp, '.')
        : h('p', { class: 'hint' }, 'Tick what each channel gets. Channels are set up in ', setUp, '.');
    box.replaceChildren(h('legend', {}, 'Notify'), ...rows.filter(Boolean), adder ? h('div', { class: 'notify-add' }, adder) : '', hint);
    tell();
  };
  draw();
  loadDestinations().then(draw, () => {}); // fresh each time: someone may have changed them
  return {
    box,
    redraw: draw,
    value: () => [...picks].filter(([, ev]) => ev.size).map(([destination_id, ev]) => ({ destination_id, events: [...ev] })),
  };
}
