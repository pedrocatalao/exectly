// Scheduled runs Exectly sent without hearing back: it was cut off before GitHub's answer was recorded, or
// GitHub was down, slow or rate-limited. GitHub takes no key that would make sending twice harmless, so each is
// looked for on GitHub first, and sent again only if it isn't there. Once a minute, from the cron tick.

import { onRunFinished } from './chainRunner.ts';
import { CHECK_AFTER_MS, type Dispatchable, type Dispatched, SENDING_MS, dispatchSchedule, settle } from './dispatcher.ts';
import type { Env } from './env.ts';
import { GitHubError, gh, installationToken, isTransient } from './github.ts';
import type { GhRun } from './live.ts';
import { updateRun } from './webhooks.ts';

/** Looked at per minute. Each is up to 3 requests to GitHub, 9 queries, and MAX_NOTICES posts. */
const MAX_CHECKS = 5;
const MAX_NOTICES = 3;
/** The wait grows by a minute each time, up to this. */
const MAX_WAIT_MS = 5 * 60_000;
/** How far GitHub's clock may be behind ours. */
const CLOCK_SKEW_MS = 5_000;
/** Looks at a run that can't be told apart from another before giving up on it. */
const MAX_UNCLEAR = 3;

interface PendingRow {
  id: number;
  schedule_id: number;
  scheduled_for: number;
  claimed_at: number;
  tried_at: number;
  tries: number;
  give_up_at: number;
  last_status: number;
  last_error: string | null;
}

export async function checkPendingRuns(env: Env, scheduledTime: number): Promise<void> {
  const now = Math.max(scheduledTime, Date.now());
  const due = await env.DB.prepare(`SELECT * FROM pending_runs WHERE retry_at <= ? ORDER BY retry_at, id LIMIT ?`).bind(now, MAX_CHECKS).all<PendingRow>();
  for (const p of due.results) {
    try {
      await checkOne(env, p, Math.max(scheduledTime, Date.now()));
    } catch (e) {
      console.error('pending run', p.id, e); // looked at again at its next retry_at
    }
  }
}

async function checkOne(env: Env, p: PendingRow, now: number): Promise<void> {
  // Claimed like a schedule is: whoever moves tried_at has it, and if they are cut off it comes back.
  const wait = Math.min((p.tries + 1) * CHECK_AFTER_MS, MAX_WAIT_MS);
  const retryAt = Math.max(now + CHECK_AFTER_MS, Math.min(now + wait, p.give_up_at));
  const claimed = await env.DB.prepare(`UPDATE pending_runs SET tried_at = ?, tries = tries + 1, retry_at = ? WHERE id = ? AND tried_at = ? RETURNING id`)
    .bind(now, retryAt, p.id, p.tried_at)
    .first();
  if (!claimed) return;
  const s = await env.DB.prepare(`SELECT s.*, a.installation_id FROM schedules s JOIN accounts a ON a.id = s.account_id WHERE s.id = ?`).bind(p.schedule_id).first<Dispatchable>();
  if (!s) return; // deleted, and this with it
  const done = (result: Dispatched, edited = false) => settle(env, [{ pendingId: p.id, schedule: s, kind: 'schedule', scheduledFor: p.scheduled_for, result, edited }], MAX_NOTICES);
  const giveUp = (why: string) => done({ status: p.last_status, error: why, runId: null, htmlUrl: null, dispatchedAt: p.tried_at, transient: false, gaveUp: true });
  const late = now >= p.give_up_at;
  const before = p.last_error ? `GitHub didn’t take it (${p.last_status || 'no answer'}: ${p.last_error})` : 'Exectly was cut off while sending it';

  if (s.installation_id === null) return giveUp('The App is not installed on this account');
  let found: GhRun | 'none' | 'unclear';
  try {
    found = await findRun(env, p, s, await installationToken(env, s.installation_id));
  } catch (e) {
    const status = e instanceof GitHubError ? e.status : 0;
    const error = e instanceof Error ? e.message : String(e);
    if (late || !isTransient(status, error)) return giveUp(`${before}, and GitHub couldn’t say whether it started: ${error}`);
    return;
  }
  if (found === 'unclear') {
    if (late || p.tries >= MAX_UNCLEAR) return giveUp(`${before}, and its run can’t be told apart from another of this workflow’s: check on GitHub whether it started`);
    return;
  }
  if (found !== 'none') {
    await done({ status: 200, error: null, runId: found.id, htmlUrl: found.html_url, dispatchedAt: Date.parse(found.created_at), transient: false }, s.updated_at > p.tried_at);
    // Its webhooks may have come before it was recorded.
    if (found.status === 'in_progress' || found.status === 'completed') await updateRun(env, found, `${s.owner}/${s.repo}`, found.status === 'completed');
    // So may a chain that starts only from Exectly's runs have missed it; the others don't start twice.
    if (found.status === 'completed') await onRunFinished(env, s.repo_id, found);
    return;
  }
  if (!s.enabled) return giveUp(`${before}, and the schedule was paused since`);
  if (late) return giveUp(`${before}, and it was too late to send it again`);
  await done(await dispatchSchedule(env, s, undefined, now + SENDING_MS));
}

