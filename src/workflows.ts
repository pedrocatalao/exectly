// Reads a repo's workflows: what triggers each one, and whether it can be
// started from outside (its `on:` includes `workflow_dispatch`; `workflow_call`
// is GitHub-internal only). Parsed results are cached by blob sha, so each file
// version is parsed once.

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

export interface Triggers {
  /** Event names under `on:`, e.g. push, schedule, workflow_dispatch. */
  events: string[];
  /** The `on: schedule` cron expressions, if any (GitHub's own, in UTC). */
  crons: string[];
}

export interface DispatchInfo extends Triggers {
  dispatchable: boolean;
  inputs: Record<string, WorkflowInput>;
}

export interface DispatchableWorkflow {
  id: number;
  name: string;
  path: string;
  inputs: Record<string, WorkflowInput>;
}

/** Every workflow GitHub knows for a repo, with what we could read from its file. */
export interface RepoWorkflow extends DispatchableWorkflow, Triggers {
  state: string;
  dispatchable: boolean;
  html_url: string;
}

const INPUT_TYPES = ['string', 'boolean', 'choice', 'number', 'environment'];
const NONE: DispatchInfo = { dispatchable: false, inputs: {}, events: [], crons: [] };

export function dispatchInfo(yamlText: string): DispatchInfo {
  let doc: unknown;
  try {
    doc = parse(yamlText);
  } catch {
    return NONE;
  }
  if (!doc || typeof doc !== 'object') return NONE;
  const d = doc as Record<string, unknown>;
  // YAML 1.1 parsers read a bare `on` key as boolean true; accept both.
  const on = d.on ?? d['true'];

  let events: string[] = [];
  if (typeof on === 'string') events = [on];
  else if (Array.isArray(on)) events = on.filter((e): e is string => typeof e === 'string');
  else if (on && typeof on === 'object') events = Object.keys(on);

  const config = on && typeof on === 'object' && !Array.isArray(on) ? (on as Record<string, unknown>) : {};
  const dispatchable = events.includes('workflow_dispatch');

  const crons: string[] = [];
  if (Array.isArray(config.schedule)) {
    for (const s of config.schedule) {
      const c = s && typeof s === 'object' ? (s as Record<string, unknown>).cron : undefined;
      if (typeof c === 'string') crons.push(c);
    }
  }

  const inputs: Record<string, WorkflowInput> = {};
  const wd = config.workflow_dispatch;
  const rawInputs = wd && typeof wd === 'object' ? (wd as Record<string, unknown>).inputs : undefined;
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
  return { dispatchable, inputs, events, crons };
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
  html_url: string;
}

interface CacheRow {
  path: string;
  sha: string;
  dispatchable: number;
  inputs_json: string;
  triggers_json: string | null;
}

/** Files parsed per request at most; the rest are picked up on the next load. */
const MAX_PARSE = 30;

/** All workflows of a repo, as on its default branch. */
export async function listWorkflows(env: Env, token: string, repoId: number, owner: string, repo: string): Promise<RepoWorkflow[]> {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const [files, list] = await Promise.all([
    gh<DirEntry[]>(token, 'GET', `${base}/contents/.github/workflows`).catch((e) => {
      if (e instanceof GitHubError && e.status === 404) return [] as DirEntry[];
      throw e;
    }),
    gh<{ workflows: GhWorkflow[] }>(token, 'GET', `${base}/actions/workflows?per_page=100`),
  ]);
  const shaByPath = new Map(files.filter((f) => f.type === 'file').map((f) => [f.path, f.sha]));

  const cached = await env.DB.prepare(`SELECT path, sha, dispatchable, inputs_json, triggers_json FROM workflow_cache WHERE repo_id = ?`)
    .bind(repoId)
    .all<CacheRow>();
  const cache = new Map(cached.results.map((r) => [r.path, r]));

  // Parse what changed (or was cached before triggers were stored).
  const stale = list.workflows
    .filter((w) => shaByPath.has(w.path))
    .filter((w) => {
      const c = cache.get(w.path);
      return !c || c.sha !== shaByPath.get(w.path) || c.triggers_json === null;
    })
    .slice(0, MAX_PARSE);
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
          `INSERT INTO workflow_cache (repo_id, path, sha, dispatchable, inputs_json, triggers_json) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(repo_id, path) DO UPDATE SET sha = excluded.sha, dispatchable = excluded.dispatchable,
             inputs_json = excluded.inputs_json, triggers_json = excluded.triggers_json`,
        ).bind(
          repoId,
          p.path,
          p.sha,
          p.info.dispatchable ? 1 : 0,
          JSON.stringify(p.info.inputs),
          JSON.stringify({ events: p.info.events, crons: p.info.crons }),
        ),
      ),
    );
    for (const p of parsed) {
      cache.set(p.path, {
        path: p.path,
        sha: p.sha,
        dispatchable: p.info.dispatchable ? 1 : 0,
        inputs_json: JSON.stringify(p.info.inputs),
        triggers_json: JSON.stringify({ events: p.info.events, crons: p.info.crons }),
      });
    }
  }

  return list.workflows.map((w) => {
    // Files outside .github/workflows (e.g. GitHub's own "dynamic" workflows) or
    // files gone from the default branch: GitHub lists them, but we can't read them.
    const c = shaByPath.has(w.path) ? cache.get(w.path) : undefined;
    const triggers: Triggers = c?.triggers_json ? JSON.parse(c.triggers_json) : { events: [], crons: [] };
    return {
      id: w.id,
      name: w.name,
      path: w.path,
      state: w.state,
      html_url: w.html_url,
      dispatchable: Boolean(c?.dispatchable),
      inputs: c ? JSON.parse(c.inputs_json) : {},
      events: triggers.events,
      crons: triggers.crons,
    };
  });
}

/** Workflows that can be started from outside, on the repo's default branch. */
export async function listDispatchable(env: Env, token: string, repoId: number, owner: string, repo: string): Promise<DispatchableWorkflow[]> {
  const all = await listWorkflows(env, token, repoId, owner, repo);
  return all
    .filter((w) => w.state === 'active' && w.dispatchable)
    .map(({ id, name, path, inputs }) => ({ id, name, path, inputs }));
}
