// Schedules: list, create, change, delete, run now; and the cron preview.

import { type Access, type RepoAccess, findRepo, requireWrite } from '../access.ts';
import { type Session } from '../auth.ts';
import { CronError, describeCron, isValidTimeZone, nextRun, nextRuns, parseCron } from '../cron.ts';
import { type CronHistory, cronHistory } from '../githubCron.ts';
import { type Dispatchable, announceRefused, armClock, dispatchSchedule, recordRuns } from '../dispatcher.ts';
import type { Env } from '../env.ts';
import { GitHubError, gh, installationToken } from '../github.ts';
import { HttpError, decodeBase64Utf8, json } from '../util.ts';
import { type NotifyChoice, validNotify } from '../notify.ts';
import { type GhRun, toRun } from '../live.ts';
import { type GhCron, type WorkflowInput, dispatchInfo, listDispatchable } from '../workflows.ts';
import { changedInputs, parseJson, validTags } from '../scheduleLabels.ts';
import { MAX_INPUTS, type RunRow, accessibleIds, readBody } from './http.ts';

export function cronPreview(url: URL): Response {
  const expr = url.searchParams.get('expr') ?? '';
  const tz = url.searchParams.get('tz') || 'UTC';
  if (!isValidTimeZone(tz)) return json({ ok: false, error: `Unknown time zone "${tz}"` });
  try {
    const cron = parseCron(expr);
    const next = nextRuns(cron, tz, Date.now(), 5);
    if (!next.length) return json({ ok: false, error: 'This expression never matches' });
    return json({ ok: true, description: describeCron(expr), next });
  } catch (e) {
    return json({ ok: false, error: e instanceof CronError ? e.message : 'Invalid expression' });
  }
}

interface ScheduleWithLast extends Dispatchable {
  account_login: string;
  last_id?: number | null;
  last_kind?: string | null;
  last_scheduled_for?: number | null;
  last_dispatched_at?: number | null;
  last_error?: string | null;
  last_html_url?: string | null;
  last_status?: string | null;
  last_conclusion?: string | null;
}

function toApi(s: ScheduleWithLast, access: Access) {
  const repo = access.repos.find((r) => r.id === s.repo_id);
  let description = '';
  try {
    description = describeCron(s.cron);
  } catch {
    description = 'Invalid expression';
  }
  return {
    id: s.id,
    account_id: s.account_id,
    account: s.account_login,
    repo_id: s.repo_id,
    owner: s.owner,
    repo: s.repo,
    workflow_id: s.workflow_id,
    workflow_path: s.workflow_path,
    workflow_name: s.workflow_name,
    ref: s.ref,
    inputs: parseJson(s.inputs_json, {}),
    changed_inputs: parseJson(s.changed_inputs_json, []),
    tags: parseJson(s.tags_json, []),
    cron: s.cron,
    timezone: s.timezone,
    description,
    enabled: s.enabled === 1,
    next_run_at: s.next_run_at,
    failure_streak: s.failure_streak,
    pause_kind: s.pause_kind,
    paused_reason: s.paused_reason,
    can_write: repo?.can_write ?? false,
    last_run: s.last_id
      ? {
          id: s.last_id,
          kind: s.last_kind,
          scheduled_for: s.last_scheduled_for,
          dispatched_at: s.last_dispatched_at,
          error: s.last_error,
          html_url: s.last_html_url,
          status: s.last_status,
          conclusion: s.last_conclusion,
        }
      : null,
  };
}

const SCHEDULE_SELECT = `
  SELECT s.*, a.login AS account_login, a.installation_id,
         r.id AS last_id, r.kind AS last_kind, r.scheduled_for AS last_scheduled_for,
         r.dispatched_at AS last_dispatched_at, r.error AS last_error, r.html_url AS last_html_url,
         r.status AS last_status, r.conclusion AS last_conclusion
    FROM schedules s
    JOIN accounts a ON a.id = s.account_id
    LEFT JOIN runs r ON r.id = s.last_run_id`;

export async function listSchedules(env: Env, access: Access, url: URL): Promise<Response> {
  const account = url.searchParams.get('account_id');
  const rows = await env.DB.prepare(
    `${SCHEDULE_SELECT}
      WHERE s.repo_id IN (SELECT value FROM json_each(?1))
        AND (?2 IS NULL OR s.account_id = ?2)
      ORDER BY s.owner, s.repo, s.workflow_name, s.id`,
  )
    .bind(accessibleIds(access), account ? Number(account) : null)
    .all<ScheduleWithLast>();
  return json({ schedules: rows.results.map((s) => toApi(s, access)) });
}

