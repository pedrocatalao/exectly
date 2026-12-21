// The per-minute tick: find due schedules, claim them, dispatch, record.

import { MAX_DISPATCHES_PER_TICK, type Env } from './env.ts';
import { CronError, nextRun, parseCron } from './cron.ts';
import { type DispatchResult, GitHubError, dispatchWorkflow, installationToken, isTransient } from './github.ts';
import { notifySchedules } from './notify.ts';

export interface ScheduleRow {
  id: number;
  account_id: number;
  repo_id: number;
  owner: string;
  repo: string;
  workflow_id: number;
  workflow_path: string;
  workflow_name: string;
  ref: string;
  inputs_json: string;
  tags_json: string;
  changed_inputs_json: string;
  cron: string;
  timezone: string;
  enabled: number;
  next_run_at: number | null;
  failure_streak: number;
  pause_kind: PauseKind | null;
  paused_reason: string | null;
  last_run_id: number | null;
  created_by: number;
  created_at: number;
  updated_at: number;
}

export type PauseKind = 'user' | 'failures' | 'invalid' | 'uninstalled' | 'suspended';

/** A schedule joined with how its account is reached today. */
export type Dispatchable = ScheduleRow & { installation_id: number | null };

export async function runTick(env: Env, scheduledTime: number): Promise<void> {
  const now = Math.max(scheduledTime, Date.now());

  // Turns between accounts: each account's most overdue schedule goes first, then each one's second, and
  // so on, so one account's backlog can't make another's runs late. What doesn't fit goes next tick.
  const due = await env.DB.prepare(
    `SELECT * FROM (
       SELECT s.*, a.installation_id, ROW_NUMBER() OVER (PARTITION BY s.account_id ORDER BY s.next_run_at, s.id) AS turn
         FROM schedules s JOIN accounts a ON a.id = s.account_id
        WHERE s.enabled = 1 AND s.next_run_at <= ?
     )
     ORDER BY turn, next_run_at, id LIMIT ?`,
  )
    .bind(now, MAX_DISPATCHES_PER_TICK)
    .all<Dispatchable>();

  if (due.results.length) await dispatchDue(env, due.results, now);
}

/** Anything already due goes out this soon, not instantly, so a stuck backlog can't spin the alarm. */
const OVERDUE_RETRY_MS = 5_000;

/**
 * Point the Clock's alarm at the next due schedule (see clock.ts). Called after
 * every tick and whenever a schedule's next run may have moved earlier.
 */
export async function armClock(env: Env, clock?: { arm(at: number | null): Promise<void> }): Promise<void> {
  const row = await env.DB.prepare(
    `SELECT MIN(s.next_run_at) AS at FROM schedules s JOIN accounts a ON a.id = s.account_id WHERE s.enabled = 1`,
  ).first<{ at: number | null }>();
  const at = row?.at == null ? null : Math.max(row.at, Date.now() + (row.at <= Date.now() ? OVERDUE_RETRY_MS : 0));
  await (clock ?? env.CLOCK.get(env.CLOCK.idFromName('clock'))).arm(at);
}

async function dispatchDue(env: Env, rows: Dispatchable[], now: number): Promise<void> {
  // Claim each schedule by moving next_run_at forward, conditional on it not
  // having moved already. An overlapping tick then can't dispatch it twice.
  // Missed runs are not replayed: a schedule late by hours runs once, now.
  const claims = rows.map((s) => {
    let next: number | null = null;
    let invalid: string | null = null;
    try {
      next = nextRun(parseCron(s.cron), s.timezone, now);
      if (next === null) invalid = 'This cron expression never matches';
    } catch (e) {
      invalid = e instanceof CronError || e instanceof RangeError ? e.message : String(e);
    }
    const stmt = invalid
      ? env.DB.prepare(
          `UPDATE schedules SET enabled = 0, next_run_at = NULL, pause_kind = 'invalid', paused_reason = ?, updated_at = ?
            WHERE id = ? AND next_run_at = ?`,
        ).bind(`Paused: ${invalid}`, now, s.id, s.next_run_at)
      : env.DB.prepare(`UPDATE schedules SET next_run_at = ?, updated_at = ? WHERE id = ? AND next_run_at = ?`).bind(
          next,
          now,
          s.id,
          s.next_run_at,
        );
    return { s, stmt, invalid };
  });

  const claimResults = await env.DB.batch(claims.map((c) => c.stmt));
  const won = claims.filter((c, i) => !c.invalid && claimResults[i].meta.changes === 1).map((c) => c.s);
  if (!won.length) return;

  const results = await Promise.all(won.map((s) => dispatchSchedule(env, s)));
  const entries = won.map((s, i) => ({ schedule: s, kind: 'schedule' as const, scheduledFor: s.next_run_at ?? now, result: results[i] }));
  const ids = await recordRuns(env, entries);
  await announceRefused(env, entries, ids, MAX_NOTICES_PER_TICK);
}

/**
 * Posts left in a tick's budget once every schedule has gone out (see
 * MAX_DISPATCHES_PER_TICK): one more query, and at most this many subrequests.
 */
