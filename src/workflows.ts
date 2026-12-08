// Finds the workflows in a repo that can be started from outside: those whose
// `on:` includes `workflow_dispatch` (`workflow_call` is GitHub-internal only).
// Parsed results are cached by blob sha, so each file version is parsed once.

import { parse } from 'yaml';
import type { Env } from './env.ts';
import { GitHubError, gh } from './github.ts';
import { decodeBase64Utf8 } from './util.ts';

export interface WorkflowInput {
  description: string;
  required: boolean;
  default: string | null;
  type: 'string' | 'boolean' | 'choice' | 'number' | 'environment';
  options: string[];
}

export interface DispatchInfo {
  dispatchable: boolean;
  inputs: Record<string, WorkflowInput>;
}

export interface DispatchableWorkflow {
  id: number;
  name: string;
  path: string;
  inputs: Record<string, WorkflowInput>;
}

const INPUT_TYPES = ['string', 'boolean', 'choice', 'number', 'environment'];

export function dispatchInfo(yamlText: string): DispatchInfo {
  let doc: unknown;
  try {
    doc = parse(yamlText);
  } catch {
    return { dispatchable: false, inputs: {} };
  }
  if (!doc || typeof doc !== 'object') return { dispatchable: false, inputs: {} };
  const d = doc as Record<string, unknown>;
  // YAML 1.1 parsers read a bare `on` key as boolean true; accept both.
  const on = d.on ?? d['true'];

  let dispatchable = false;
  let config: unknown;
  if (typeof on === 'string') dispatchable = on === 'workflow_dispatch';
  else if (Array.isArray(on)) dispatchable = on.includes('workflow_dispatch');
  else if (on && typeof on === 'object' && 'workflow_dispatch' in on) {
    dispatchable = true;
    config = (on as Record<string, unknown>).workflow_dispatch;
  }

  const inputs: Record<string, WorkflowInput> = {};
  const rawInputs = config && typeof config === 'object' ? (config as Record<string, unknown>).inputs : undefined;
  if (dispatchable && rawInputs && typeof rawInputs === 'object') {
    for (const [name, value] of Object.entries(rawInputs as Record<string, unknown>)) {
      const o = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
      inputs[name] = {
        description: typeof o.description === 'string' ? o.description : '',
        required: o.required === true,
        default: o.default === undefined || o.default === null ? null : String(o.default),
        type: (INPUT_TYPES.includes(o.type as string) ? o.type : 'string') as WorkflowInput['type'],
        options: Array.isArray(o.options) ? o.options.map(String) : [],
      };
    }
  }
  return { dispatchable, inputs };
}

interface DirEntry {
  name: string;
  path: string;
  sha: string;
  type: string;
}

interface GhWorkflow {
  id: number;
  name: string;
  path: string;
  state: string;
}

/** Dispatchable workflows on the repo's default branch. */
export async function listDispatchable(env: Env, token: string, repoId: number, owner: string, repo: string): Promise<DispatchableWorkflow[]> {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  let files: DirEntry[];
  try {
    files = await gh<DirEntry[]>(token, 'GET', `${base}/contents/.github/workflows`);
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return [];
    throw e;
  }
  const { workflows } = await gh<{ workflows: GhWorkflow[] }>(token, 'GET', `${base}/actions/workflows?per_page=100`);
  const shaByPath = new Map(files.filter((f) => f.type === 'file').map((f) => [f.path, f.sha]));
  const active = workflows.filter((w) => w.state === 'active' && shaByPath.has(w.path));

  const cached = await env.DB.prepare(`SELECT path, sha, dispatchable, inputs_json FROM workflow_cache WHERE repo_id = ?`)
    .bind(repoId)
    .all<{ path: string; sha: string; dispatchable: number; inputs_json: string }>();
  const cache = new Map(cached.results.map((r) => [r.path, r]));

  // Parse what changed. Capped so one request stays under the subrequest limit;
  // anything left over is picked up on the next load.
  const stale = active.filter((w) => cache.get(w.path)?.sha !== shaByPath.get(w.path)).slice(0, 40);
  const parsed = await Promise.all(
    stale.map(async (w) => {
      const sha = shaByPath.get(w.path)!;
      const blob = await gh<{ content: string }>(token, 'GET', `${base}/git/blobs/${sha}`);
      return { path: w.path, sha, info: dispatchInfo(decodeBase64Utf8(blob.content)) };
    }),
  );
  if (parsed.length) {
    await env.DB.batch(
      parsed.map((p) =>
        env.DB.prepare(
          `INSERT INTO workflow_cache (repo_id, path, sha, dispatchable, inputs_json) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(repo_id, path) DO UPDATE SET sha = excluded.sha, dispatchable = excluded.dispatchable, inputs_json = excluded.inputs_json`,
        ).bind(repoId, p.path, p.sha, p.info.dispatchable ? 1 : 0, JSON.stringify(p.info.inputs)),
      ),
    );
    for (const p of parsed) {
      cache.set(p.path, { path: p.path, sha: p.sha, dispatchable: p.info.dispatchable ? 1 : 0, inputs_json: JSON.stringify(p.info.inputs) });
    }
  }

  return active
    .filter((w) => cache.get(w.path)?.dispatchable)
    .map((w) => ({ id: w.id, name: w.name, path: w.path, inputs: JSON.parse(cache.get(w.path)!.inputs_json) }));
}
