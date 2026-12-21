// A run's flow: its jobs and steps, and a workflow file's jobs.

import { type Access, type RepoAccess, findRepo } from '../access.ts';
import type { Env } from '../env.ts';
import { GitHubError, gh, installationToken } from '../github.ts';
import { HttpError, decodeBase64Utf8, json } from '../util.ts';
import { type GhRun, toRun } from '../live.ts';
import { type FlowJob, flowJobs } from '../workflows.ts';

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
export async function runFlow(env: Env, access: Access, repoId: number, runId: number, attempt: number | null): Promise<Response> {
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
export async function workflowFlow(env: Env, access: Access, repoId: number, path: string): Promise<Response> {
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
