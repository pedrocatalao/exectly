// Runs chains: starts a run (when its trigger workflow finishes, or from
// Run now), dispatches each step on the path as the one before it finishes, and
// finishes the run. The workflow_run webhook moves a run along; a check every
// minute catches steps whose webhook never came. Every step is dispatched as
// the App, so GitHub shows exectly-at[bot].

import { type NextAction, type RunStatus, type Step, type StepResult, nextAction, nextStep } from './chains.ts';
import { type StepProblem, announceProblem, announceStep, stepContext } from './chainNotify.ts';
import type { Env } from './env.ts';
import { rememberByHand } from './runsByHand.ts';
import { GitHubError, dispatchWorkflow, gh, installationToken } from './github.ts';
import type { GhRun } from './live.ts';
import { hadInputs, inputSpecs, sentInputs } from './startedHere.ts';

export interface ChainRow {
  id: number;
  account_id: number;
  name: string;
  steps_json: string;
  trigger_repo_id: number;
  trigger_workflow_id: number;
  trigger_branch: string;
  trigger_outside: number;
  /** Null: any run of the trigger starts it. Otherwise only one Exectly started, with these inputs (JSON; {} for any). */
  trigger_inputs: string | null;
  tags_json: string;
  enabled: number;
  pause_kind: string | null;
  paused_reason: string | null;
  created_by: number;
  created_at: number;
  updated_at: number;
}

interface StepRow {
  id: number;
  run_id: number;
  step: number;
  triggered: number;
  dispatched_at: number;
  dispatch_status: number;
  error: string | null;
  workflow_run_id: number | null;
  html_url: string | null;
  status: string | null;
  conclusion: string | null;
  started_at: number | null;
  completed_at: number | null;
}

/** Chains one finished run can start. Each costs a token fetch, a dispatch and a few queries. */
const MAX_STARTS_PER_RUN = 5;
/** Steps asked about per minute when their webhook hasn't come. */
const MAX_CHECKS_PER_TICK = 3;
/** A step is asked about once it has been going this long without news, and again this often. */
const CHECK_AFTER_MS = 10 * 60_000;
const CHECK_EVERY_MS = 5 * 60_000;
/** A step written but never dispatched (the Worker stopped in between) is given up after this. */
const LOST_DISPATCH_MS = 5 * 60_000;
/**
 * A run still going after this long is given up, so a step Exectly lost track of can't hold the chain
 * forever. Ten steps of GitHub's longest job (6 hours) fit in it.
 */
const RUN_TIMEOUT_MS = 3 * 86_400_000;

