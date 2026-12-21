// Activity (recent runs) and the dashboard's stats.

import { type Access, type RepoAccess, findRepo } from '../access.ts';
import { type CronHistory, cronHistory, cronSummary } from '../githubCron.ts';
import type { Env } from '../env.ts';
import { gh, installationToken } from '../github.ts';
import { json } from '../util.ts';
import { type GhRun, toRun } from '../live.ts';
import { type GhCron, ghCrons } from '../workflows.ts';
import { seesEveryRepo } from '../chains.ts';
import { accessibleIds, accountIds } from './http.ts';
import { CRON_RUNS, CRON_RUNS_CACHE_SECONDS, cronsAtCommit } from './schedules.ts';

export async function listRuns(env: Env, access: Access, url: URL): Promise<Response> {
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
              a.steps_json AS chain_steps_json, r.steps_json AS run_steps_json
         FROM chain_steps st JOIN chain_runs r ON r.id = st.run_id JOIN chains a ON a.id = r.chain_id
        WHERE st.workflow_run_id IS NOT NULL AND a.account_id IN (SELECT value FROM json_each(?1))
          AND (?2 IS NULL OR a.account_id = ?2)
        ORDER BY st.id DESC LIMIT 300`,
    ).bind(accountIds(access), account ? Number(account) : null),
  ]);
  // Only chains this person may see (every repo they run in, now and in that run): the others' runs show as plain runs.
  const seen = new Map<string, boolean>();
  const sees = (stepsJson: string) => {
    let ok = seen.get(stepsJson);
    if (ok === undefined) seen.set(stepsJson, (ok = seesEveryRepo(stepsJson, access)));
    return ok;
  };
  const visible = (steps.results as { chain_steps_json: string; run_steps_json: string }[])
    .filter((x) => sees(x.chain_steps_json) && sees(x.run_steps_json))
    .map(({ chain_steps_json: _, run_steps_json: __, ...x }) => x);
  return json({ runs: rows.results, chain_steps: visible });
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
export async function githubStats(env: Env, access: Access, url: URL): Promise<Response> {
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

export async function stats(env: Env, access: Access, url: URL): Promise<Response> {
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