async function loadSchedule(env: Env, access: Access, id: number): Promise<ScheduleWithLast> {
  const row = await env.DB.prepare(`${SCHEDULE_SELECT} WHERE s.id = ?`).bind(id).first<ScheduleWithLast>();
  if (!row || !access.repos.some((r) => r.id === row.repo_id)) throw new HttpError(404, 'Schedule not found');
  return row;
}

export async function getSchedule(env: Env, access: Access, id: number): Promise<Response> {
  const row = await loadSchedule(env, access, id);
  const [runs, github] = await Promise.all([
    env.DB.prepare(`SELECT * FROM runs WHERE schedule_id = ? ORDER BY dispatched_at DESC LIMIT 50`).bind(id).all<RunRow>(),
    // The page still opens if GitHub can't be asked; it just shows Exectly's runs.
    githubCronRuns(env, findRepo(access, row.repo_id), row.workflow_id, row.workflow_path).catch((e) => {
      console.error('GitHub cron runs', e);
      return null;
    }),
  ]);
  return json({ schedule: { ...toApi(row, access), notify: await scheduleNotify(env, id) }, runs: runs.results, github });
}

async function scheduleNotify(env: Env, id: number): Promise<NotifyChoice[]> {
  const rows = await env.DB.prepare(`SELECT destination_id, on_started, on_succeeded, on_failed FROM schedule_notify WHERE schedule_id = ? ORDER BY destination_id`)
    .bind(id)
    .all<{ destination_id: number; on_started: number; on_succeeded: number; on_failed: number }>();
  return rows.results.map((r) => ({
    destination_id: r.destination_id,
    events: [r.on_started && 'started', r.on_succeeded && 'succeeded', r.on_failed && 'failed'].filter(Boolean) as NotifyChoice['events'],
  }));
}