export function parseSteps(json: string): Step[] {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

async function installationOf(env: Env, accountId: number): Promise<number | null> {
  const row = await env.DB.prepare(`SELECT installation_id FROM accounts WHERE id = ? AND suspended = 0`).bind(accountId).first<{ installation_id: number | null }>();
  return row?.installation_id ?? null;
}

async function isRunning(env: Env, chainId: number): Promise<boolean> {
  return !!(await env.DB.prepare(`SELECT id FROM chain_runs WHERE chain_id = ? AND status = 'running' LIMIT 1`).bind(chainId).first());
}

/**
 * Run now: start a run that dispatches the trigger workflow itself, with these
 * inputs, unless the last run is still going. Returns the run's id, or null if it was busy.
 */
export async function startChain(env: Env, a: ChainRow, startedBy: string, inputs: Record<string, string>): Promise<number | null> {
  if (await isRunning(env, a.id)) return null;
  const steps = parseSteps(a.steps_json).map((s, i) => (i === 0 ? { ...s, inputs } : s));
  const row = await env.DB.prepare(
    `INSERT INTO chain_runs (chain_id, kind, started_at, started_by, steps_json, status) VALUES (?, 'manual', ?, ?, ?, 'running') RETURNING id`,
  )
    .bind(a.id, Date.now(), startedBy, JSON.stringify(steps))
    .first<{ id: number }>();
  await advance(env, row!.id);
  return row!.id;
}

/**
 * A run finished that no chain started: start the chains it's the
 * trigger of, where its result leads somewhere. One whose last run is still
 * going records this start as skipped. Each GitHub run (and attempt) starts an
 * chain once, however often its webhook arrives.
 */
export async function onRunFinished(env: Env, repoId: number, r: GhRun): Promise<void> {
  if (r.status !== 'completed' || !r.head_branch) return;
  const autos = await env.DB.prepare(
    `SELECT * FROM chains WHERE trigger_repo_id = ? AND trigger_workflow_id = ? AND trigger_branch = ? AND enabled = 1 ORDER BY id`,
  )
    .bind(repoId, r.workflow_id, r.head_branch)
    .all<ChainRow>();
  const now = Date.now();
  // A run of code from another repo (a pull request from a fork) starts only chains that allow it.
  const outside = r.head_repository != null && r.head_repository.id !== repoId;
  const sent = autos.results.some((a) => a.trigger_inputs !== null) ? await sentInputs(env, r.id) : null;
  let starts = 0;
  for (const a of autos.results) {
    if (starts >= MAX_STARTS_PER_RUN) break;
    if (outside && !a.trigger_outside) continue;
    if (nextStep(parseSteps(a.steps_json), 0, r.conclusion) < 0) continue; // nothing follows this result
    if (!(await startsFrom(env, a, sent).catch((e) => (console.error('chain start', a.id, e), false)))) continue;
    starts++;
    const busy = await isRunning(env, a.id);
    const run = await env.DB.prepare(
      `INSERT OR IGNORE INTO chain_runs (chain_id, kind, trigger_run_id, trigger_attempt, started_at, steps_json, status, error, completed_at)
       VALUES (?, 'trigger', ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
      .bind(a.id, r.id, r.run_attempt ?? 1, now, a.steps_json, busy ? 'skipped' : 'running', busy ? 'Its previous run was still going' : null, busy ? now : null)
      .first<{ id: number }>();
    if (!run || busy) continue;
    // The trigger's own run is step 0, already done.
    await env.DB.prepare(
      `INSERT INTO chain_steps (run_id, step, triggered, dispatched_at, dispatch_status, workflow_run_id, html_url, status, conclusion, started_at, completed_at)
       VALUES (?, 0, 1, ?, 200, ?, ?, 'completed', ?, ?, ?)`,
    )
      .bind(run.id, Date.parse(r.created_at) || now, r.id, r.html_url, r.conclusion, r.run_started_at ? Date.parse(r.run_started_at) : null, Date.parse(r.updated_at) || now)
      .run();
    try {
      const refused = await advance(env, run.id);
      if (refused) await announceProblem(env, refused);
    } catch (e) {
      console.error('chain start', a.id, e);
    }
  }
}

/** Whether a chain starts from a run sent with these inputs (null: not started by Exectly). */
async function startsFrom(env: Env, a: ChainRow, sent: Record<string, string> | null): Promise<boolean> {
  if (a.trigger_inputs === null) return true;
  if (!sent) return false;
  const wanted: Record<string, string> = JSON.parse(a.trigger_inputs);
  // The workflow's defaults matter only for inputs the run wasn't sent.
  if (Object.keys(wanted).every((k) => Object.hasOwn(sent, k))) return hadInputs(wanted, sent, {});
  return hadInputs(wanted, sent, await inputSpecs(env, { ...parseSteps(a.steps_json)[0], accountId: a.account_id }));
}

/** Do whatever the run needs next: start its next step, or finish it. Returns the step, if it couldn't be started. */
export async function advance(env: Env, runId: number): Promise<StepProblem | null> {
  const run = await env.DB.prepare(
    `SELECT r.id, r.status, r.steps_json, r.started_by, a.account_id
       FROM chain_runs r JOIN chains a ON a.id = r.chain_id WHERE r.id = ?`,
  )
    .bind(runId)
    .first<{ id: number; status: string; steps_json: string; started_by: string | null; account_id: number }>();
  if (!run || run.status !== 'running') return null;
  const steps = parseSteps(run.steps_json);
  const rows = await env.DB.prepare(`SELECT * FROM chain_steps WHERE run_id = ? ORDER BY step`).bind(runId).all<StepRow>();
  const results: StepResult[] = [];
  for (const s of rows.results) {
    results[s.step] = {
      error: s.error,
      // A step written but not yet dispatched counts as waiting.
      status: s.dispatch_status === 0 && !s.error ? 'queued' : s.status,
      conclusion: s.conclusion,
    };
  }
  const next: NextAction = nextAction(steps, results);
  if (next.kind === 'wait') return null;
  if (next.kind === 'finish') {
    await finish(env, runId, next.status, null);
    return null;
  }
  return dispatchStep(env, runId, next.step, steps[next.step], run.account_id, run.started_by);
}

async function finish(env: Env, runId: number, status: RunStatus, error: string | null): Promise<void> {
  await env.DB.prepare(`UPDATE chain_runs SET status = ?, error = COALESCE(?, error), completed_at = ? WHERE id = ? AND status = 'running'`)
    .bind(status, error, Date.now(), runId)
    .run();
}

/**
 * Dispatch one step. Its row is claimed first, so a second delivery of the
 * same webhook finds it taken and starts nothing. Returns it if it couldn't be
 * started: that's announced by the caller, after the step before it.
 */
async function dispatchStep(env: Env, runId: number, index: number, step: Step, accountId: number, startedBy: string | null): Promise<StepProblem | null> {
  const claimed = await env.DB.prepare(
    `INSERT INTO chain_steps (run_id, step, dispatched_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`,
  )
    .bind(runId, index, Date.now())
    .first<{ id: number }>();
  if (!claimed) return null;

  let status = 0;
  let error: string | null = null;
  let problem: Pick<StepProblem, 'problem' | 'why'> | null = null;
  let runIdOnGitHub: number | null = null;
  let htmlUrl: string | null = null;
  const installation = await installationOf(env, accountId);
  if (installation === null) error = 'The App is not installed on this account';
  else {
    try {
      const token = await installationToken(env, installation);
      const r = await dispatchWorkflow(token, step.owner, step.repo, step.workflow_id, step.ref, step.inputs);
      ({ status, error } = r);
      runIdOnGitHub = r.runId;
      htmlUrl = r.htmlUrl;
      if (error && status) problem = { problem: 'start', why: `GitHub refused it (${status}): ${error}` };
      if (!error && !runIdOnGitHub) {
        error = 'GitHub started it but didn’t say which run, so Exectly can’t follow it';
        problem = { problem: 'follow', why: 'GitHub didn’t say which run it started' };
      }
    } catch (e) {
      status = e instanceof GitHubError ? e.status : 0;
      error = `Could not get an installation token: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  await env.DB.prepare(
    `UPDATE chain_steps SET dispatch_status = ?, error = ?, workflow_run_id = ?, html_url = ?, status = ?, dispatched_at = ? WHERE id = ?`,
  )
    .bind(status || (error ? 0 : 200), error, runIdOnGitHub, htmlUrl, error ? null : 'queued', Date.now(), claimed.id)
    .run();
  // The trigger, from Run now: its schedules' channels hear of it, not the chain's.
  if (!error && index === 0 && startedBy) await rememberByHand(env, runIdOnGitHub, step.repo_id, step.workflow_id, startedBy);
  if (!error) return null;
  await finish(env, runId, 'failed', `${index === 0 ? 'The trigger' : `Step ${index + 1}`}: ${error}`);
  return { runId, step: index, ...(problem ?? { problem: 'start', why: error }) };
}

/**
 * A GitHub run changed (from the webhook or the per-minute check). If an
 * chain dispatched it, record it, go on once it's done, and post it to the chain's channels. Returns
 * whether a chain dispatched it: such a run never triggers a chain.
 */
export async function onStepRun(env: Env, r: GhRun, completed: boolean): Promise<boolean> {
  const row = await env.DB.prepare(
    `UPDATE chain_steps SET status = ?, conclusion = ?, html_url = COALESCE(html_url, ?),
            started_at = COALESCE(started_at, ?), completed_at = ?
      WHERE workflow_run_id = ? AND triggered = 0 AND status IS NOT 'completed'
      RETURNING run_id, step, started_at, completed_at`,
  )
    .bind(r.status, r.conclusion, r.html_url, r.run_started_at ? Date.parse(r.run_started_at) : null, completed ? Date.parse(r.updated_at) : null, r.id)
    .first<{ run_id: number; step: number; started_at: number | null; completed_at: number | null }>();
  if (row) {
    // Read before going on, which may finish the run. The next step isn't kept waiting for the posts.
    const about = await stepContext(env, row.run_id, row.step).catch((e) => (console.error('notify failed', e), null));
    let refused: StepProblem | null = null;
    try {
      if (completed) refused = await advance(env, row.run_id);
    } finally {
      if (about) await announceStep(env, about, r, row.started_at && row.completed_at ? (row.completed_at - row.started_at) / 1000 : null);
    }
    if (refused) await announceProblem(env, refused);
    return true;
  }
  // Already recorded (a second delivery), or not ours.
  return !!(await env.DB.prepare(`SELECT 1 FROM chain_steps WHERE workflow_run_id = ? AND triggered = 0 LIMIT 1`).bind(r.id).first());
}

/** Every minute: give up on runs going far too long, and ask GitHub about steps that have been quiet a while. */
export async function tickChains(env: Env, now: number): Promise<void> {
  const over = await env.DB.prepare(
    `UPDATE chain_runs SET status = 'failed', error = 'Gave up: still running after 3 days', completed_at = ?1
      WHERE id IN (SELECT id FROM chain_runs WHERE status = 'running' AND started_at < ?2 ORDER BY id LIMIT ?3)
      RETURNING id, (SELECT MAX(step) FROM chain_steps WHERE run_id = chain_runs.id AND status IS NOT 'completed') AS step`,
  )
    .bind(now, now - RUN_TIMEOUT_MS, MAX_CHECKS_PER_TICK)
    .all<{ id: number; step: number | null }>();
  for (const o of over.results) if (o.step !== null) await announceProblem(env, { runId: o.id, step: o.step, problem: 'follow', why: 'it was still running after 3 days' });
  await checkQuietSteps(env, now);
}

/** Cancel a chain's running run: nothing more of it starts. A step already running on GitHub runs to its end. */
export async function cancelChainRun(env: Env, chainId: number, by: string): Promise<boolean> {
  const r = await env.DB.prepare(
    `UPDATE chain_runs SET status = 'cancelled', error = ?, completed_at = ? WHERE chain_id = ? AND status = 'running' RETURNING id`,
  )
    .bind(`Cancelled by ${by}`, Date.now(), chainId)
    .first<{ id: number }>();
  return !!r;
}

/** A step that can't go on: record why on it, and end its run as failed. */
async function failStep(env: Env, stepId: number, runId: number, step: number, why: string): Promise<void> {
  await env.DB.prepare(`UPDATE chain_steps SET error = ? WHERE id = ?`).bind(why, stepId).run();
  await finish(env, runId, 'failed', `Step ${step + 1}: ${why}`);
  await announceProblem(env, { runId, step, problem: 'follow', why });
}

async function checkQuietSteps(env: Env, now: number): Promise<void> {
  // Written but never dispatched: the Worker stopped between the two. Give up on it.
  const lost = await env.DB.prepare(
    `UPDATE chain_steps SET error = 'Exectly stopped before it could start this step', status = NULL
      WHERE dispatch_status = 0 AND error IS NULL AND workflow_run_id IS NULL AND dispatched_at < ?
      RETURNING run_id, step`,
  )
    .bind(now - LOST_DISPATCH_MS)
    .all<{ run_id: number; step: number }>();
  for (const l of lost.results) {
    await finish(env, l.run_id, 'failed', `Step ${l.step + 1}: Exectly stopped before it could start it`);
    await announceProblem(env, { runId: l.run_id, step: l.step, problem: 'start', why: 'Exectly stopped before it could start it' });
  }

  const quiet = await env.DB.prepare(
    `SELECT st.id, st.run_id, st.workflow_run_id, a.account_id, r.steps_json, st.step
       FROM chain_steps st
       JOIN chain_runs r ON r.id = st.run_id
       JOIN chains a ON a.id = r.chain_id
      WHERE st.status IS NOT 'completed' AND st.workflow_run_id IS NOT NULL AND st.triggered = 0 AND r.status = 'running'
        AND st.dispatched_at < ?1 AND (st.checked_at IS NULL OR st.checked_at < ?2)
      ORDER BY st.checked_at IS NOT NULL, st.checked_at, st.dispatched_at
      LIMIT ?3`,
  )
    .bind(now - CHECK_AFTER_MS, now - CHECK_EVERY_MS, MAX_CHECKS_PER_TICK)
    .all<{ id: number; run_id: number; workflow_run_id: number; account_id: number; steps_json: string; step: number }>();
  for (const q of quiet.results) {
    await env.DB.prepare(`UPDATE chain_steps SET checked_at = ? WHERE id = ?`).bind(now, q.id).run();
    const step = parseSteps(q.steps_json)[q.step];
    if (!step) {
      await failStep(env, q.id, q.run_id, q.step, 'the chain no longer has this step');
      continue;
    }
    const installation = await installationOf(env, q.account_id);
    if (installation === null) {
      await failStep(env, q.id, q.run_id, q.step, 'the App is no longer installed on this account, so Exectly can’t follow it');
      continue;
    }
    try {
      const token = await installationToken(env, installation);
      const r = await gh<GhRun>(token, 'GET', `/repos/${encodeURIComponent(step.owner)}/${encodeURIComponent(step.repo)}/actions/runs/${q.workflow_run_id}`);
      await onStepRun(env, r, r.status === 'completed');
    } catch (e) {
      // Gone (deleted, or its repo is): it will never finish. Anything else is asked again later.
      if (e instanceof GitHubError && e.status === 404) await failStep(env, q.id, q.run_id, q.step, 'its run is gone from GitHub');
      else console.error('chain step check', q.id, e);
    }
  }
}

/** Runs of chains older than this are deleted with the schedules' runs. */
export async function pruneChainRuns(env: Env, before: number): Promise<void> {
  await env.DB.prepare(`DELETE FROM chain_runs WHERE started_at < ? AND status <> 'running'`).bind(before).run();
}