/**
 * The run GitHub started for this one, if it did: started by the App on this workflow while this was being
 * sent, and not known to Exectly. Another run whose answer is also missing could be the one found: then it's
 * unclear, unless there are enough for both.
 */
async function findRun(env: Env, p: PendingRow, s: Dispatchable, token: string): Promise<GhRun | 'none' | 'unclear'> {
  const from = p.claimed_at - CLOCK_SKEW_MS;
  const to = p.tried_at + CHECK_AFTER_MS;
  const q = new URLSearchParams({ event: 'workflow_dispatch', actor: `${env.GITHUB_APP_SLUG}[bot]`, created: `>=${new Date(from).toISOString().slice(0, 19)}Z`, per_page: '100' });
  const path = `/repos/${encodeURIComponent(s.owner)}/${encodeURIComponent(s.repo)}/actions/workflows/${s.workflow_id}/runs?${q}`;
  const list = await gh<{ workflow_runs: GhRun[] }>(token, 'GET', path, undefined, AbortSignal.timeout(20_000));
  const runs = list.workflow_runs.filter((r) => Date.parse(r.created_at) <= to);
  if (!runs.length) return 'none';
  // Read after GitHub's list, so a run started and recorded meanwhile counts as known.
  // One that only set off a chain isn't: this may be the lost one, already finished.
  const [known, rivals] = await env.DB.batch<{ id: number }>([
    env.DB.prepare(
      `SELECT value AS id FROM json_each(?) WHERE value IN (SELECT workflow_run_id FROM runs WHERE workflow_run_id IS NOT NULL)
                                              OR value IN (SELECT workflow_run_id FROM chain_steps WHERE workflow_run_id IS NOT NULL AND triggered = 0)`,
    ).bind(JSON.stringify(runs.map((r) => r.id))),
    env.DB.prepare(
      `SELECT p.id FROM pending_runs p JOIN schedules s ON s.id = p.schedule_id
        WHERE p.id <> ?1 AND s.repo_id = ?2 AND s.workflow_id = ?3 AND p.claimed_at <= ?5 AND p.tried_at >= ?4
       UNION ALL
       SELECT st.id FROM chain_steps st JOIN chain_runs r ON r.id = st.run_id
        WHERE st.workflow_run_id IS NULL AND st.dispatch_status = 0 AND st.dispatched_at BETWEEN ?4 AND ?5
          AND json_extract(r.steps_json, '$[' || st.step || '].repo_id') = ?2
          AND json_extract(r.steps_json, '$[' || st.step || '].workflow_id') = ?3`,
    ).bind(p.id, s.repo_id, s.workflow_id, from - CHECK_AFTER_MS, to),
  ]);
  const ids = new Set(known.results.map((k) => k.id));
  const unknown = runs.filter((r) => !ids.has(r.id)).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);
  if (!unknown.length) return 'none';
  return unknown.length > rivals.results.length ? unknown[0] : 'unclear';
}
