// Schedules: their switches, run history, labels and the one-schedule view.

import { tag } from './activity.js';
import { api, h, icon, listWords, runStarted, state, toast } from './core.js';
import { expectRun, refreshRepo } from './data.js';
import { ask } from './dialogs.js';
import { absTime, delayText, lateBy, when } from './format.js';
import { modalState } from './modals.js';
import { homeHref } from './router.js';
import { scheduleForm } from './scheduleForm.js';
import { beforeAfter, tile } from './stats.js';
import { runPill } from './status.js';

/**
 * Delete a schedule, after asking. With "Also move it back to GitHub's cron" on, its cron is first
 * committed into the workflow file, and the schedule is deleted once that's in. If the branch only
 * takes pull requests, one is opened and the schedule keeps running here until it's merged.
 * Calls `gone` once it's deleted.
 */
export async function deleteSchedule(s, gone = null) {
  const repo = state.repos?.find((r) => r.id === s.repo_id);
  const file = (s.workflow_path || '').replace('.github/workflows/', '');
  const canMove = Boolean(repo?.can_write && s.workflow_path?.startsWith('.github/workflows/'));
  // What GitHub's cron can't do the way this schedule does: another branch, or inputs of its own.
  const lost = [
    repo && s.ref && s.ref !== repo.default_branch && `the ${s.ref} branch`,
    inputPairs(s).length > 0 && `its inputs (${inputPairs(s).join(', ')})`,
  ].filter(Boolean);
  const move = h('input', { type: 'checkbox' });
  const answer = await ask({
    title: 'Delete this schedule?',
    body: [
      h('p', {}, h('strong', {}, s.description), h('span', { class: 'muted' }, ` · ${s.workflow_name}`)),
      h('p', { class: 'muted' }, 'Its run history goes with it.'),
      canMove &&
        h(
          'div',
          { class: 'ask-alt' },
          h('label', { class: 'check' }, move, 'Also move it back to GitHub’s cron'),
          h('p', { class: 'muted small' }, 'Commits ', h('code', {}, toGithubCronText(s.cron)), s.timezone === 'UTC' ? '' : ` (${s.timezone})`, ' to ', h('code', {}, file), ' on ', h('code', {}, repo.default_branch), ', so GitHub runs it at those times, as late as GitHub’s cron runs.'),
          lost.length > 0 && h('p', { class: 'warn-text small' }, `GitHub’s cron runs it on ${repo.default_branch} with its default inputs, so ${listWords(lost)} won’t carry over.`),
        ),
    ],
    buttons: [{ key: 'delete', label: 'Delete', cls: 'danger' }],
  });
  if (answer !== 'delete') return;
  try {
    if (move.checked) {
      const edit = (body) => api(`/repos/${repo.id}/workflows/${s.workflow_id}/edit`, { method: 'POST', body: { change: 'add_schedule', cron: s.cron, timezone: s.timezone, ...body } });
      const preview = await edit({ preview: true });
      const r = await edit({ mode: 'commit', base_sha: preview.sha });
      refreshRepo(repo);
      if (r.mode === 'pr') {
        // Nothing runs it from GitHub until that's merged, so it stays here till then.
        toast(`${preview.branch} only takes pull requests, so one was opened. The schedule keeps running here: delete it once that’s merged.`);
        window.open(r.html_url, '_blank', 'noopener');
        return;
      }
    }
    await api(`/schedules/${s.id}`, { method: 'DELETE' });
    toast(move.checked ? 'Moved to GitHub’s cron' : 'Schedule deleted');
    scheduleChanged();
    gone?.();
  } catch (e) {
    toast(e.message, 'bad');
  }
}

/** A cron as GitHub's `schedule:` would read it (see toGithubCron on the server), for showing. */
function toGithubCronText(cron) {
  const macros = { '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *' };
  const src = cron.trim().replace(/\s+/g, ' ');
  const parts = (macros[src.toLowerCase()] ?? src).split(' ');
  if (parts.length !== 5) return src;
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  parts[3] = parts[3].replace(/[a-z]{3}/gi, (n) => String(months.indexOf(n.toLowerCase()) + 1));
  parts[4] = parts[4].replace(/[a-z]{3}/gi, (n) => String(days.indexOf(n.toLowerCase())));
  return parts.join(' ');
}

/** A schedule changed (paused, saved, created, deleted): show it so everywhere. */
export function scheduleChanged() {
  if (state.home && state.home.seq === state.renderSeq) state.home.reloadSchedules().catch(() => {});
  modalState?.refresh?.();
}

/**
 * Exectly's schedule on or off: a switch, green when on. Off is grey when someone paused it, red when
 * Exectly did because it kept failing or can't run, and yellow while GitHub has the App uninstalled
 * or suspended (it resumes by itself when that ends).
 */
