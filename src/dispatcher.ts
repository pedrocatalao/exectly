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

/** A run without an answer is looked at this long after it was sent: by then the sending is over (see SENDING_MS). */
export const CHECK_AFTER_MS = 60_000;
/** Nothing is sent later than this after its claim. With GitHub's time to answer (SEND_TIMEOUT_MS) it ends before CHECK_AFTER_MS. */
export const SENDING_MS = 30_000;
/** A run that can't go out is given up after this long, or when the schedule's next one is due. */
const GIVE_UP_AFTER_MS = 60 * 60_000;

async function dispatchDue(env: Env, rows: Dispatchable[], now: number): Promise<void> {
  // Claim each schedule by moving next_run_at forward, conditional on it not
  // having moved already. An overlapping tick then can't dispatch it twice.
  // Missed runs are not replayed: a schedule late by hours runs once, now.
  // The same transaction writes the run down as pending, so one that's cut off
  // from here on is found again (see pendingRuns.ts).
  const claims: { id: number; due: number; next: number; give_up_at: number }[] = [];
  const invalid: D1PreparedStatement[] = [];
  for (const s of rows) {
    let next: number | null = null;
    let why = 'This cron expression never matches';
    try {
      next = nextRun(parseCron(s.cron), s.timezone, now);
    } catch (e) {
      why = e instanceof CronError || e instanceof RangeError ? e.message : String(e);
    }
    if (next !== null) claims.push({ id: s.id, due: s.next_run_at!, next, give_up_at: Math.min(now + GIVE_UP_AFTER_MS, next) });
    else {
      invalid.push(
        env.DB.prepare(
          `UPDATE schedules SET enabled = 0, next_run_at = NULL, pause_kind = 'invalid', paused_reason = ?, updated_at = ?
            WHERE id = ? AND next_run_at = ?`,
        ).bind(`Paused: ${why}`, now, s.id, s.next_run_at),
      );
    }
  }

  const [claimed] = await env.DB.batch<{ id: number; schedule_id: number }>([
    env.DB.prepare(
      `INSERT INTO pending_runs (schedule_id, scheduled_for, claimed_at, tried_at, retry_at, give_up_at)
       SELECT s.id, s.next_run_at, ?2, ?2, ?3, j.value->>'give_up_at'
         FROM json_each(?1) j JOIN schedules s ON s.id = j.value->>'id' AND s.next_run_at = j.value->>'due'
       RETURNING id, schedule_id`,
    ).bind(JSON.stringify(claims), now, now + CHECK_AFTER_MS),
    env.DB.prepare(
      `UPDATE schedules SET next_run_at = j.value->>'next', updated_at = ?2
         FROM json_each(?1) j WHERE schedules.id = j.value->>'id' AND schedules.next_run_at = j.value->>'due'`,
    ).bind(JSON.stringify(claims), now),
    ...invalid,
  ]);
  const pending = new Map(claimed.results.map((r) => [r.schedule_id, r.id]));
  const won = rows.filter((s) => pending.has(s.id));
  if (!won.length) return;

  const results = await Promise.all(won.map((s) => dispatchSchedule(env, s, undefined, now + SENDING_MS)));
  await settle(
    env,
    won.map((s, i) => ({ pendingId: pending.get(s.id)!, schedule: s, kind: 'schedule' as const, scheduledFor: s.next_run_at ?? now, result: results[i] })),
    MAX_NOTICES_PER_TICK,
  );
}

type Entry = {
  schedule: ScheduleRow;
  kind: 'schedule' | 'manual';
  scheduledFor: number;
  result: Dispatched;
  /** The schedule was edited since it was sent, so what it was sent with isn't known any more. */
  edited?: boolean;
};

/**
 * What GitHub answered: a run it took, or refused, is recorded and no longer pending. One it had no answer for
 * (it's down, slow or rate-limited) stays pending, to be looked at again: it may have started all the same.
 */
