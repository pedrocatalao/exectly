// The Activity table: runs, what triggered them, and its filters.

import { h, pill, state } from './core.js';
import { delay, duration, eventLabel, lateBy, when } from './format.js';
import { ghRunPill, ghState } from './status.js';

/**
 * Puts these rows (each with a data-key) in the table body. Animated, rows that
 * go fade out, the ones that stay slide to where they now are, and new ones
 * fade in; without animation they're just swapped.
 */
export async function syncRows(tbody, rows, animate) {
  const gen = (tbody._gen = (tbody._gen || 0) + 1);
  const motion = animate && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const old = new Map([...tbody.children].map((tr) => [tr.dataset.key, tr]));
  const keys = new Set(rows.map((tr) => tr.dataset.key));
  // A fade-out left over from an update this one replaced: undo it, so no row stays invisible.
  for (const tr of old.values()) if (tr._fade) (tr._fade.cancel(), (tr._fade = null));
  const leaving = [...old].filter(([k]) => !keys.has(k)).map(([, tr]) => tr);
  if (motion && leaving.length) {
    for (const tr of leaving) tr._fade = tr.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: 'ease-in', fill: 'forwards' });
    await Promise.all(leaving.map((tr) => tr._fade.finished.catch(() => {})));
    if (gen !== tbody._gen) return; // a newer update took over
  }
  const before = new Map();
  if (motion) for (const [k, tr] of old) if (keys.has(k)) before.set(k, tr.getBoundingClientRect().top);
  // Only what's out of place moves: a row taken out and put back loses the pointer's hover, so the rest stay put.
  const next = new Set(rows);
  for (const tr of [...tbody.children]) if (!next.has(tr)) tr.remove();
  rows.forEach((tr, i) => tbody.children[i] !== tr && tbody.insertBefore(tr, tbody.children[i] || null));
  // Rows that faded out may be shown again later (they're kept per repo): make them visible again.
  for (const tr of leaving) if (tr._fade) (tr._fade.cancel(), (tr._fade = null));
  if (!motion) return;
  let entering = 0;
  for (const tr of rows) {
    const top = before.get(tr.dataset.key);
    if (top == null) {
      tr.animate([{ opacity: 0, transform: 'translateY(-6px)' }, { opacity: 1, transform: 'none' }], { duration: 220, delay: Math.min(entering++, 15) * 14, easing: 'ease-out', fill: 'backwards' });
      continue;
    }
    const dy = top - tr.getBoundingClientRect().top;
    if (Math.abs(dy) > 0.5) tr.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 280, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)' });
  }
}

/** Two lines: what started a run, then who (or, for scheduled runs, how late). */
export function trigger(what, detail) {
  return h('div', { class: 'trigger' }, what, detail ? h('span', { class: 'sub' }, detail) : null);
}

/** How late a scheduled run started; under a minute counts as on time. */
export function lateness(ms, exact) {
  if (ms == null) return null;
  if (ms < 60_000) return h('span', { class: 'good-text' }, exact ? `on time · ${delay(ms)}` : 'on time');
  return h('span', { class: 'warn-text' }, `${lateBy(ms)} late`);
}

/** What started a run, as a small tag. Only Exectly's schedules are coloured. */
export function tag(name, kind) {
  return h('span', { class: `tag${kind ? ' ' + kind : ''}` }, name);
}

function triggerCell(r, ours, step = null) {
  // A step of a chain: which one, and which step.
  if (step) return trigger(tag('Chain', 'chain'), h('a', { href: `#/chain/${step.chain_id}`, title: 'Open the chain' }, `${step.chain_name} · ${step.step === 0 ? 'trigger' : `step ${step.step + 1}`}`));
  if (ours?.kind === 'schedule') return trigger(tag('Exectly', 'exectly'), lateness(ours.dispatched_at - ours.scheduled_for, true));
  if (ours) return trigger(tag('Run now'), actorLabel(r.actor));
  // Schedules dispatch as the App's bot (Run now uses the person's own login), so a
  // dispatch by the bot is a schedule even where Exectly has no record of it.
  if (r.event === 'workflow_dispatch' && r.actor === state.me.bot_login) return trigger(tag('Exectly', 'exectly'), null);
  // GitHub credits its own cron runs to whoever last edited the cron, so the lateness says more.
  if (r.event === 'schedule') return trigger(tag('GitHub', 'github'), lateness(r.late_ms, false));
  return trigger(tag(eventLabel(r.event)), actorLabel(r.actor));
}

/** Recent runs across repos, in this table body (see activityRow). */
export function activityTable(tbody) {
  return h(
    'div',
    { class: 'table-wrap' },
    h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Run'), h('th', {}, 'Trigger'), h('th', {}, 'Started'))), tbody),
  );
}

/** One row: { repo, run, ours } from GitHub, or { repo, refused } for a dispatch GitHub refused. */
export function activityRow({ repo, run: r, ours, refused, step }) {
  return refused
    ? h(
        'tr',
        { 'data-key': `refused-${refused.id}` },
        h('td', {}, h('div', { class: 'name-line' }, h('a', { class: 'name', href: `#/s/${refused.schedule_id}` }, refused.workflow_name), pill('bad', 'dispatch failed', refused.error)), h('span', { class: 'sub' }, `${repo.full_name} · ${refused.error}`)),
        h('td', {}, trigger(refused.kind === 'manual' ? tag('Run now') : tag('Exectly', 'exectly'), h('span', { class: 'bad-text' }, 'not started'))),
        h('td', { class: 'num' }, when(refused.dispatched_at)),
      )
    : h(
        'tr',
        { 'data-key': `run-${r.id}` },
        // The workflow's name with the result on its right.
        h('td', {}, h('div', { class: 'name-line' }, h('a', { class: 'name', href: r.html_url, target: '_blank', rel: 'noopener' }, r.name || r.title), ghRunPill(r, step?.chain_id)), h('span', { class: 'sub' }, `${repo.full_name} · #${r.number}` + (r.branch ? ` · ${r.branch}` : ''))),
        h('td', {}, triggerCell(r, ours, step)),
        // When it started, and how long it took once it's done.
        h('td', { class: 'num' }, when(r.started_at || r.created_at), r.status === 'completed' && r.started_at ? h('span', { class: 'sub' }, duration(r)) : null),
      );
}

export const RUN_FILTERS = [
  ['all', 'All'],
  ['failed', 'Failed'],
  ['running', 'Running'],
  ['success', 'Succeeded'],
];

export function runMatches(r, status) {
  if (status === 'failed') return ghState(r)[0] === 'bad';
  if (status === 'running') return r.status !== 'completed';
  if (status === 'success') return ghState(r)[0] === 'good';
  return true;
}

/** Who started a run. Bots come as "name[bot]"; like GitHub, show the name with a bot tag. */
function actorLabel(login) {
  if (!login) return '—';
  const bot = /^(.+)\[bot\]$/.exec(login);
  return bot ? h('span', { class: 'actor' }, bot[1], h('span', { class: 'bot-tag' }, 'bot')) : login;
}