const PAUSED_BY = { failures: 'bad', invalid: 'bad', uninstalled: 'warn', suspended: 'warn' };

export function enabledSwitch(s, path = `/schedules/${s.id}`, noun = 'schedule') {
  const by = !s.enabled && PAUSED_BY[s.pause_kind];
  const Noun = noun[0].toUpperCase() + noun.slice(1);
  const box = h('input', {
    type: 'checkbox',
    role: 'switch',
    class: `row-switch${by ? ` paused-${by}` : ''}`,
    checked: s.enabled,
    disabled: !s.can_write,
    'aria-label': s.enabled ? `${Noun} on: pause it` : by ? `${s.paused_reason || `${Noun} paused by Exectly`}. Resume it` : `${Noun} off: resume it`,
    title: !s.can_write
      ? 'You need write access'
      : s.enabled
        ? `On: click to pause this ${noun}`
        : by
          ? `${s.paused_reason || 'Paused by Exectly'}. Click to resume it`
          : `Off: click to resume this ${noun}`,
  });
  box.addEventListener('change', async () => {
    const enabled = box.checked; // the knob answers right away
    box.disabled = true;
    try {
      // The page redraws after, so it waits for the knob to finish sliding.
      await Promise.all([api(path, { method: 'PATCH', body: { enabled } }), new Promise((r) => setTimeout(r, 200))]);
      toast(enabled ? 'Resumed' : 'Paused');
      scheduleChanged();
    } catch (e) {
      box.checked = s.enabled;
      box.disabled = false;
      toast(e.message, 'bad');
    }
  });
  return box;
}

/**
 * A schedule's runs: Exectly's, and the ones GitHub started from the
 * workflow's own cron (`ghRuns`, before it was moved here), newest first.
 * Where GitHub's runs end and Exectly's begin, a line marks the move.
 */
function runsTable(runs, withWorkflow, ghRuns = []) {
  const items = [
    ...runs.map((r) => ({ t: r.scheduled_for, r })),
    ...ghRuns.map((g) => ({ t: g.due_at ?? g.created_at, g })),
  ].sort((a, b) => b.t - a.t);
  const cols = withWorkflow ? 5 : 4;
  const rows = [];
  let seenGh = false;
  for (const [i, it] of items.entries()) {
    if (it.g && !seenGh && i > 0 && items[i - 1].r) {
      rows.push(h('tr', { class: 'moved' }, h('td', { colspan: cols }, h('span', {}, 'Moved to Exectly.at'))));
    }
    seenGh ||= !!it.g;
    if (it.g) {
      const g = it.g;
      rows.push(
        h(
          'tr',
          {},
          h('td', {}, runPill(g)),
          withWorkflow && h('td', {}),
          h('td', { class: 'num' }, when(g.due_at ?? g.created_at)),
          h('td', { class: 'num' }, delayText(g.late_ms)),
          h('td', {}, tag('GitHub', 'github')),
        ),
      );
      continue;
    }
    const r = it.r;
    rows.push(
      h(
        'tr',
        {},
        h('td', {}, runPill(r), r.error && h('span', { class: 'sub' }, r.error)),
        withWorkflow &&
          h('td', {}, h('a', { class: 'name', href: `/s/${r.schedule_id}` }, r.workflow_name), h('span', { class: 'sub' }, `${r.owner}/${r.repo}`)),
        h('td', { class: 'num' }, when(r.scheduled_for)),
        h('td', { class: 'num' }, r.kind === 'schedule' ? delayText(r.dispatched_at - r.scheduled_for) : '—'),
        h('td', {}, r.kind === 'manual' ? tag('Run now') : tag('Exectly', 'exectly')),
      ),
    );
  }
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      {},
      h(
        'thead',
        {},
        h('tr', {}, h('th', {}, 'Result'), withWorkflow && h('th', {}, 'Workflow'), h('th', {}, 'Due'), h('th', {}, 'Delay'), h('th', {}, 'Trigger')),
      ),
      h('tbody', {}, rows),
    ),
  );
}

/** Tags are one tag whatever their case. */
export const sameTag = (a, b) => Boolean(a) && Boolean(b) && a.toLowerCase() === b.toLowerCase();

/** `name: value` for each input the schedule sets to something other than the workflow's default (the server works out which). */
export function inputPairs(s) {
  const values = s.inputs || {};
  return (s.changed_inputs || [])
    .filter((k) => k in values)
    .map((k) => {
      const v = String(values[k]).replace(/\s+/g, ' ').trim();
      return `${k}: ${v.length > 40 ? `${v.slice(0, 39)}…` : v}`;
    });
}

/**
 * What tells a schedule apart from the workflow's others: its tags, or without
 * any, the inputs it changes. `tagLink(tag)` makes a tag clickable.
 */