/** Replace a schedule's channels. They must be its own account's. */
async function saveNotify(env: Env, scheduleId: number, accountId: number, choices: NotifyChoice[]): Promise<void> {
  if (choices.length) {
    const found = await env.DB.prepare(`SELECT id FROM destinations WHERE account_id = ? AND id IN (SELECT value FROM json_each(?))`)
      .bind(accountId, JSON.stringify(choices.map((c) => c.destination_id)))
      .all<{ id: number }>();
    if (found.results.length !== choices.length) throw new HttpError(400, 'A notification destination is gone, or belongs to another account');
  }
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM schedule_notify WHERE schedule_id = ?`).bind(scheduleId),
    ...choices.map((c) =>
      env.DB.prepare(`INSERT INTO schedule_notify (schedule_id, destination_id, on_started, on_succeeded, on_failed) VALUES (?, ?, ?, ?, ?)`).bind(
        scheduleId,
        c.destination_id,
        c.events.includes('started') ? 1 : 0,
        c.events.includes('succeeded') ? 1 : 0,
        c.events.includes('failed') ? 1 : 0,
      ),
    ),
  ]);
}

/** GitHub's own cron runs read per page: one page, the latest 100. */
export const CRON_RUNS = 100;

/** The workflow file is read at most at this many commits; older runs go unmeasured. */
const CRON_COMMITS = 20;

export const CRON_RUNS_CACHE_SECONDS = 60;

/**
 * The runs GitHub started from the workflow's own cron (before it was moved
 * to Exectly, or while both ran it), each against the cron the file had at
 * that run's commit. Cached a minute per workflow.
 */
async function githubCronRuns(env: Env, repo: RepoAccess, workflowId: number, path: string): Promise<CronHistory> {
  const cache = typeof caches === 'undefined' ? null : caches.default;
  const key = new Request(`${env.APP_URL}/__cache/cron-runs-tz/${repo.id}/${workflowId}`);
  const hit = cache && (await cache.match(key));
  if (hit) return hit.json();

  const token = await installationToken(env, repo.installation_id);
  const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  const list = await gh<{ workflow_runs: GhRun[] }>(token, 'GET', `${base}/actions/workflows/${workflowId}/runs?event=schedule&per_page=${CRON_RUNS}`);
  const runs = list.workflow_runs.map((r) => ({ ...toRun(r), head_sha: r.head_sha }));
  const shas = [...new Set(runs.map((r) => r.head_sha).filter((s): s is string => !!s))].slice(0, CRON_COMMITS);
  const cronsAt = new Map(await Promise.all(shas.map(async (sha) => [sha, await cronsAtCommit(env, token, repo, path, sha)] as const)));
  const data = cronHistory(runs, cronsAt);
  if (cache) await cache.put(key, new Response(JSON.stringify(data), { headers: { 'cache-control': `max-age=${CRON_RUNS_CACHE_SECONDS}` } }));
  return data;
}

/** The crons in a workflow file at one commit, with their time zones. A commit never changes, so this is cached for good. */
export async function cronsAtCommit(env: Env, token: string, repo: RepoAccess, path: string, sha: string): Promise<GhCron[]> {
  const cache = typeof caches === 'undefined' ? null : caches.default;
  const key = new Request(`${env.APP_URL}/__cache/crons-at-tz/${repo.id}/${sha}/${encodeURIComponent(path)}`);
  const hit = cache && (await cache.match(key));
  if (hit) return hit.json();
  const file = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;
  let crons: GhCron[] = [];
  try {
    const f = await gh<{ content: string }>(token, 'GET', `${file}?ref=${sha}`);
    crons = dispatchInfo(decodeBase64Utf8(f.content)).crons;
  } catch (e) {
    if (!(e instanceof GitHubError && e.status === 404)) throw e; // the file wasn't there at that commit
  }
  if (cache) await cache.put(key, new Response(JSON.stringify(crons), { headers: { 'cache-control': 'max-age=31536000, immutable' } }));
  return crons;
}

function validCron(cron: unknown, tz: unknown): { cron: string; timezone: string } {
  if (typeof cron !== 'string' || !cron.trim()) throw new HttpError(400, 'cron is required');
  const timezone = typeof tz === 'string' && tz ? tz : 'UTC';
  if (!isValidTimeZone(timezone)) throw new HttpError(400, `Unknown time zone "${timezone}"`);
  try {
    if (nextRun(parseCron(cron), timezone, Date.now()) === null) throw new HttpError(400, 'This cron expression never matches');
  } catch (e) {
    if (e instanceof CronError) throw new HttpError(400, e.message);
    throw e;
  }
  return { cron: cron.trim().replace(/\s+/g, ' '), timezone };
}

export function validInputs(v: unknown): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'inputs must be an object');
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > MAX_INPUTS) throw new HttpError(400, `GitHub accepts at most ${MAX_INPUTS} inputs`);
  const out: Record<string, string> = {};
  for (const [k, val] of entries) {
    if (val === undefined || val === null || val === '') continue;
    if (!['string', 'number', 'boolean'].includes(typeof val)) throw new HttpError(400, `Input "${k}" must be a string, number or boolean`);
    out[k] = String(val);
  }
  return out;
}

export function validRef(v: unknown, fallback: string): string {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v !== 'string' || !/^[\w./-]{1,250}$/.test(v)) throw new HttpError(400, 'ref must be a branch or tag name');
  return v;
}

export async function createSchedule(req: Request, env: Env, session: Session, access: Access): Promise<Response> {
  const body = await readBody(req);
  const repo = findRepo(access, Number(body.repo_id));
  requireWrite(repo);
  const { cron, timezone } = validCron(body.cron, body.timezone);
  const inputs = validInputs(body.inputs);
  const ref = validRef(body.ref, repo.default_branch);
  const enabled = body.enabled !== false;
  const notify = body.notify !== undefined ? validNotify(body.notify) : [];
  const tags = validTags(body.tags);

  const token = await installationToken(env, repo.installation_id);
  const workflow = (await listDispatchable(env, token, repo.id, repo.owner, repo.name)).find((w) => w.id === Number(body.workflow_id));
  if (!workflow) throw new HttpError(400, 'That workflow has no workflow_dispatch trigger on the default branch');
  const missing = Object.entries(workflow.inputs).filter(([k, i]) => i.required && i.default === null && !(k in inputs));
  if (missing.length) throw new HttpError(400, `Missing required input: ${missing.map(([k]) => k).join(', ')}`);

  const now = Date.now();
  const next = enabled ? nextRun(parseCron(cron), timezone, now) : null;
  const row = await env.DB.prepare(
    `INSERT INTO schedules (account_id, repo_id, owner, repo, workflow_id, workflow_path, workflow_name, ref, inputs_json,
                            changed_inputs_json, tags_json, cron, timezone, enabled, next_run_at, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(
      repo.account_id,
      repo.id,
      repo.owner,
      repo.name,
      workflow.id,
      workflow.path,
      workflow.name,
      ref,
      JSON.stringify(inputs),
      JSON.stringify(changedInputs(inputs, workflow.inputs)),
      JSON.stringify(tags),
      cron,
      timezone,
      enabled ? 1 : 0,
      next,
      session.user.id,
      now,
      now,
    )
    .first<{ id: number }>();
  if (notify.length) await saveNotify(env, row!.id, repo.account_id, notify);
  if (next !== null) await armClock(env);
  return getSchedule(env, access, row!.id).then((r) => new Response(r.body, { status: 201, headers: r.headers }));
}

export async function updateSchedule(req: Request, env: Env, access: Access, id: number): Promise<Response> {
  const s = await loadSchedule(env, access, id);
  requireWrite(findRepo(access, s.repo_id));
  const body = await readBody(req);

  const { cron, timezone } =
    body.cron !== undefined || body.timezone !== undefined
      ? validCron(body.cron ?? s.cron, body.timezone ?? s.timezone)
      : { cron: s.cron, timezone: s.timezone };
  const ref = body.ref !== undefined ? validRef(body.ref, s.ref) : s.ref;
  let inputs = s.inputs_json;
  let changed = s.changed_inputs_json;
  if (body.inputs !== undefined) {
    const values = validInputs(body.inputs);
    inputs = JSON.stringify(values);
    changed = JSON.stringify(changedInputs(values, await workflowInputs(env, findRepo(access, s.repo_id), s.workflow_id)));
  }
  const tags = body.tags !== undefined ? JSON.stringify(validTags(body.tags)) : s.tags_json;
  const enabled = body.enabled !== undefined ? body.enabled === true : s.enabled === 1;
  if (body.notify !== undefined) await saveNotify(env, id, s.account_id, validNotify(body.notify));

  const now = Date.now();
  const timingChanged = cron !== s.cron || timezone !== s.timezone || enabled !== (s.enabled === 1);
  // A new next run only when the timing changed. Otherwise the row keeps the one it has now: the
  // dispatcher may have claimed the slot read above while this request waited on GitHub, and
  // writing that slot back would send it again.
  // A row that lost its next run meanwhile (Exectly paused it) gets a fresh one, not none.
  const recompute = !enabled || timingChanged || s.next_run_at === null;
  const fresh = enabled ? nextRun(parseCron(cron), timezone, now) : null;
  const next = recompute ? fresh : s.next_run_at;
  const resumed = enabled && s.enabled !== 1;

  await env.DB.prepare(
    `UPDATE schedules SET cron = ?1, timezone = ?2, ref = ?3, inputs_json = ?4, enabled = ?5,
            next_run_at = CASE WHEN ?13 OR next_run_at IS NULL THEN ?14 ELSE next_run_at END,
            changed_inputs_json = ?11, tags_json = ?12,
            failure_streak = CASE WHEN ?7 THEN 0 ELSE failure_streak END,
            pause_kind = CASE WHEN ?8 THEN NULL WHEN ?6 IS NULL AND pause_kind IS NULL THEN 'user' ELSE pause_kind END,
            paused_reason = CASE WHEN ?8 THEN NULL ELSE paused_reason END,
            updated_at = ?9
      WHERE id = ?10`,
  )
    .bind(cron, timezone, ref, inputs, enabled ? 1 : 0, next, resumed ? 1 : 0, enabled ? 1 : 0, now, id, changed, tags, recompute ? 1 : 0, fresh)
    .run();
  if (next !== s.next_run_at) await armClock(env);
  return getSchedule(env, access, id);
}

/**
 * A workflow's declared inputs, to tell which of a schedule's values differ
 * from the defaults. Null when GitHub can't be asked or the workflow can't be
 * dispatched any more: then every value set counts as changed.
 */
async function workflowInputs(env: Env, repo: RepoAccess, workflowId: number): Promise<Record<string, WorkflowInput> | null> {
  try {
    const token = await installationToken(env, repo.installation_id);
    return (await listDispatchable(env, token, repo.id, repo.owner, repo.name)).find((w) => w.id === workflowId)?.inputs ?? null;
  } catch (e) {
    console.error('workflow inputs', e);
    return null;
  }
}

export async function deleteSchedule(env: Env, access: Access, id: number): Promise<Response> {
  const s = await loadSchedule(env, access, id);
  requireWrite(findRepo(access, s.repo_id));
  await env.DB.prepare(`DELETE FROM schedules WHERE id = ?`).bind(id).run();
  return json({ ok: true });
}

export async function runNow(env: Env, session: Session, access: Access, id: number): Promise<Response> {
  const s = await loadSchedule(env, access, id);
  requireWrite(findRepo(access, s.repo_id));
  // As the person, like the Run button: only scheduled runs show the bot.
  const result = await dispatchSchedule(env, s, session.accessToken);
  const entries = [{ schedule: s, kind: 'manual' as const, scheduledFor: result.dispatchedAt, result }];
  await announceRefused(env, entries, await recordRuns(env, entries), 10);
  if (result.error) throw new HttpError(502, `GitHub refused the dispatch (${result.status}): ${result.error}`);
  return json({ ok: true, html_url: result.htmlUrl });
}

// ---- notification destinations ----
// An account's Slack and Google Chat channels. Anyone who can push to one of
// its repos can add one and use any. Changing or deleting one also needs push
// access to the repos of every schedule posting to it (see canChange).