const MAX_NOTICES_PER_TICK = 8;

/**
 * A dispatch GitHub refused never becomes a run, so no webhook will say it
 * failed: post "failed" for it here, with GitHub's reason.
 */
export async function announceRefused(env: Env, entries: { schedule: ScheduleRow; result: DispatchResult }[], ids: number[], limit: number): Promise<void> {
  const notices = entries
    .filter((e, i) => e.result.error && ids[i])
    .map(({ schedule: s, result }) => ({
      scheduleId: s.id,
      notice: {
        event: 'failed' as const,
        workflow: s.workflow_name,
        repo: `${s.owner}/${s.repo}`,
        ref: s.ref,
        url: `${env.APP_URL}/s/${s.id}`,
        error: `GitHub refused the dispatch${result.status ? ` (${result.status})` : ''}: ${result.error}`,
      },
    }));
  try {
    await notifySchedules(env, notices, limit);
  } catch (err) {
    console.error('notify failed', err);
  }
}

/** What a dispatch came to: GitHub's answer, when it went out, and whether a failure was transient (see isTransient). */
export type Dispatched = DispatchResult & { dispatchedAt: number; transient: boolean };

/**
 * Dispatch a schedule's workflow. Without `userToken` it goes out as the App
 * (GitHub shows exectly-at[bot]); "Run now" passes the person's own token so
 * GitHub shows who started it.
 */
export async function dispatchSchedule(env: Env, s: Dispatchable, userToken?: string): Promise<Dispatched> {
  const sent = (r: DispatchResult, dispatchedAt: number): Dispatched => ({ ...r, dispatchedAt, transient: isTransient(r.status, r.error) });
  if (userToken) return sent(await dispatchWorkflow(userToken, s.owner, s.repo, s.workflow_id, s.ref, parseInputs(s.inputs_json)), Date.now());
  if (s.installation_id === null) {
    return { status: 0, error: 'The App is not installed on this account', runId: null, htmlUrl: null, dispatchedAt: Date.now(), transient: false };
  }
  let token: string;
  try {
    token = await installationToken(env, s.installation_id);
  } catch (e) {
    const status = e instanceof GitHubError ? e.status : 0;
    const msg = e instanceof Error ? e.message : String(e);
    return sent({ status, error: `Could not get an installation token: ${msg}`, runId: null, htmlUrl: null }, Date.now());
  }
  const dispatchedAt = Date.now();
  return sent(await dispatchWorkflow(token, s.owner, s.repo, s.workflow_id, s.ref, parseInputs(s.inputs_json)), dispatchedAt);
}

function parseInputs(json: string): Record<string, string> {
  try {
    return JSON.parse(json);
  } catch {
    return {}; // stored by us; ignore if somehow corrupt
  }
}

export async function recordRuns(
  env: Env,
  entries: { schedule: ScheduleRow; kind: 'schedule' | 'manual'; scheduledFor: number; result: Dispatched }[],
): Promise<number[]> {
  const res = await env.DB.batch(
    entries.map((e) =>
      env.DB.prepare(
        `INSERT INTO runs (schedule_id, kind, scheduled_for, dispatched_at, dispatch_status, error, workflow_run_id, html_url, status, transient)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING
         RETURNING id`,
      ).bind(
        e.schedule.id,
        e.kind,
        e.scheduledFor,
        e.result.dispatchedAt,
        e.result.status,
        e.result.error,
        e.result.runId,
        e.result.htmlUrl,
        e.result.error ? null : 'queued',
        e.result.transient ? 1 : 0,
      ),
    ),
  );
  return res.map((r) => ((r.results[0] as { id?: number } | undefined)?.id ?? 0));
}

/**
 * Restart an account's schedules that were paused for the given reasons, e.g.
 * after the App is reinstalled. Each restarts from its next run after now.
 */
export async function resumeAccount(env: Env, accountId: number, kinds: PauseKind[]): Promise<number> {
  const paused = await env.DB.prepare(
    `SELECT id, cron, timezone FROM schedules WHERE account_id = ? AND enabled = 0 AND pause_kind IN (SELECT value FROM json_each(?))`,
  )
    .bind(accountId, JSON.stringify(kinds))
    .all<{ id: number; cron: string; timezone: string }>();
  if (!paused.results.length) return 0;
  const now = Date.now();
  await env.DB.batch(
    paused.results.map((s) => {
      let next: number | null = null;
      try {
        next = nextRun(parseCron(s.cron), s.timezone, now);
      } catch {
        // leave it paused if the expression no longer parses
      }
      return env.DB.prepare(
        next === null
          ? `UPDATE schedules SET updated_at = ?2 WHERE id = ?1`
          : `UPDATE schedules SET enabled = 1, next_run_at = ?3, pause_kind = NULL, paused_reason = NULL, failure_streak = 0, updated_at = ?2 WHERE id = ?1`,
      ).bind(s.id, now, next);
    }),
  );
  await armClock(env);
  return paused.results.length;
}
