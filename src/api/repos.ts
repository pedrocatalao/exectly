// The person, their repos, and each repo's workflows and recent runs, live from GitHub.

import { type Access, findRepo, reposKey, requireWrite } from '../access.ts';
import { type Session } from '../auth.ts';
import { githubCron, withLateness } from '../githubCron.ts';
import type { Env } from '../env.ts';
import { dispatchWorkflow, gh, installationToken } from '../github.ts';
import { rememberByHand } from '../runsByHand.ts';
import { rememberInputs } from '../startedHere.ts';
import { HttpError, json } from '../util.ts';
import { type GhRun, toRun } from '../live.ts';
import { listDispatchable, listWorkflows } from '../workflows.ts';
import { readBody, withRepo } from './http.ts';
import { cronsAtCommit, validInputs, validRef } from './schedules.ts';

export function me(env: Env, session: Session, access: Access): Response {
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
export function openLive(req: Request, env: Env, access: Access, url: URL): Response | Promise<Response> {
  if ((req.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') throw new HttpError(426, 'Expected a WebSocket');
  if (req.headers.get('origin') !== new URL(env.APP_URL).origin) throw new HttpError(403, 'Cross-origin request refused');
  const accountId = Number(url.searchParams.get('account'));
  if (!access.accounts.some((a) => a.id === accountId)) throw new HttpError(404, 'Unknown account');
  const repos = access.repos.filter((r) => r.account_id === accountId).map((r) => r.id);
  const hub = env.LIVE.get(env.LIVE.idFromName(String(accountId)));
  return hub.fetch(new Request(req.url, { headers: { upgrade: 'websocket', 'x-exectly-repos': JSON.stringify(repos) } }));
}

export async function repoWorkflows(env: Env, access: Access, repoId: number): Promise<Response> {
  const repo = findRepo(access, repoId);
  const token = await installationToken(env, repo.installation_id);
  const workflows = await listDispatchable(env, token, repo.id, repo.owner, repo.name);
  return json({ repo, workflows });
}

/** Branch names, default first, for the branch pickers. Cached a minute per repo. */
const MAX_BRANCH_PAGES = 5;

export async function repoBranches(env: Env, access: Access, repoId: number): Promise<Response> {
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

/** Shown runs per repo; the latest 100 are read to find each workflow's last run. */
const OVERVIEW_RUNS = 30;

const OVERVIEW_CACHE_SECONDS = 30;

export async function repoActions(env: Env, access: Access, repoId: number, refresh: boolean): Promise<Response> {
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
export async function olderRuns(env: Env, access: Access, repoId: number, before: number): Promise<Response> {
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

/**
 * Run a workflow once, now. It's dispatched with the person's own token, so
 * GitHub shows them as who started it; exectly-at[bot] means a schedule.
 */
export async function dispatchNow(req: Request, env: Env, session: Session, access: Access, repoId: number, workflowId: number): Promise<Response> {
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
  await rememberInputs(env, r.runId, inputs);
  await rememberByHand(env, r.runId, repo.id, workflow.id, session.user.login);
  if (typeof caches !== 'undefined') await caches.default.delete(new Request(`${env.APP_URL}/__cache/repo-actions-tz/${repo.id}`));
  return json({ ok: true, html_url: r.htmlUrl });
}
