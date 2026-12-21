// JSON API for the UI. Everything except the cron preview needs a session.

import { type Access, type RepoAccess, findRepo, getAccess, reposKey, requireWrite } from './access.ts';
import { type Session, deleteMe, getSession } from './auth.ts';
import { CronError, describeCron, isValidTimeZone, nextRun, nextRuns, parseCron, toGithubCron } from './cron.ts';
import { type CronHistory, cronHistory, cronSummary, githubCron, withLateness } from './githubCron.ts';
import { type Dispatchable, announceRefused, armClock, dispatchSchedule, recordRuns } from './dispatcher.ts';
import type { Env } from './env.ts';
import { GitHubError, dispatchWorkflow, gh, installationToken } from './github.ts';
import { HttpError, decodeBase64Utf8, encodeBase64Utf8, json, seal, unseal } from './util.ts';
import { type DestinationKind, KIND_LABEL, type NotifyChoice, canChange, postMessage, urlHint, validName, validNotify, validWebhook } from './notify.ts';
import { type GhRun, toRun } from './live.ts';
import { type CronToAdd, EditError, type WorkflowChange, applyChange } from './workflowEdit.ts';
import { type FlowJob, type GhCron, type WorkflowInput, dispatchInfo, flowJobs, ghCrons, listDispatchable, listWorkflows } from './workflows.ts';
import { changedInputs, parseJson, validTags } from './scheduleLabels.ts';
import { MAX_STEPS, type Step, WHENS, type When, seesEveryRepo, stepsLine, treeProblem } from './chains.ts';
import { type ChainRow, cancelChainRun, parseSteps, runChainNow as startRunNow } from './chainRunner.ts';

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
  if (path === '/me' && method === 'DELETE') return deleteMe(env, session);
  if (path === '/live' && method === 'GET') return openLive(req, env, access, url);
  if (path === '/repos' && method === 'GET') return json({ repos: access.repos });
  if ((m = /^\/repos\/(\d+)\/workflows$/.exec(path)) && method === 'GET') return repoWorkflows(env, access, Number(m[1]));
  if ((m = /^\/repos\/(\d+)\/branches$/.exec(path)) && method === 'GET') return repoBranches(env, access, Number(m[1]));
  if ((m = /^\/repos\/(\d+)\/actions$/.exec(path)) && method === 'GET') return repoActions(env, access, Number(m[1]), url.searchParams.has('refresh'));
  if ((m = /^\/repos\/(\d+)\/runs$/.exec(path)) && method === 'GET') return olderRuns(env, access, Number(m[1]), Number(url.searchParams.get('before')));
  if ((m = /^\/repos\/(\d+)\/runs\/(\d+)\/flow$/.exec(path)) && method === 'GET')
    return runFlow(env, access, Number(m[1]), Number(m[2]), Number(url.searchParams.get('attempt')) || null);
  if ((m = /^\/repos\/(\d+)\/flow$/.exec(path)) && method === 'GET') return workflowFlow(env, access, Number(m[1]), url.searchParams.get('path') ?? '');
  if ((m = /^\/repos\/(\d+)\/workflows\/(\d+)\/dispatch$/.exec(path)) && method === 'POST')
    return dispatchNow(req, env, session, access, Number(m[1]), Number(m[2]));
  if ((m = /^\/repos\/(\d+)\/workflows\/(\d+)\/edit$/.exec(path)) && method === 'POST')
    return editWorkflow(req, env, session, access, Number(m[1]), Number(m[2]));
  if (path === '/schedules' && method === 'GET') return listSchedules(env, access, url);
  if (path === '/schedules' && method === 'POST') return createSchedule(req, env, session, access);
  if ((m = /^\/schedules\/(\d+)$/.exec(path))) {
    const id = Number(m[1]);
    if (method === 'GET') return getSchedule(env, access, id);
    if (method === 'PATCH') return updateSchedule(req, env, access, id);
    if (method === 'DELETE') return deleteSchedule(env, access, id);
  }
  if ((m = /^\/schedules\/(\d+)\/run$/.exec(path)) && method === 'POST') return runNow(env, session, access, Number(m[1]));
  if (path === '/chains' && method === 'GET') return listChains(env, access, url);
  if (path === '/chains' && method === 'POST') return createChain(req, env, session, access);
  if ((m = /^\/chains\/(\d+)$/.exec(path))) {
    const id = Number(m[1]);
    if (method === 'GET') return getChain(env, access, id);
    if (method === 'PATCH') return updateChain(req, env, access, id);
    if (method === 'DELETE') return deleteChain(env, access, id);
  }
  if ((m = /^\/chains\/(\d+)\/run$/.exec(path)) && method === 'POST') return runChainNow(env, session, access, Number(m[1]));
  if ((m = /^\/chains\/(\d+)\/cancel$/.exec(path)) && method === 'POST') return cancelChain(env, session, access, Number(m[1]));
  if (path === '/destinations' && method === 'GET') return listDestinations(env, access);
  if (path === '/destinations' && method === 'POST') return createDestination(req, env, session, access);
  if (path === '/destinations/test' && method === 'POST') return testDestination(req, env, access);
  if ((m = /^\/destinations\/(\d+)$/.exec(path))) {
    const id = Number(m[1]);
    if (method === 'PATCH') return updateDestination(req, env, session, access, id);
    if (method === 'DELETE') return deleteDestination(env, access, id);
  }
  if (path === '/runs' && method === 'GET') return listRuns(env, access, url);
  if (path === '/stats' && method === 'GET') return stats(env, access, url);
  if (path === '/stats/github' && method === 'GET') return githubStats(env, access, url);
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
    repos_key: reposKey(access),
    install_url: `https://github.com/apps/${env.GITHUB_APP_SLUG}/installations/new`,
    bot_login: `${env.GITHUB_APP_SLUG}[bot]`,
    // GitHub's webhooks only reach a public URL; locally the page polls instead.
    push: env.APP_URL.startsWith('https://'),
  });
}