function scheduleLabel(s, tagLink = null) {
  const tags = s.tags || [];
  if (tags.length) return h('span', { class: 'sched-tags' }, tags.map((t) => (tagLink ? tagLink(t) : h('span', { class: 'stag' }, t))));
  const pairs = inputPairs(s);
  return pairs.length ? h('span', { class: 'sched-tags' }, pairs.map((p) => h('span', { class: 'stag input', title: p }, p))) : null;
}

/** What the Schedule column says: Exectly's schedule, GitHub's own cron, or nothing. */
export function scheduleCell(w, sched, canRun, removeCron, tagLink = null) {
  if (sched)
    return h(
      'div',
      { class: 'sched-cell' },
      h(
        'div',
        {},
        icon('schedule', 'bullet'),
        h('a', { class: 'sched-link', href: `/s/${sched.id}`, title: `${sched.description} · ${sched.cron} · ${sched.timezone}` }, sched.description),
        h('span', { class: 'sub' }, sched.enabled ? ['next ', when(sched.next_run_at, sched.timezone)] : sched.paused_reason || 'paused'),
        scheduleLabel(sched, tagLink),
        w?.crons.length > 0 &&
          h(
            'span',
            { class: 'sub warn-text', title: `GitHub cron: ${ghCronList(w.crons)}` },
            'GitHub’s cron runs it too',
            removeCron && h('button', { class: 'inline-icon', type: 'button', 'aria-label': 'Remove GitHub’s cron', title: 'Remove GitHub’s cron: take the schedule: trigger out of the workflow file, now that Exectly runs it', onclick: removeCron }, icon('trash', 'glyph')),
          ),
      ),
    );
  if (w.crons.length) {
    // GitHub's own schedule, in words like Exectly's, with how late GitHub started the last one.
    const words = w.crons.map((c, i) => w.cron_descriptions?.[i] || c.cron);
    const last = w.github_last_scheduled;
    const zones = `GitHub cron, ${[...new Set(w.crons.map((c) => c.timezone))].join(' / ')}`;
    /** @type {string | (string | Node)[]} */
    let lateness = zones;
    if (last) {
      const late = last.late_ms;
      const label = late < 60_000 ? 'last one on time' : `last one ${lateBy(late)} late`;
      const zone = last.timezone || 'UTC';
      lateness = [`${zones} · `, h('a', { class: late < 60_000 ? '' : 'warn-text', href: last.html_url, target: '_blank', rel: 'noopener', title: `Due ${absTime(last.due_at, zone)} ${zone}, started ${absTime(last.created_at)}` }, label)];
    }
    return h(
      'div',
      {},
      h('span', { class: 'sched-link', title: `GitHub cron: ${ghCronList(w.crons)}` }, words[0] + (words.length > 1 ? ` (+${words.length - 1} more)` : '')),
      h('span', { class: 'sub' }, lateness),
    );
  }
  if (!w.dispatchable && !canRun) return h('span', { class: 'muted small', title: 'It needs workflow_dispatch: under on: to be started from outside GitHub, and you can’t change this workflow file.' }, 'no workflow_dispatch');
  return h('span', { class: 'muted' }, '—');
}

/**
 * A dropdown of the repo's branches. The first option, value '', is the
 * default branch: a schedule set to it follows the default branch if it's
 * renamed. Call .load(repoId, current) to fill it.
 */
export function branchPicker(defaultBranch) {
  const sel = h('select', {}, h('option', { value: '' }, defaultBranch ? `${defaultBranch} (default)` : 'Default branch'));
  let loading = 0;
  sel.load = async (repoId, current = '') => {
    const mine = ++loading;
    // Keep a pick made while loading, but not one from another repo.
    const keep = (sel.repoId === String(repoId) && sel.value) || current;
    sel.repoId = String(repoId);
    try {
      const { default_branch, branches, truncated } = await api(`/repos/${repoId}/branches`);
      if (mine !== loading) return;
      sel.defaultBranch = default_branch;
      const others = branches.filter((b) => b !== default_branch);
      // A ref saved earlier that's no longer a branch (or is a tag) stays choosable.
      if (keep && keep !== default_branch && !others.includes(keep)) others.unshift(keep);
      sel.replaceChildren(
        h('option', { value: '' }, `${default_branch} (default)`),
        ...others.map((b) => h('option', { value: b, selected: b === keep }, b)),
      );
      sel.title = truncated ? 'Showing the first 500 branches' : '';
      sel.dispatchEvent(new Event('change'));
    } catch {
      if (mine === loading && keep && !sel.querySelector(`option[value="${CSS.escape(keep)}"]`)) sel.append(h('option', { value: keep, selected: true }, keep));
    }
  };
  return sel;
}

/** The line under a Branch field: the chains a run on the picked branch starts when it finishes, or the
 * branch they need. A workflow that starts no chain keeps the plain line. */
