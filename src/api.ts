// JSON API for the UI. Everything except the cron preview needs a session.

import { type Access, type RepoAccess, findRepo, getAccess, requireWrite } from './access.ts';
import { type Session, getSession } from './auth.ts';
import { CronError, describeCron, isValidTimeZone, nextRun, nextRuns, parseCron } from './cron.ts';
import { type Dispatchable, dispatchSchedule, recordRuns } from './dispatcher.ts';
import type { Env } from './env.ts';
import { dispatchWorkflow, gh, installationToken } from './github.ts';
import { HttpError, json } from './util.ts';
import { listDispatchable, listWorkflows } from './workflows.ts';

const MAX_INPUTS = 25;

interface RunRow {
  id: number;
  schedule_id: number;
  kind: string;
  scheduled_for: number;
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

export async function handleApi(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.slice('/api'.length);
  const method = req.method;
  if (method !== 'GET' && method !== 'HEAD') checkOrigin(req, env);

  if (path === '/cron/preview' && method === 'GET') return cronPreview(url);

  const session = await getSession(req, env);
  if (!session) throw new HttpError(401, 'Sign in required');
  const access = await getAccess(env, session, url.searchParams.has('refresh'));

  let m: RegExpExecArray | null;
  if (path === '/me' && method === 'GET') return me(env, session, access);
  if (path === '/repos' && method === 'GET') return json({ repos: access.repos });
  if ((m = /^\/repos\/(\d+)\/workflows$/.exec(path)) && method === 'GET') return repoWorkflows(env, access, Number(m[1]));
  if ((m = /^\/repos\/(\d+)\/actions$/.exec(path)) && method === 'GET') return repoActions(env, access, Number(m[1]), url.searchParams.has('refresh'));
  if ((m = /^\/repos\/(\d+)\/workflows\/(\d+)\/dispatch$/.exec(path)) && method === 'POST')
    return dispatchNow(req, env, access, Number(m[1]), Number(m[2]));
  if (path === '/schedules' && method === 'GET') return listSchedules(env, access, url);
  if (path === '/schedules' && method === 'POST') return createSchedule(req, env, session, access);
  if ((m = /^\/schedules\/(\d+)$/.exec(path))) {
    const id = Number(m[1]);
    if (method === 'GET') return getSchedule(env, access, id);
    if (method === 'PATCH') return updateSchedule(req, env, access, id);
    if (method === 'DELETE') return deleteSchedule(env, access, id);
  }
  if ((m = /^\/schedules\/(\d+)\/run$/.exec(path)) && method === 'POST') return runNow(env, access, Number(m[1]));
  if (path === '/runs' && method === 'GET') return listRuns(env, access, url);
  if (path === '/stats' && method === 'GET') return stats(env, access, url);
  throw new HttpError(404, 'Not found');
}

/** Cookies are SameSite=Lax; also require same-origin for anything that changes state. */
function checkOrigin(req: Request, env: Env): void {
  const origin = req.headers.get('origin');
  if (origin !== new URL(env.APP_URL).origin) throw new HttpError(403, 'Cross-origin request refused');
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  if (!(req.headers.get('content-type') ?? '').includes('application/json')) throw new HttpError(415, 'Send JSON');
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object');
  return body as Record<string, unknown>;
}

// ---- cron preview ----

function cronPreview(url: URL): Response {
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

// ---- me / repos / workflows ----

function me(env: Env, session: Session, access: Access): Response {
  return json({
    user: session.user,
    accounts: access.accounts,
    install_url: `https://github.com/apps/${env.GITHUB_APP_SLUG}/installations/new`,
  });
}

async function repoWorkflows(env: Env, access: Access, repoId: number): Promise<Response> {
  const repo = findRepo(access, repoId);
  const token = await installationToken(env, repo.installation_id);
  const workflows = await listDispatchable(env, token, repo.id, repo.owner, repo.name);
  return json({ repo, workflows });
}

// ---- overview: every workflow and recent run of a repo, live from GitHub ----

interface GhRun {
  id: number;
  workflow_id: number;
  name: string | null;
  display_title: string;
  event: string;
  status: string | null;
  conclusion: string | null;
  head_branch: string | null;
  html_url: string;
  run_number: number;
  run_attempt?: number;
  created_at: string;
  run_started_at?: string;
  updated_at: string;
  actor?: { login: string; avatar_url: string } | null;
}

function toRun(r: GhRun) {
  return {
    id: r.id,
    workflow_id: r.workflow_id,
    name: r.name,
    title: r.display_title,
    event: r.event,
    status: r.status,
    conclusion: r.conclusion,
    branch: r.head_branch,
    html_url: r.html_url,
    number: r.run_number,
    attempt: r.run_attempt ?? 1,
    created_at: Date.parse(r.created_at),
    started_at: r.run_started_at ? Date.parse(r.run_started_at) : null,
    updated_at: Date.parse(r.updated_at),
    actor: r.actor?.login ?? null,
  };
}

/** Shown runs per repo; the latest 100 are read to find each workflow's last run. */
const OVERVIEW_RUNS = 30;
const OVERVIEW_CACHE_SECONDS = 30;

async function repoActions(env: Env, access: Access, repoId: number, refresh: boolean): Promise<Response> {
  const repo = findRepo(access, repoId);
  // The answer is the same for everyone who can see the repo (access was
  // checked above), so it's cached per repo for a few seconds.
  const cacheKey = new Request(`${env.APP_URL}/__cache/repo-actions/${repo.id}`);
  const cache = typeof caches === 'undefined' ? null : caches.default;
  if (cache && !refresh) {
    const hit = await cache.match(cacheKey);
    if (hit) return withRepo(await hit.json(), repo);
  }

  const token = await installationToken(env, repo.installation_id);
  const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  const [workflows, runList] = await Promise.all([
    listWorkflows(env, token, repo.id, repo.owner, repo.name),
    gh<{ workflow_runs: GhRun[] }>(token, 'GET', `${base}/actions/runs?per_page=100`),
  ]);
  const runs = runList.workflow_runs.map(toRun);
  const lastByWorkflow = new Map<number, ReturnType<typeof toRun>>();
  for (const r of runs) if (!lastByWorkflow.has(r.workflow_id)) lastByWorkflow.set(r.workflow_id, r);

  const data = {
    workflows: workflows.map((w) => ({ ...w, last_run: lastByWorkflow.get(w.id) ?? null })),
    runs: runs.slice(0, OVERVIEW_RUNS),
    fetched_at: Date.now(),
  };
  if (cache) {
    await cache.put(cacheKey, new Response(JSON.stringify(data), { headers: { 'cache-control': `max-age=${OVERVIEW_CACHE_SECONDS}` } }));
  }
  return withRepo(data, repo);
}

async function withRepo(data: Record<string, unknown>, repo: RepoAccess): Promise<Response> {
  return json({ repo, ...data });
}

/** Run a workflow once, now, without a schedule. */
async function dispatchNow(req: Request, env: Env, access: Access, repoId: number, workflowId: number): Promise<Response> {
  const repo = findRepo(access, repoId);
  requireWrite(repo);
  const body = await readBody(req);
  const inputs = validInputs(body.inputs);
  const ref = validRef(body.ref, repo.default_branch);

  const token = await installationToken(env, repo.installation_id);
  const workflow = (await listDispatchable(env, token, repo.id, repo.owner, repo.name)).find((w) => w.id === workflowId);
  if (!workflow) throw new HttpError(400, 'That workflow has no workflow_dispatch trigger on the default branch');
  const missing = Object.entries(workflow.inputs).filter(([k, i]) => i.required && i.default === null && !(k in inputs));
  if (missing.length) throw new HttpError(400, `Missing required input: ${missing.map(([k]) => k).join(', ')}`);

  const r = await dispatchWorkflow(token, repo.owner, repo.name, workflow.id, ref, inputs);
  if (r.error) throw new HttpError(502, `GitHub refused the dispatch (${r.status}): ${r.error}`);
  if (typeof caches !== 'undefined') await caches.default.delete(new Request(`${env.APP_URL}/__cache/repo-actions/${repo.id}`));
  return json({ ok: true, html_url: r.htmlUrl });
}

// ---- schedules ----

function accessibleIds(access: Access): string {
  return JSON.stringify(access.repos.map((r) => r.id));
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
    inputs: JSON.parse(s.inputs_json || '{}'),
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

async function listSchedules(env: Env, access: Access, url: URL): Promise<Response> {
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

async function getSchedule(env: Env, access: Access, id: number): Promise<Response> {
  const row = await loadSchedule(env, access, id);
  const runs = await env.DB.prepare(`SELECT * FROM runs WHERE schedule_id = ? ORDER BY dispatched_at DESC LIMIT 50`).bind(id).all<RunRow>();
  return json({ schedule: toApi(row, access), runs: runs.results });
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

function validInputs(v: unknown): Record<string, string> {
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

function validRef(v: unknown, fallback: string): string {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v !== 'string' || !/^[\w./-]{1,250}$/.test(v)) throw new HttpError(400, 'ref must be a branch or tag name');
  return v;
}

async function createSchedule(req: Request, env: Env, session: Session, access: Access): Promise<Response> {
  const body = await readBody(req);
  const repo = findRepo(access, Number(body.repo_id));
  requireWrite(repo);
  const { cron, timezone } = validCron(body.cron, body.timezone);
  const inputs = validInputs(body.inputs);
  const ref = validRef(body.ref, repo.default_branch);
  const enabled = body.enabled !== false;

  const token = await installationToken(env, repo.installation_id);
  const workflow = (await listDispatchable(env, token, repo.id, repo.owner, repo.name)).find((w) => w.id === Number(body.workflow_id));
  if (!workflow) throw new HttpError(400, 'That workflow has no workflow_dispatch trigger on the default branch');
  const missing = Object.entries(workflow.inputs).filter(([k, i]) => i.required && i.default === null && !(k in inputs));
  if (missing.length) throw new HttpError(400, `Missing required input: ${missing.map(([k]) => k).join(', ')}`);

  const now = Date.now();
  const next = enabled ? nextRun(parseCron(cron), timezone, now) : null;
  const row = await env.DB.prepare(
    `INSERT INTO schedules (account_id, repo_id, owner, repo, workflow_id, workflow_path, workflow_name, ref, inputs_json,
                            cron, timezone, enabled, next_run_at, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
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
      cron,
      timezone,
      enabled ? 1 : 0,
      next,
      session.user.id,
      now,
      now,
    )
    .first<{ id: number }>();
  return getSchedule(env, access, row!.id).then((r) => new Response(r.body, { status: 201, headers: r.headers }));
}

async function updateSchedule(req: Request, env: Env, access: Access, id: number): Promise<Response> {
  const s = await loadSchedule(env, access, id);
  requireWrite(findRepo(access, s.repo_id));
  const body = await readBody(req);

  const { cron, timezone } =
    body.cron !== undefined || body.timezone !== undefined
      ? validCron(body.cron ?? s.cron, body.timezone ?? s.timezone)
      : { cron: s.cron, timezone: s.timezone };
  const ref = body.ref !== undefined ? validRef(body.ref, s.ref) : s.ref;
  const inputs = body.inputs !== undefined ? JSON.stringify(validInputs(body.inputs)) : s.inputs_json;
  const enabled = body.enabled !== undefined ? body.enabled === true : s.enabled === 1;

  const now = Date.now();
  const timingChanged = cron !== s.cron || timezone !== s.timezone || enabled !== (s.enabled === 1);
  const next = !enabled ? null : timingChanged || s.next_run_at === null ? nextRun(parseCron(cron), timezone, now) : s.next_run_at;
  const resumed = enabled && s.enabled !== 1;

  await env.DB.prepare(
    `UPDATE schedules SET cron = ?1, timezone = ?2, ref = ?3, inputs_json = ?4, enabled = ?5, next_run_at = ?6,
            failure_streak = CASE WHEN ?7 THEN 0 ELSE failure_streak END,
            pause_kind = CASE WHEN ?8 THEN NULL WHEN ?6 IS NULL AND pause_kind IS NULL THEN 'user' ELSE pause_kind END,
            paused_reason = CASE WHEN ?8 THEN NULL ELSE paused_reason END,
            updated_at = ?9
      WHERE id = ?10`,
  )
    .bind(cron, timezone, ref, inputs, enabled ? 1 : 0, next, resumed ? 1 : 0, enabled ? 1 : 0, now, id)
    .run();
  return getSchedule(env, access, id);
}

async function deleteSchedule(env: Env, access: Access, id: number): Promise<Response> {
  const s = await loadSchedule(env, access, id);
  requireWrite(findRepo(access, s.repo_id));
  await env.DB.prepare(`DELETE FROM schedules WHERE id = ?`).bind(id).run();
  return json({ ok: true });
}

async function runNow(env: Env, access: Access, id: number): Promise<Response> {
  const s = await loadSchedule(env, access, id);
  requireWrite(findRepo(access, s.repo_id));
  const result = await dispatchSchedule(env, s);
  await recordRuns(env, [{ schedule: s, kind: 'manual', scheduledFor: result.dispatchedAt, result }]);
  if (result.error) throw new HttpError(502, `GitHub refused the dispatch (${result.status}): ${result.error}`);
  return json({ ok: true, html_url: result.htmlUrl });
}

// ---- runs & stats ----

async function listRuns(env: Env, access: Access, url: URL): Promise<Response> {
  const limit = Math.min(Number(url.searchParams.get('limit')) || 30, 100);
  const account = url.searchParams.get('account_id');
  const rows = await env.DB.prepare(
    `SELECT r.*, s.owner, s.repo, s.workflow_name
       FROM runs r JOIN schedules s ON s.id = r.schedule_id
      WHERE s.repo_id IN (SELECT value FROM json_each(?1))
        AND (?2 IS NULL OR s.account_id = ?2)
      ORDER BY r.dispatched_at DESC LIMIT ?3`,
  )
    .bind(accessibleIds(access), account ? Number(account) : null, limit)
    .all();
  return json({ runs: rows.results });
}

async function stats(env: Env, access: Access, url: URL): Promise<Response> {
  const days = Math.min(Number(url.searchParams.get('days')) || 7, 30);
  const account = url.searchParams.get('account_id');
  const since = Date.now() - days * 86_400_000;
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS runs,
            SUM(r.error IS NOT NULL) AS dispatch_failed,
            SUM(r.conclusion = 'success') AS succeeded,
            SUM(r.conclusion IS NOT NULL AND r.conclusion <> 'success') AS failed,
            AVG(CASE WHEN r.kind = 'schedule' AND r.error IS NULL THEN r.dispatched_at - r.scheduled_for END) AS avg_delay_ms,
            MAX(CASE WHEN r.kind = 'schedule' AND r.error IS NULL THEN r.dispatched_at - r.scheduled_for END) AS max_delay_ms
       FROM runs r JOIN schedules s ON s.id = r.schedule_id
      WHERE r.dispatched_at >= ?1
        AND s.repo_id IN (SELECT value FROM json_each(?2))
        AND (?3 IS NULL OR s.account_id = ?3)`,
  )
    .bind(since, accessibleIds(access), account ? Number(account) : null)
    .first();
  return json({ days, ...row });
}