export async function settle(env: Env, entries: (Entry & { pendingId: number })[], notices: number): Promise<void> {
  const unanswered = entries.filter((e) => e.result.transient);
  if (unanswered.length) {
    await env.DB.prepare(
      `UPDATE pending_runs SET last_status = j.value->>'status', last_error = j.value->>'error' FROM json_each(?) j WHERE pending_runs.id = j.value->>'id'`,
    )
      .bind(JSON.stringify(unanswered.map((e) => ({ id: e.pendingId, status: e.result.status, error: e.result.error }))))
      .run();
  }
  const answered = entries.filter((e) => !e.result.transient);
  if (!answered.length) return;
  await announceRefused(env, answered, await recordRuns(env, answered, answered.map((e) => e.pendingId)), notices);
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
export async function announceRefused(env: Env, entries: { schedule: ScheduleRow; result: DispatchResult & { gaveUp?: boolean } }[], ids: number[], limit: number): Promise<void> {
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
        error: result.gaveUp ? result.error : `GitHub refused the dispatch${result.status ? ` (${result.status})` : ''}: ${result.error}`,
      },
    }));
  try {
    await notifySchedules(env, notices, limit);
  } catch (err) {
    console.error('notify failed', err);
  }
}

/** What a dispatch came to: GitHub's answer, when it went out, and whether a failure was transient (see isTransient). */
export type Dispatched = DispatchResult & {
  dispatchedAt: number;
  transient: boolean;
  /** It was never sent, or not for sure: `error` says so in full. */
  gaveUp?: boolean;
};

/**
 * Dispatch a schedule's workflow. Without `userToken` it goes out as the App
 * (GitHub shows exectly-at[bot]); "Run now" passes the person's own token so
 * GitHub shows who started it. Not sent once `before` has passed: that counts as no answer.
 */
export async function dispatchSchedule(env: Env, s: Dispatchable, userToken?: string, before = Infinity): Promise<Dispatched> {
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
  if (dispatchedAt > before) return sent({ status: 0, error: 'Exectly took too long to send it', runId: null, htmlUrl: null }, dispatchedAt);
  return sent(await dispatchWorkflow(token, s.owner, s.repo, s.workflow_id, s.ref, parseInputs(s.inputs_json)), dispatchedAt);
}

function parseInputs(json: string): Record<string, string> {
  try {
    return JSON.parse(json);
  } catch {
    return {}; // stored by us; ignore if somehow corrupt
  }
}

/** Record these runs, one per schedule, and drop their pending rows in the same transaction. Returns their ids (0 for one already recorded). */
export async function recordRuns(env: Env, entries: Entry[], pendingIds: number[] = []): Promise<number[]> {
  const rows = entries.map((e) => ({
    schedule_id: e.schedule.id,
    kind: e.kind,
    scheduled_for: e.scheduledFor,
    dispatched_at: e.result.dispatchedAt,
    dispatch_status: e.result.status,
    error: e.result.error,
    workflow_run_id: e.result.runId,
    html_url: e.result.htmlUrl,
    status: e.result.error ? null : 'queued',
    // Neither counts toward the ten failures that pause a schedule.
    transient: e.result.transient || e.result.gaveUp ? 1 : 0,
  }));
  const cols = ['schedule_id', 'kind', 'scheduled_for', 'dispatched_at', 'dispatch_status', 'error', 'workflow_run_id', 'html_url', 'status', 'transient'];
  const [recorded] = await env.DB.batch<{ id: number; schedule_id: number }>([
    env.DB.prepare(
      `INSERT INTO runs (${cols.join(', ')}) SELECT ${cols.map((c) => `value->>'${c}'`).join(', ')} FROM json_each(?) WHERE true
       ON CONFLICT DO NOTHING RETURNING id, schedule_id`,
    ).bind(JSON.stringify(rows)),
    env.DB.prepare(`DELETE FROM pending_runs WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(pendingIds)),
    // What they were sent with, for the chains that ask (see startedHere.ts).
    env.DB.prepare(
      `INSERT OR IGNORE INTO started_here (workflow_run_id, inputs_json, started_at)
       SELECT value->>'id', value->>'inputs', value->>'at' FROM json_each(?)`,
    ).bind(JSON.stringify(entries.filter((e) => e.result.runId && !e.edited).map((e) => ({ id: e.result.runId, inputs: JSON.stringify(parseInputs(e.schedule.inputs_json)), at: e.result.dispatchedAt })))),
  ]);
  return entries.map((e) => recorded.results.find((r) => r.schedule_id === e.schedule.id)?.id ?? 0);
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