export function branchHint(refInput, target) {
  const small = h('small');
  const update = () => {
    const { repoId, workflowId } = target() || {};
    const branch = refInput.value || refInput.defaultBranch || '';
    const starts = (state.chains || []).filter((a) => a.enabled && a.steps[0]?.repo_id === repoId && a.steps[0]?.workflow_id === workflowId);
    const here = starts.filter((a) => a.trigger_branch === branch);
    const names = (list) => listWords(list.map((a) => (Object.keys(a.trigger_inputs || {}).length ? `${a.name} (only with ${Object.entries(a.trigger_inputs).map(([k, v]) => `${k} = ${v}`).join(', ')})` : a.name)));
    if (!starts.length || !branch) small.textContent = 'The workflow runs from this branch.';
    else if (here.length) small.textContent = `The workflow runs from this branch. When it finishes on ${branch}, it also starts ${names(here)}.`;
    else {
      // Map.groupBy would do, but Safari only has it from 17.4.
      const byBranch = new Map();
      for (const a of starts) byBranch.set(a.trigger_branch, [...(byBranch.get(a.trigger_branch) || []), a]);
      small.textContent = `The workflow runs from this branch. No chain starts from ${branch}: ${[...byBranch].map(([b, list]) => `${names(list)} ${list.length > 1 ? 'start' : 'starts'} on ${b}`).join(', ')}.`;
    }
  };
  refInput.addEventListener('change', update);
  small.update = update;
  update();
  return small;
}

/** Ask for ref and inputs, then dispatch the workflow once. */
export function newScheduleHref(repo, w, ghCron) {
  return `/new?repo=${repo.id}&workflow=${w.id}` + (ghCron ? `&cron=${encodeURIComponent(ghCron.cron)}&tz=${encodeURIComponent(ghCron.timezone)}` : '');
}

/** A workflow's own crons as written, each with the time zone GitHub runs it in: "10 6 * * 1-5 (Europe/Amsterdam)". */
function ghCronList(crons) {
  return crons.map((c) => `${c.cron} (${c.timezone})`).join(', ');
}

/** A schedule, in its modal: what it is, its buttons, the figures, its settings and its runs. */
export function scheduleView(s, runs, github, dialog) {
  const act = (label, fn, cls = '') =>
    h('button', {
      class: `btn ${cls}`,
      type: 'button',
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

  const actions = s.can_write
    ? h(
        'div',
        { class: 'actions' },
        act('Run now', async () => {
          const r = await api(`/schedules/${s.id}/run`, { method: 'POST' });
          toast(runStarted('Dispatched', r.html_url));
          const repo = state.repos?.find((x) => x.id === s.repo_id);
          if (repo) expectRun(repo);
        }),
        act(s.enabled ? 'Pause' : 'Resume', async () => {
          await api(`/schedules/${s.id}`, { method: 'PATCH', body: { enabled: !s.enabled } });
          toast(s.enabled ? 'Paused' : 'Resumed');
        }),
        act('Delete', async () => {
          await deleteSchedule(s, () => dialog.close());
          return false;
        }, 'danger'),
      )
    : h('span', { class: 'pill muted', title: 'You need write access to this repository' }, 'read only');

  return [
    h(
      'div',
      { class: 'page-head' },
      h(
        'div',
        {},
        h(
          'div',
          { class: 'crumbs' },
          h('a', { href: homeHref({ org: s.account }) }, s.account),
          ' / ',
          h('a', { href: `https://github.com/${s.owner}/${s.repo}/actions`, target: '_blank', rel: 'noopener' }, s.repo),
        ),
        h('h1', {}, s.workflow_name),
        h('div', { class: 'muted' }, h('code', {}, s.workflow_path), ' on ', h('code', {}, s.ref)),
        scheduleLabel(s, (t) => h('a', { class: 'stag', href: homeHref({ org: s.account, tag: t }), title: `Show what’s tagged “${t}”` }, t)),
      ),
      actions,
    ),
    s.paused_reason && h('div', { class: 'banner warn' }, s.paused_reason),
    h(
      'div',
      { class: 'summary' },
      tile('Schedule', s.description, `${s.cron} · ${s.timezone}`),
      tile('Next run', s.enabled ? when(s.next_run_at, s.timezone) : 'paused', s.enabled && s.next_run_at ? absTime(s.next_run_at, s.timezone) : ''),
      tile('Last run', runPill(s.last_run), s.last_run ? absTime(s.last_run.dispatched_at) : ''),
    ),
    beforeAfter(github, runs),
    s.can_write && h('div', { class: 'card' }, h('h2', {}, 'Settings'), scheduleForm({ schedule: s })),
    h('h2', {}, 'Runs'),
    runs.length || github?.runs?.length ? runsTable(runs, false, github?.runs) : h('p', { class: 'muted' }, 'No runs yet.'),
  ];
}