/** WebSocket for live run updates of one account, limited to the repos this person can see. */
function openLive(req: Request, env: Env, access: Access, url: URL): Response | Promise<Response> {
  if ((req.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') throw new HttpError(426, 'Expected a WebSocket');
  if (req.headers.get('origin') !== new URL(env.APP_URL).origin) throw new HttpError(403, 'Cross-origin request refused');
  const accountId = Number(url.searchParams.get('account'));
  if (!access.accounts.some((a) => a.id === accountId)) throw new HttpError(404, 'Unknown account');
  const repos = access.repos.filter((r) => r.account_id === accountId).map((r) => r.id);
  const hub = env.LIVE.get(env.LIVE.idFromName(String(accountId)));
  return hub.fetch(new Request(req.url, { headers: { upgrade: 'websocket', 'x-exectly-repos': JSON.stringify(repos) } }));
}

async function repoWorkflows(env: Env, access: Access, repoId: number): Promise<Response> {
  const repo = findRepo(access, repoId);
  const token = await installationToken(env, repo.installation_id);
  const workflows = await listDispatchable(env, token, repo.id, repo.owner, repo.name);
  return json({ repo, workflows });
}

/** Branch names, default first, for the branch pickers. Cached a minute per repo. */
const MAX_BRANCH_PAGES = 5;
async function repoBranches(env: Env, access: Access, repoId: number): Promise<Response> {
  const repo = findRepo(access, repoId);
  const cacheKey = new Request(`${env.APP_URL}/__cache/repo-branches/${repo.id}`);
  const cache = typeof caches === 'undefined' ? null : caches.default;
  const hit = cache && (await cache.match(cacheKey));
  if (hit) return json(await hit.json());

  const token = await installationToken(env, repo.installation_id);
  const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/branches?per_page=100`;
  const names: string[] = [];
  let more = false;
  for (let page = 1; page <= MAX_BRANCH_PAGES; page++) {
    const list = await gh<{ name: string }[]>(token, 'GET', `${base}&page=${page}`);
    names.push(...list.map((b) => b.name));
    more = list.length === 100;
    if (!more) break;
  }
  const others = names.filter((n) => n !== repo.default_branch).sort((a, b) => a.localeCompare(b));
  const data = { default_branch: repo.default_branch, branches: [repo.default_branch, ...others], truncated: more };
  if (cache) await cache.put(cacheKey, new Response(JSON.stringify(data), { headers: { 'cache-control': 'max-age=60' } }));
  return json(data);
}

// ---- overview: every workflow and recent run of a repo, live from GitHub ----

/** Shown runs per repo; the latest 100 are read to find each workflow's last run. */
const OVERVIEW_RUNS = 30;
const OVERVIEW_CACHE_SECONDS = 30;

async function repoActions(env: Env, access: Access, repoId: number, refresh: boolean): Promise<Response> {
  const repo = findRepo(access, repoId);
  // The answer is the same for everyone who can see the repo (access was
  // checked above), so it's cached per repo for a few seconds.
  const cacheKey = new Request(`${env.APP_URL}/__cache/repo-actions-tz/${repo.id}`);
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
    workflows: workflows.map((w) => ({ ...w, last_run: lastByWorkflow.get(w.id) ?? null, ...githubCron(w.id, w.crons, runs) })),
    runs: withLateness(runs.slice(0, OVERVIEW_RUNS), new Map(workflows.map((w) => [w.id, w.crons]))),
    fetched_at: Date.now(),
  };
  if (cache) {
    await cache.put(cacheKey, new Response(JSON.stringify(data), { headers: { 'cache-control': `max-age=${OVERVIEW_CACHE_SECONDS}` } }));
  }
  return withRepo(data, repo);
}

/** Older runs, read a page at a time for the Overview's "Show older". */
const OLDER_RUNS = 100;
/** The workflow files read per page to measure GitHub's cron runs against the cron they had. */
const OLDER_COMMITS = 10;

/**
 * A repo's runs created before `before` (ms), newest first. GitHub's own cron
 * runs get `late_ms`, measured against the cron in the workflow file at the
 * run's commit, since the cron may have changed or gone since.
 */
async function olderRuns(env: Env, access: Access, repoId: number, before: number): Promise<Response> {
  if (!Number.isFinite(before) || before <= 0) throw new HttpError(400, 'before must be a time in ms');
  const repo = findRepo(access, repoId);
  const token = await installationToken(env, repo.installation_id);
  const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  const created = encodeURIComponent(`<${new Date(before).toISOString()}`);
  const list = await gh<{ workflow_runs: GhRun[] }>(token, 'GET', `${base}/actions/runs?per_page=${OLDER_RUNS}&created=${created}`);

  const runs = list.workflow_runs.map(toRun);
  const fileAt = (r: GhRun) => {
    const path = (r.path || '').split('@')[0];
    return r.event === 'schedule' && r.head_sha && path.startsWith('.github/workflows/') ? { path, sha: r.head_sha } : null;
  };
  const wanted = new Map<string, { path: string; sha: string }>();
  for (const r of list.workflow_runs) {
    const f = fileAt(r);
    if (f && wanted.size < OLDER_COMMITS) wanted.set(`${f.path}@${f.sha}`, f);
  }
  const crons = new Map(
    await Promise.all([...wanted].map(async ([k, f]) => [k, await cronsAtCommit(env, token, repo, f.path, f.sha).catch(() => [])] as const)),
  );
  const out = runs.map((r, i) => {
    const f = fileAt(list.workflow_runs[i]);
    const c = f && crons.get(`${f.path}@${f.sha}`);
    return c ? withLateness([r], new Map([[r.workflow_id, c]]))[0] : r;
  });
  return json({ runs: out, more: list.workflow_runs.length === OLDER_RUNS });
}

// ---- run flow ----

/** A job of a run, with its steps, as the run flow shows it. */
interface FlowRunJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: number | null;
  completed_at: number | null;
  html_url: string;
  steps: { number: number; name: string; status: string; conclusion: string | null; started_at: number | null; completed_at: number | null }[];
}

interface GhJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  html_url: string;
  steps?: { number: number; name: string; status: string; conclusion: string | null; started_at?: string | null; completed_at?: string | null }[];
}

const time = (t: string | null | undefined) => (t ? Date.parse(t) : null);

function toJob(j: GhJob): FlowRunJob {
  return {
    id: j.id,
    name: j.name,
    status: j.status,
    conclusion: j.conclusion,
    started_at: time(j.started_at),
    completed_at: time(j.completed_at),
    html_url: j.html_url,
    steps: (j.steps ?? []).map((s) => ({
      number: s.number,
      name: s.name,
      status: s.status,
      conclusion: s.conclusion,
      started_at: time(s.started_at),
      completed_at: time(s.completed_at),
    })),
  };
}

/** Workflow files the flow reads: the repo's own, not dynamic ones (Dependabot, Pages…). */
const isWorkflowFile = (path: string) => path.startsWith('.github/workflows/') && !path.includes('..');

/**
 * The jobs of a workflow file at `ref` (a commit, or a blob sha for the default
 * branch). Kept in D1 after the first read: a file at a commit never changes.
 */
async function jobsAt(env: Env, repo: RepoAccess, path: string, ref: string, read: () => Promise<string | null>): Promise<FlowJob[]> {
  const row = await env.DB.prepare('SELECT jobs_json FROM workflow_jobs WHERE repo_id = ? AND path = ? AND ref = ?')
    .bind(repo.id, path, ref)
    .first<{ jobs_json: string }>();
  if (row) return JSON.parse(row.jobs_json);
  const text = await read();
  const jobs = text === null ? [] : flowJobs(text);
  await env.DB.prepare('INSERT OR REPLACE INTO workflow_jobs (repo_id, path, ref, jobs_json, cached_at) VALUES (?, ?, ?, ?, unixepoch() * 1000)')
    .bind(repo.id, path, ref, JSON.stringify(jobs))
    .run();
  return jobs;
}

const fileUrl = (repo: RepoAccess, path: string) =>
  `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;

/** null when the file wasn't there. */
async function readFile(token: string, url: string): Promise<string | null> {
  try {
    return decodeBase64Utf8((await gh<{ content: string }>(token, 'GET', url)).content);
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  }
}

/**
 * A run's flow: the jobs of its workflow file as it was at the run's commit,
 * and the jobs and steps GitHub ran. A finished run's flow is kept in D1, so
 * it's read from GitHub once per attempt.
 */
async function runFlow(env: Env, access: Access, repoId: number, runId: number, attempt: number | null): Promise<Response> {
  const repo = findRepo(access, repoId);
  if (attempt) {
    const kept = await env.DB.prepare('SELECT flow_json FROM run_jobs WHERE run_id = ? AND attempt = ? AND repo_id = ?')
      .bind(runId, attempt, repo.id)
      .first<{ flow_json: string }>();
    if (kept) return json(JSON.parse(kept.flow_json));
  }
  const token = await installationToken(env, repo.installation_id);
  const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  const [run, list] = await Promise.all([
    gh<GhRun>(token, 'GET', `${base}/actions/runs/${runId}`),
    gh<{ jobs: GhJob[] }>(token, 'GET', `${base}/actions/runs/${runId}/jobs?per_page=100`),
  ]);
  const path = (run.path || '').split('@')[0];
  const sha = run.head_sha;
  const jobs = isWorkflowFile(path) && sha ? await jobsAt(env, repo, path, sha, () => readFile(token, `${fileUrl(repo, path)}?ref=${sha}`)) : [];
  const flow = { run: toRun(run), path, jobs, run_jobs: list.jobs.map(toJob) };
  if (run.status === 'completed') {
    await env.DB.prepare('INSERT OR REPLACE INTO run_jobs (run_id, attempt, repo_id, flow_json, cached_at) VALUES (?, ?, ?, ?, unixepoch() * 1000)')
      .bind(run.id, run.run_attempt ?? 1, repo.id, JSON.stringify(flow))
      .run();
  }
  return json(flow);
}

/** A workflow's jobs as its file is on the default branch, before a run is picked. */
async function workflowFlow(env: Env, access: Access, repoId: number, path: string): Promise<Response> {
  if (!isWorkflowFile(path)) throw new HttpError(400, 'path must be a file in .github/workflows');
  const repo = findRepo(access, repoId);
  const token = await installationToken(env, repo.installation_id);
  // The workflows overview keeps each file's blob sha: the jobs are kept under it.
  const cached = await env.DB.prepare('SELECT sha FROM workflow_cache WHERE repo_id = ? AND path = ?').bind(repo.id, path).first<{ sha: string }>();
  const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  const jobs = cached
    ? await jobsAt(env, repo, path, cached.sha, async () =>
        decodeBase64Utf8((await gh<{ content: string }>(token, 'GET', `${base}/git/blobs/${cached.sha}`)).content),
      )
    : flowJobs((await readFile(token, fileUrl(repo, path))) ?? '');
  return json({ path, jobs });
}

async function withRepo(data: Record<string, unknown>, repo: RepoAccess): Promise<Response> {
  return json({ repo, ...data });
}

/**
 * Run a workflow once, now. It's dispatched with the person's own token, so
 * GitHub shows them as who started it; exectly-at[bot] means a schedule.
 */
async function dispatchNow(req: Request, env: Env, session: Session, access: Access, repoId: number, workflowId: number): Promise<Response> {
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

  const r = await dispatchWorkflow(session.accessToken, repo.owner, repo.name, workflow.id, ref, inputs);
  if (r.error) throw new HttpError(502, `GitHub refused the dispatch (${r.status}): ${r.error}`);
  if (typeof caches !== 'undefined') await caches.default.delete(new Request(`${env.APP_URL}/__cache/repo-actions-tz/${repo.id}`));
  return json({ ok: true, html_url: r.htmlUrl });
}

// ---- changing a workflow file: add workflow_dispatch, remove GitHub's cron, or add one back ----

const CHANGES: Record<WorkflowChange, { title: (file: string) => string; body: string; branch: string }> = {
  add_dispatch: {
    title: (file) => `Add workflow_dispatch to ${file}`,
    body: 'Lets the workflow be started from outside GitHub, so Exectly can run it on time or on demand. Its other triggers are unchanged.',
    branch: 'add-workflow-dispatch',
  },
  remove_schedule: {
    title: (file) => `Remove the GitHub cron from ${file}`,
    body: "Exectly now starts this workflow on schedule through workflow_dispatch, so GitHub's own `schedule:` trigger would only run it a second time, late.",
    branch: 'remove-github-cron',
  },
  add_schedule: {
    title: (file) => `Run ${file} on GitHub's cron again`,
    body: "Exectly no longer starts this workflow on schedule, so GitHub's own `schedule:` trigger runs it again, at the same times.",
    branch: 'add-github-cron',
  },
};

const NO_WRITE_PERMISSION =
  "Exectly isn't allowed to change workflow files here yet. The GitHub App needs Contents, Workflows and Pull requests set to Read and write, and the account that installed it has to accept the new permissions.";

/**
 * Preview (preview: true) or save one change to a workflow file. Saving uses
 * the signed-in person's own GitHub token, so the commit or pull request is
 * theirs and GitHub applies their rights and the branch's rules.
 */
async function editWorkflow(req: Request, env: Env, session: Session, access: Access, repoId: number, workflowId: number): Promise<Response> {
  const repo = findRepo(access, repoId);
  requireWrite(repo);
  const body = await readBody(req);
  const change = body.change as WorkflowChange;
  if (!(change in CHANGES)) throw new HttpError(400, 'Unknown change');
  let add: CronToAdd | undefined;
  if (change === 'add_schedule') {
    const timezone = typeof body.timezone === 'string' ? body.timezone : 'UTC';
    if (!isValidTimeZone(timezone)) throw new HttpError(400, 'Unknown time zone');
    try {
      add = { cron: toGithubCron(String(body.cron ?? '')), timezone };
    } catch (e) {
      if (e instanceof CronError) throw new HttpError(400, e.message);
      throw e;
    }
  }
  const token = session.accessToken;
  const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  const branch = repo.default_branch;

  const wf = await gh<{ name: string; path: string }>(token, 'GET', `${base}/actions/workflows/${workflowId}`);
  if (!wf.path.startsWith('.github/workflows/')) throw new HttpError(400, "GitHub manages this workflow; it has no file to change");
  const filePath = `${base}/contents/${wf.path.split('/').map(encodeURIComponent).join('/')}`;
  const [file, br] = await Promise.all([
    gh<{ sha: string; content: string }>(token, 'GET', `${filePath}?ref=${encodeURIComponent(branch)}`),
    gh<{ protected: boolean; commit: { sha: string } }>(token, 'GET', `${base}/branches/${encodeURIComponent(branch)}`),
  ]);
  const before = decodeBase64Utf8(file.content);
  let after: string;
  try {
    after = applyChange(before, change, add);
  } catch (e) {
    if (e instanceof EditError) throw new HttpError(400, e.message);
    throw e;
  }
  const fileName = wf.path.split('/').pop()!;
  const { title, body: prBody, branch: branchPrefix } = CHANGES[change];

  if (body.preview === true) {
    return json({ path: wf.path, name: wf.name, branch, protected: br.protected, sha: file.sha, before, after });
  }
  if (body.base_sha !== file.sha) throw new HttpError(409, 'The file changed on GitHub after you reviewed it. Review the change again.');

  const content = encodeBase64Utf8(after);
  const wantCommit = body.mode !== 'pr';
  let result: { mode: 'commit' | 'pr'; html_url: string; fell_back?: boolean } | null = null;
  try {
    if (wantCommit && !br.protected) {
      try {
        const r = await gh<{ commit: { html_url: string } }>(token, 'PUT', filePath, { message: title(fileName), content, sha: file.sha, branch });
        result = { mode: 'commit', html_url: r.commit.html_url };
      } catch (e) {
        // Rulesets and protection that the branch API doesn't report land here.
        if (!(e instanceof GitHubError) || ![403, 409, 422].includes(e.status) || /not accessible by integration/i.test(e.message)) throw e;
      }
    }
    if (!result) {
      const head = `exectly/${branchPrefix}-${workflowId}-${Date.now().toString(36)}`;
      await gh(token, 'POST', `${base}/git/refs`, { ref: `refs/heads/${head}`, sha: br.commit.sha });
      await gh(token, 'PUT', filePath, { message: title(fileName), content, sha: file.sha, branch: head });
      const pr = await gh<{ html_url: string }>(token, 'POST', `${base}/pulls`, {
        title: title(fileName),
        head,
        base: branch,
        body: `${prBody}\n\nOpened from Exectly by @${session.user.login}.`,
      });
      result = { mode: 'pr', html_url: pr.html_url, fell_back: wantCommit || undefined };
    }
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 403 || e.status === 404)) throw new HttpError(403, NO_WRITE_PERMISSION);
    if (e instanceof GitHubError) throw new HttpError(502, `GitHub refused the change (${e.status}): ${e.message}`);
    throw e;
  }

  if (typeof caches !== 'undefined') await caches.default.delete(new Request(`${env.APP_URL}/__cache/repo-actions-tz/${repo.id}`));
  return json({ ok: true, ...result });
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
const CRON_RUNS = 100;
/** The workflow file is read at most at this many commits; older runs go unmeasured. */
const CRON_COMMITS = 20;
const CRON_RUNS_CACHE_SECONDS = 60;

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
async function cronsAtCommit(env: Env, token: string, repo: RepoAccess, path: string, sha: string): Promise<GhCron[]> {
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

async function updateSchedule(req: Request, env: Env, access: Access, id: number): Promise<Response> {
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

async function deleteSchedule(env: Env, access: Access, id: number): Promise<Response> {
  const s = await loadSchedule(env, access, id);
  requireWrite(findRepo(access, s.repo_id));
  await env.DB.prepare(`DELETE FROM schedules WHERE id = ?`).bind(id).run();
  return json({ ok: true });
}

async function runNow(env: Env, session: Session, access: Access, id: number): Promise<Response> {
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

interface DestinationRow {
  id: number;
  account_id: number;
  kind: DestinationKind;
  name: string;
  url_hint: string;
  url_sealed: string;
  updated_at: number;
  updated_by_login: string | null;
  repo_ids: string;
}

const DESTINATION_SELECT = `
  SELECT d.*, u.login AS updated_by_login,
         (SELECT json_group_array(s.repo_id) FROM schedule_notify n JOIN schedules s ON s.id = n.schedule_id
           WHERE n.destination_id = d.id) AS repo_ids
    FROM destinations d LEFT JOIN users u ON u.id = d.updated_by`;

const writableIn = (access: Access, accountId: number) => access.repos.some((r) => r.account_id === accountId && r.can_write);

function destinationApi(d: DestinationRow, access: Access) {
  const repoIds = JSON.parse(d.repo_ids || '[]') as number[];
  // Schedules in repos this person can't push to (or can't see): counted, never named.
  const blocked = repoIds.filter((id) => !access.repos.some((r) => r.id === id && r.can_write)).length;
  const writable = writableIn(access, d.account_id);
  return {
    id: d.id,
    account_id: d.account_id,
    kind: d.kind,
    name: d.name,
    url_hint: d.url_hint,
    schedules: repoIds.length,
    blocked,
    can_use: writable,
    can_change: canChange(writable, blocked),
    updated_at: d.updated_at,
    updated_by: d.updated_by_login,
  };
}

async function listDestinations(env: Env, access: Access): Promise<Response> {
  const rows = await env.DB.prepare(`${DESTINATION_SELECT} WHERE d.account_id IN (SELECT value FROM json_each(?)) ORDER BY d.name COLLATE NOCASE, d.id`)
    .bind(JSON.stringify(access.accounts.map((a) => a.id)))
    .all<DestinationRow>();
  return json({ destinations: rows.results.map((d) => destinationApi(d, access)) });
}

async function loadDestination(env: Env, access: Access, id: number): Promise<DestinationRow> {
  const d = await env.DB.prepare(`${DESTINATION_SELECT} WHERE d.id = ?`).bind(id).first<DestinationRow>();
  if (!d || !access.accounts.some((a) => a.id === d.account_id)) throw new HttpError(404, 'Destination not found');
  return d;
}

function requireChange(d: DestinationRow, access: Access): void {
  const api = destinationApi(d, access);
  if (!api.can_use) throw new HttpError(403, 'You need push access to a repository of this account to change its notifications');
  if (!api.can_change) {
    throw new HttpError(
      403,
      `This destination posts for ${api.blocked === 1 ? 'a schedule' : `${api.blocked} schedules`} in repositories you can’t push to, so you can’t change it. You can still use it, or add another.`,
    );
  }
}

async function createDestination(req: Request, env: Env, session: Session, access: Access): Promise<Response> {
  const body = await readBody(req);
  const accountId = Number(body.account_id);
  if (!access.accounts.some((a) => a.id === accountId)) throw new HttpError(404, 'Account not found');
  if (!writableIn(access, accountId)) throw new HttpError(403, 'You need push access to a repository of this account to add notifications');
  const name = validName(body.name);
  const { kind, url } = validWebhook(body.kind, body.url);
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO destinations (account_id, kind, name, url_sealed, url_hint, created_by, created_at, updated_by, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?6, ?7) RETURNING id`,
  )
    .bind(accountId, kind, name, await seal(env.SESSION_SECRET, url), urlHint(kind, url), session.user.id, now)
    .first<{ id: number }>();
  return json({ destination: destinationApi(await loadDestination(env, access, row!.id), access) }, 201);
}

async function updateDestination(req: Request, env: Env, session: Session, access: Access, id: number): Promise<Response> {
  const d = await loadDestination(env, access, id);
  requireChange(d, access);
  const body = await readBody(req);
  const name = body.name !== undefined ? validName(body.name) : d.name;
  // The URL is never sent back, so it only changes when a new one is given (with its kind).
  const hook = body.url !== undefined && body.url !== '' ? validWebhook(body.kind ?? d.kind, body.url) : null;
  if (!hook && body.kind !== undefined && body.kind !== d.kind) throw new HttpError(400, `Paste the ${KIND_LABEL[body.kind as DestinationKind] ?? ''} webhook URL too`);
  await env.DB.prepare(`UPDATE destinations SET name = ?, kind = ?, url_sealed = ?, url_hint = ?, updated_by = ?, updated_at = ? WHERE id = ?`)
    .bind(
      name,
      hook?.kind ?? d.kind,
      hook ? await seal(env.SESSION_SECRET, hook.url) : d.url_sealed,
      hook ? urlHint(hook.kind, hook.url) : d.url_hint,
      session.user.id,
      Date.now(),
      id,
    )
    .run();
  return json({ destination: destinationApi(await loadDestination(env, access, id), access) });
}

async function deleteDestination(env: Env, access: Access, id: number): Promise<Response> {
  const d = await loadDestination(env, access, id);
  requireChange(d, access);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM schedule_notify WHERE destination_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM destinations WHERE id = ?`).bind(id),
  ]);
  return json({ ok: true });
}

/** "Send test": to a saved destination (by id), or to a URL being added. */
async function testDestination(req: Request, env: Env, access: Access): Promise<Response> {
  const body = await readBody(req);
  let kind: DestinationKind;
  let url: string;
  let name: string;
  if (body.id !== undefined) {
    const d = await loadDestination(env, access, Number(body.id));
    if (!writableIn(access, d.account_id)) throw new HttpError(403, 'You need push access to a repository of this account to use its notifications');
    kind = d.kind;
    url = await unseal(env.SESSION_SECRET, d.url_sealed);
    name = d.name;
  } else {
    ({ kind, url } = validWebhook(body.kind, body.url));
    name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'this destination';
  }
  const label = kind === 'slack' ? name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : name.replace(/</g, '‹').replace(/>/g, '›');
  try {
    await postMessage(kind, url, `👋 <${env.APP_URL}|Exectly.at> can post here. Schedules that pick *${label}* will post their runs to this channel.`);
  } catch (e) {
    throw new HttpError(502, `The test message didn’t go through. ${e instanceof Error ? e.message : String(e)}`);
  }
  return json({ ok: true });
}

// ---- runs & stats ----

async function listRuns(env: Env, access: Access, url: URL): Promise<Response> {
  const limit = Math.min(Number(url.searchParams.get('limit')) || 30, 100);
  const account = url.searchParams.get('account_id');
  const [rows, steps] = await env.DB.batch([
    env.DB.prepare(
      `SELECT r.*, s.owner, s.repo, s.workflow_name
         FROM runs r JOIN schedules s ON s.id = r.schedule_id
        WHERE s.repo_id IN (SELECT value FROM json_each(?1))
          AND (?2 IS NULL OR s.account_id = ?2)
        ORDER BY r.dispatched_at DESC LIMIT ?3`,
    ).bind(accessibleIds(access), account ? Number(account) : null, limit),
    // GitHub runs that were part of a chain: Activity says which chain started a step (triggered = 0),
    // and under Chained it lists them all, the runs that started a chain included (triggered = 1).
    env.DB.prepare(
      `SELECT st.workflow_run_id, st.step, st.triggered, json_array_length(r.steps_json) AS steps, r.chain_id, a.name AS chain_name,
              a.steps_json AS chain_steps_json
         FROM chain_steps st JOIN chain_runs r ON r.id = st.run_id JOIN chains a ON a.id = r.chain_id
        WHERE st.workflow_run_id IS NOT NULL AND a.account_id IN (SELECT value FROM json_each(?1))
          AND (?2 IS NULL OR a.account_id = ?2)
        ORDER BY st.id DESC LIMIT 300`,
    ).bind(JSON.stringify(access.accounts.map((a) => a.id)), account ? Number(account) : null),
  ]);
  // Only chains this person may see (every repo they run in): the others' runs show as plain runs.
  const seen = new Map<string, boolean>();
  const visible = (steps.results as { chain_steps_json: string }[])
    .filter((x) => {
      let ok = seen.get(x.chain_steps_json);
      if (ok === undefined) seen.set(x.chain_steps_json, (ok = seesEveryRepo(x.chain_steps_json, access)));
      return ok;
    })
    .map(({ chain_steps_json: _, ...x }) => x);
  return json({ runs: rows.results, chain_steps: visible });
}

// ---- chains ----

const MAX_NAME = 80;

/** Seen only by people who can see every repo it runs in. */
function visibleChain(a: ChainRow, access: Access): boolean {
  return access.accounts.some((x) => x.id === a.account_id) && seesEveryRepo(a.steps_json, access);
}


function canChangeChain(a: { steps_json: string }, access: Access): boolean {
  return parseSteps(a.steps_json).every((s) => access.repos.find((r) => r.id === s.repo_id)?.can_write);
}

interface ChainRunRow {
  id: number;
  chain_id: number;
  kind: string;
  started_at: number;
  started_by: string | null;
  steps_json: string;
  status: string;
  error: string | null;
  completed_at: number | null;
}

interface ChainStepRow {
  run_id: number;
  step: number;
  dispatched_at: number;
  error: string | null;
  workflow_run_id: number | null;
  html_url: string | null;
  status: string | null;
  conclusion: string | null;
  started_at: number | null;
  completed_at: number | null;
}

function runApi(r: ChainRunRow, steps: ChainStepRow[]) {
  const plan = parseSteps(r.steps_json);
  return {
    id: r.id,
    kind: r.kind,
    started_at: r.started_at,
    started_by: r.started_by,
    status: r.status,
    error: r.error,
    completed_at: r.completed_at,
    // Every planned step, with its run if it got one; the others were skipped (or are still to come).
    steps: plan.map((p, i) => {
      const st = steps.find((x) => x.run_id === r.id && x.step === i);
      return {
        repo: p.repo,
        workflow_name: p.workflow_name,
        parent: p.parent,
        when: p.when,
        run: st
          ? { error: st.error, workflow_run_id: st.workflow_run_id, html_url: st.html_url, status: st.status, conclusion: st.conclusion, dispatched_at: st.dispatched_at, started_at: st.started_at, completed_at: st.completed_at }
          : null,
      };
    }),
  };
}

function chainApi(a: ChainRow, access: Access, runs: ReturnType<typeof runApi>[]) {
  const steps = parseSteps(a.steps_json);
  return {
    id: a.id,
    account_id: a.account_id,
    account: access.accounts.find((x) => x.id === a.account_id)?.login ?? '',
    name: a.name,
    steps,
    steps_line: stepsLine(steps),
    repo_ids: [...new Set(steps.map((s) => s.repo_id))],
    trigger_branch: a.trigger_branch,
    trigger_outside: a.trigger_outside === 1,
    tags: parseJson(a.tags_json, []),
    enabled: a.enabled === 1,
    pause_kind: a.pause_kind,
    paused_reason: a.paused_reason,
    can_write: canChangeChain(a, access),
    runs,
  };
}

/** The runs of these chains, newest first, at most `per` each, with their steps. */
async function chainRuns(env: Env, ids: number[], per: number) {
  if (!ids.length) return new Map<number, ReturnType<typeof runApi>[]>();
  const runs = await env.DB.prepare(
    `SELECT * FROM chain_runs r
      WHERE r.chain_id IN (SELECT value FROM json_each(?1))
        AND r.id IN (SELECT id FROM chain_runs x WHERE x.chain_id = r.chain_id ORDER BY x.id DESC LIMIT ?2)
      ORDER BY r.id DESC`,
  )
    .bind(JSON.stringify(ids), per)
    .all<ChainRunRow>();
  const steps = runs.results.length
    ? await env.DB.prepare(`SELECT * FROM chain_steps WHERE run_id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(runs.results.map((r) => r.id))).all<ChainStepRow>()
    : { results: [] as ChainStepRow[] };
  const out = new Map<number, ReturnType<typeof runApi>[]>();
  for (const r of runs.results) out.set(r.chain_id, [...(out.get(r.chain_id) || []), runApi(r, steps.results)]);
  return out;
}

async function listChains(env: Env, access: Access, url: URL): Promise<Response> {
  const account = url.searchParams.get('account_id');
  const rows = await env.DB.prepare(
    `SELECT * FROM chains WHERE account_id IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR account_id = ?2) ORDER BY name COLLATE NOCASE, id`,
  )
    .bind(JSON.stringify(access.accounts.map((a) => a.id)), account ? Number(account) : null)
    .all<ChainRow>();
  const shown = rows.results.filter((a) => visibleChain(a, access));
  const runs = await chainRuns(env, shown.map((a) => a.id), 10);
  return json({ chains: shown.map((a) => chainApi(a, access, runs.get(a.id) || [])) });
}

async function loadChain(env: Env, access: Access, id: number): Promise<ChainRow> {
  const a = await env.DB.prepare(`SELECT * FROM chains WHERE id = ?`).bind(id).first<ChainRow>();
  if (!a || !visibleChain(a, access)) throw new HttpError(404, 'Chain not found');
  return a;
}

async function getChain(env: Env, access: Access, id: number): Promise<Response> {
  const a = await loadChain(env, access, id);
  const runs = await chainRuns(env, [a.id], 30);
  return json({ chain: chainApi(a, access, runs.get(a.id) || []) });
}

function validChainName(v: unknown): string {
  const name = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  if (!name) throw new HttpError(400, 'Give the chain a name');
  if (name.length > MAX_NAME) throw new HttpError(400, `The name can be at most ${MAX_NAME} characters`);
  return name;
}

/**
 * The steps, checked: a tree (see treeProblem), each step in a repo of the
 * chain's account that this person can push to, required inputs given.
 * Every step after the trigger needs workflow_dispatch; the trigger doesn't, as
 * it starts the chain by finishing (but then Run now can't start it).
 */
async function validSteps(env: Env, access: Access, accountId: number, v: unknown): Promise<Step[]> {
  if (!Array.isArray(v) || !v.length) throw new HttpError(400, 'Add at least one step');
  if (v.length > MAX_STEPS) throw new HttpError(400, `A chain can have at most ${MAX_STEPS} steps`);
  const workflowsOf = new Map<number, Awaited<ReturnType<typeof listWorkflows>>>();
  const steps: Step[] = [];
  for (const [i, raw] of v.entries()) {
    const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const at = i === 0 ? 'The trigger' : `Step ${i + 1}`;
    const repo = access.repos.find((r) => r.id === Number(o.repo_id));
    if (!repo) throw new HttpError(400, `${at}: repository not found, or the App is not installed on it`);
    if (repo.account_id !== accountId) throw new HttpError(400, `${at}: ${repo.full_name} is in another account; a chain stays within one`);
    if (!repo.can_write) throw new HttpError(403, `${at}: you need write access to ${repo.full_name}`);
    if (!workflowsOf.has(repo.id)) {
      const token = await installationToken(env, repo.installation_id);
      workflowsOf.set(repo.id, await listWorkflows(env, token, repo.id, repo.owner, repo.name));
    }
    const wf = workflowsOf.get(repo.id)!.find((w) => w.id === Number(o.workflow_id) && w.state === 'active');
    if (!wf) throw new HttpError(400, `${at}: that workflow isn't in ${repo.full_name}, or is disabled`);
    if (i > 0 && !wf.dispatchable) throw new HttpError(400, `${at}: ${wf.name} in ${repo.full_name} has no workflow_dispatch trigger on the default branch`);
    const inputs = wf.dispatchable ? validInputs(o.inputs) : {};
    const missing = wf.dispatchable ? Object.entries(wf.inputs).filter(([k, x]) => x.required && x.default === null && !(k in inputs)) : [];
    if (missing.length) throw new HttpError(400, `${at}: missing required input ${missing.map(([k]) => k).join(', ')}`);
    const parent = i === 0 ? null : Number.isInteger(o.parent) ? (o.parent as number) : i - 1;
    const when = (WHENS as string[]).includes(o.when as string) ? (o.when as When) : 'success';
    steps.push({
      repo_id: repo.id,
      owner: repo.owner,
      repo: repo.name,
      workflow_id: wf.id,
      workflow_path: wf.path,
      workflow_name: wf.name,
      ref: validRef(o.ref, repo.default_branch),
      inputs,
      ...(i === 0 && !wf.dispatchable ? { dispatchable: false } : {}),
      parent,
      when: i === 0 ? 'success' : when,
    });
  }
  const problem = treeProblem(steps);
  if (problem) throw new HttpError(400, problem);
  return steps;
}

/** The columns that find a chain from its trigger's finished runs. */
function triggerOf(steps: Step[]): [number, number, string] {
  return [steps[0].repo_id, steps[0].workflow_id, steps[0].ref];
}

async function createChain(req: Request, env: Env, session: Session, access: Access): Promise<Response> {
  const body = await readBody(req);
  const accountId = Number(body.account_id);
  if (!access.accounts.some((a) => a.id === accountId)) throw new HttpError(404, 'Unknown account');
  const name = validChainName(body.name);
  const tags = validTags(body.tags);
  const steps = await validSteps(env, access, accountId, body.steps);
  const enabled = body.enabled !== false;
  const outside = body.trigger_outside === true;
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO chains (account_id, name, steps_json, trigger_repo_id, trigger_workflow_id, trigger_branch, trigger_outside, tags_json, enabled, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(accountId, name, JSON.stringify(steps), ...triggerOf(steps), outside ? 1 : 0, JSON.stringify(tags), enabled ? 1 : 0, session.user.id, now, now)
    .first<{ id: number }>();
  return getChain(env, access, row!.id).then((r) => new Response(r.body, { status: 201, headers: r.headers }));
}

async function updateChain(req: Request, env: Env, access: Access, id: number): Promise<Response> {
  const a = await loadChain(env, access, id);
  if (!canChangeChain(a, access)) throw new HttpError(403, 'You need write access to every repository this chain runs in');
  const body = await readBody(req);
  const name = body.name !== undefined ? validChainName(body.name) : a.name;
  const tags = body.tags !== undefined ? JSON.stringify(validTags(body.tags)) : a.tags_json;
  const steps = body.steps !== undefined ? await validSteps(env, access, a.account_id, body.steps) : parseSteps(a.steps_json);
  const enabled = body.enabled !== undefined ? body.enabled === true : a.enabled === 1;
  const outside = body.trigger_outside !== undefined ? body.trigger_outside === true : a.trigger_outside === 1;
  await env.DB.prepare(
    `UPDATE chains SET name = ?1, steps_json = ?2, trigger_repo_id = ?3, trigger_workflow_id = ?4, trigger_branch = ?5, tags_json = ?6, enabled = ?7,
            pause_kind = CASE WHEN ?7 THEN NULL ELSE 'user' END, paused_reason = CASE WHEN ?7 THEN NULL ELSE paused_reason END, updated_at = ?8,
            trigger_outside = ?10
      WHERE id = ?9`,
  )
    .bind(name, JSON.stringify(steps), ...triggerOf(steps), tags, enabled ? 1 : 0, Date.now(), id, outside ? 1 : 0)
    .run();
  return getChain(env, access, id);
}

async function deleteChain(env: Env, access: Access, id: number): Promise<Response> {
  const a = await loadChain(env, access, id);
  if (!canChangeChain(a, access)) throw new HttpError(403, 'You need write access to every repository this chain runs in');
  await env.DB.prepare(`DELETE FROM chains WHERE id = ?`).bind(id).run();
  return json({ ok: true });
}

async function runChainNow(env: Env, session: Session, access: Access, id: number): Promise<Response> {
  const a = await loadChain(env, access, id);
  if (!canChangeChain(a, access)) throw new HttpError(403, 'You need write access to every repository this chain runs in');
  const trigger = parseSteps(a.steps_json)[0];
  if (trigger?.dispatchable === false) throw new HttpError(400, `${trigger.workflow_name} has no workflow_dispatch trigger, so Exectly can’t start it; the chain starts when it finishes`);
  const runId = await startRunNow(env, a, session.user.login);
  if (runId === null) throw new HttpError(409, 'It’s still running; start it again once this run has finished');
  const run = await env.DB.prepare(`SELECT status, error FROM chain_runs WHERE id = ?`).bind(runId).first<{ status: string; error: string | null }>();
  if (run?.status === 'failed') throw new HttpError(502, run.error || 'The trigger could not be started');
  return json({ ok: true, run_id: runId });
}

async function cancelChain(env: Env, session: Session, access: Access, id: number): Promise<Response> {
  const a = await loadChain(env, access, id);
  if (!canChangeChain(a, access)) throw new HttpError(403, 'You need write access to every repository this chain runs in');
  if (!(await cancelChainRun(env, a.id, session.user.login))) throw new HttpError(409, 'It isn’t running');
  return json({ ok: true });
}

/** The figures' scope from the query: one account, repo or workflow, or everything (null). */
function statsScope(url: URL): [number | null, number | null, number | null] {
  const n = (k: string) => (url.searchParams.get(k) ? Number(url.searchParams.get(k)) : null);
  return [n('account_id'), n('repo_id'), n('workflow_id')];
}

/** The days the cards' figures cover: Exectly's runs and GitHub's own cron runs alike. */
const STATS_DAYS = 30;
/** At most this many workflows are read from GitHub for its cron figures, one request each. */
const GITHUB_STATS_WORKFLOWS = 25;
/** Workflow files read at older commits, for workflows whose cron has since moved here. */
const GITHUB_STATS_FILES = 10;

/**
 * How GitHub's own cron ran the selection's workflows over the last STATS_DAYS:
 * every workflow whose file has a cron now, and the ones scheduled here, whose
 * GitHub cron runs from before the move still count while they're in the window.
 * `null` when GitHub ran none of them from cron in that time.
 */
async function githubStats(env: Env, access: Access, url: URL): Promise<Response> {
  const [accountId, repoId] = statsScope(url);
  const repos = access.repos.filter((r) => (accountId === null || r.account_id === accountId) && (repoId === null || r.id === repoId));
  const ids = JSON.stringify(repos.map((r) => r.id));
  const [withCron, scheduled] = await env.DB.batch([
    // The crons as last read from each file (see listWorkflows).
    env.DB.prepare(
      `SELECT repo_id, path, json_extract(triggers_json, '$.crons') AS crons FROM workflow_cache
        WHERE repo_id IN (SELECT value FROM json_each(?1)) AND json_array_length(json_extract(triggers_json, '$.crons')) > 0
        ORDER BY repo_id, path`,
    ).bind(ids),
    env.DB.prepare(`SELECT DISTINCT repo_id, workflow_path AS path FROM schedules WHERE repo_id IN (SELECT value FROM json_each(?1)) ORDER BY repo_id, path`).bind(ids),
  ]);
  const targets = new Map<string, { repo: RepoAccess; path: string; crons: GhCron[] | null }>();
  for (const w of withCron.results as { repo_id: number; path: string; crons: string }[]) {
    targets.set(`${w.repo_id}:${w.path}`, { repo: findRepo(access, w.repo_id), path: w.path, crons: ghCrons(JSON.parse(w.crons)) });
  }
  for (const w of scheduled.results as { repo_id: number; path: string }[]) {
    const key = `${w.repo_id}:${w.path}`;
    if (!targets.has(key)) targets.set(key, { repo: findRepo(access, w.repo_id), path: w.path, crons: null });
  }
  const since = Date.now() - STATS_DAYS * 86_400_000;
  const files = { left: GITHUB_STATS_FILES };
  const histories = await Promise.all(
    [...targets.values()].slice(0, GITHUB_STATS_WORKFLOWS).map((t) =>
      cronRunsSince(env, t.repo, t.path, t.crons, since, files).catch((e) => {
        console.error('GitHub cron runs', e);
        return null;
      }),
    ),
  );
  return json({ days: STATS_DAYS, github: cronSummary(histories.filter((h): h is CronHistory => h !== null)) });
}

/**
 * The runs GitHub started from a workflow's own cron since `since`. A workflow
 * that still has a cron is measured against it (one request); one whose cron
 * moved here, against the file at each run's commit, up to `files.left` reads
 * shared by the whole request. Cached a minute per workflow.
 */
async function cronRunsSince(env: Env, repo: RepoAccess, path: string, crons: GhCron[] | null, since: number, files: { left: number }): Promise<CronHistory> {
  const cache = typeof caches === 'undefined' ? null : caches.default;
  const key = new Request(`${env.APP_URL}/__cache/cron-since-tz/${repo.id}/${encodeURIComponent(path)}/${crons ? 'now' : 'at'}`);
  const hit = cache && (await cache.match(key));
  if (hit) return hit.json();

  const token = await installationToken(env, repo.installation_id);
  const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  const file = encodeURIComponent(path.split('/').pop() || path); // GitHub takes the file name in place of the id
  const created = encodeURIComponent(`>=${new Date(since).toISOString()}`);
  const list = await gh<{ workflow_runs: GhRun[] }>(token, 'GET', `${base}/actions/workflows/${file}/runs?event=schedule&per_page=${CRON_RUNS}&created=${created}`);
  const runs = list.workflow_runs.map((r) => ({ ...toRun(r), head_sha: r.head_sha }));
  const shas = [...new Set(runs.map((r) => r.head_sha).filter((s): s is string => !!s))];
  const cronsAt = crons
    ? new Map(shas.map((sha) => [sha, crons] as const))
    : new Map(await Promise.all(shas.filter(() => files.left-- > 0).map(async (sha) => [sha, await cronsAtCommit(env, token, repo, path, sha)] as const)));
  const data = cronHistory(runs, cronsAt);
  if (cache) await cache.put(key, new Response(JSON.stringify(data), { headers: { 'cache-control': `max-age=${CRON_RUNS_CACHE_SECONDS}` } }));
  return data;
}

async function stats(env: Env, access: Access, url: URL): Promise<Response> {
  const days = Math.min(Number(url.searchParams.get('days')) || STATS_DAYS, 30);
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
        AND (?3 IS NULL OR s.account_id = ?3)
        AND (?4 IS NULL OR s.repo_id = ?4)
        AND (?5 IS NULL OR s.workflow_id = ?5)`,
  )
    .bind(since, accessibleIds(access), ...statsScope(url))
    .first();
  return json({ days, ...row });
}
