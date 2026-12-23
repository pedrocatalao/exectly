// Which runs Exectly started, and with what inputs: for chains that start only from those. GitHub doesn't tell
// a run's inputs, so they're written down as it's started: here for a workflow's Run now, and with the run for
// a schedule (see recordRuns). A chain's own runs aren't, as they never start another chain.

import type { Env } from './env.ts';
import { installationToken } from './github.ts';
import { type WorkflowInput, listWorkflows } from './workflows.ts';

/** Never fails the start itself. */
export async function rememberInputs(env: Env, runId: number | null, inputs: Record<string, string>): Promise<void> {
  if (!runId) return;
  try {
    await env.DB.prepare(`INSERT OR IGNORE INTO started_here (workflow_run_id, inputs_json, started_at) VALUES (?, ?, ?)`).bind(runId, JSON.stringify(inputs), Date.now()).run();
  } catch (e) {
    console.error('started here', e);
  }
}

/** The inputs a run was sent with, or null if Exectly didn't start it. */
export async function sentInputs(env: Env, runId: number): Promise<Record<string, string> | null> {
  const row = await env.DB.prepare(`SELECT inputs_json FROM started_here WHERE workflow_run_id = ?`).bind(runId).first<{ inputs_json: string }>();
  return row && JSON.parse(row.inputs_json);
}

/** Whether a run sent with these inputs had the wanted ones. One it wasn't sent had the workflow's default (a boolean's is false). */
export function hadInputs(wanted: Record<string, string>, sent: Record<string, string>, specs: Record<string, WorkflowInput>): boolean {
  return Object.entries(wanted).every(([k, v]) => {
    const spec = Object.hasOwn(specs, k) ? specs[k] : undefined;
    return v === (Object.hasOwn(sent, k) ? sent[k] : (spec?.default ?? (spec?.type === 'boolean' ? 'false' : undefined)));
  });
}

/** A workflow's inputs, as last read, or from GitHub if that was too long ago. */
export async function inputSpecs(env: Env, w: { accountId: number; repo_id: number; owner: string; repo: string; workflow_path: string }): Promise<Record<string, WorkflowInput>> {
  const cached = await env.DB.prepare(`SELECT inputs_json FROM workflow_cache WHERE repo_id = ? AND path = ?`).bind(w.repo_id, w.workflow_path).first<{ inputs_json: string }>();
  if (cached) return JSON.parse(cached.inputs_json);
  const account = await env.DB.prepare(`SELECT installation_id FROM accounts WHERE id = ?`).bind(w.accountId).first<{ installation_id: number | null }>();
  if (!account?.installation_id) return {};
  const all = await listWorkflows(env, await installationToken(env, account.installation_id), w.repo_id, w.owner, w.repo);
  return all.find((x) => x.path === w.workflow_path)?.inputs ?? {};
}
