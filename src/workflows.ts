// Reads a repo's workflows: what triggers each one, and whether it can be
// started from outside (its `on:` includes `workflow_dispatch`; `workflow_call`
// is GitHub-internal only). Parsed results are cached by blob sha, so each file
// version is parsed once.

import { parse } from 'yaml';
import type { Env } from './env.ts';
import { GitHubError, gh } from './github.ts';
import { decodeBase64Utf8 } from './util.ts';
import { isValidTimeZone } from './cron.ts';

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
  /** The `on: schedule` crons, if any, each in the time zone GitHub runs it in. */
  crons: GhCron[];
}

/** A cron under `on: schedule`, with its `timezone:` (GitHub runs it in UTC without one). */
export interface GhCron {
  cron: string;
  timezone: string;
}

/** Crons as stored or cached: bare strings from before time zones were read are UTC. */
export function ghCrons(raw: unknown): GhCron[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((c) => (typeof c === 'string' ? [{ cron: c, timezone: 'UTC' }] : c && typeof c.cron === 'string' ? [{ cron: c.cron, timezone: typeof c.timezone === 'string' ? c.timezone : 'UTC' }] : []));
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

  const crons: GhCron[] = [];
  if (Array.isArray(config.schedule)) {
    for (const s of config.schedule) {
      const o = s && typeof s === 'object' ? (s as Record<string, unknown>) : {};
      const tz = typeof o.timezone === 'string' ? o.timezone.trim() : '';
      if (typeof o.cron === 'string') crons.push({ cron: o.cron, timezone: tz && isValidTimeZone(tz) ? tz : 'UTC' });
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
/** Stored triggers start with this; files stored before it (crons without their time zones) are read again. */
const TRIGGERS_V = '{"v":2,';
const triggersJson = (info: DispatchInfo) => JSON.stringify({ v: 2, events: info.events, crons: info.crons });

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
      return !c || c.sha !== shaByPath.get(w.path) || !c.triggers_json?.startsWith(TRIGGERS_V);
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
          `INSERT INTO workflow_cache (repo_id, path, sha, dispatchable, inputs_json, triggers_json, cached_at) VALUES (?, ?, ?, ?, ?, ?, unixepoch() * 1000)
           ON CONFLICT(repo_id, path) DO UPDATE SET sha = excluded.sha, dispatchable = excluded.dispatchable,
             inputs_json = excluded.inputs_json, triggers_json = excluded.triggers_json, cached_at = excluded.cached_at`,
        ).bind(
          repoId,
          p.path,
          p.sha,
          p.info.dispatchable ? 1 : 0,
          JSON.stringify(p.info.inputs),
          triggersJson(p.info),
        ),
      ),
    );
    for (const p of parsed) {
      cache.set(p.path, {
        path: p.path,
        sha: p.sha,
        dispatchable: p.info.dispatchable ? 1 : 0,
        inputs_json: JSON.stringify(p.info.inputs),
        triggers_json: triggersJson(p.info),
      });
    }
  }

  return list.workflows.map((w) => {
    // Files outside .github/workflows (e.g. GitHub's own "dynamic" workflows) or
    // files gone from the default branch: GitHub lists them, but we can't read them.
    const c = shaByPath.has(w.path) ? cache.get(w.path) : undefined;
    const raw = c?.triggers_json ? JSON.parse(c.triggers_json) : {};
    const triggers: Triggers = { events: Array.isArray(raw.events) ? raw.events : [], crons: ghCrons(raw.crons) };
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

/** A job of a workflow file, for the run flow: what it waits for and its steps. */
export interface FlowJob {
  /** The key under `jobs:`. */
  id: string;
  /** Its `name:` (expressions left as written), or the key. */
  name: string;
  needs: string[];
  /** A job that calls a reusable workflow (`uses:` on the job): its steps are in that workflow. */
  uses: string | null;
  /** It runs once per matrix combination. */
  matrix: boolean;
  /** Its steps' labels, the way GitHub names them. */
  steps: string[];
}

/** The jobs of a workflow file, in file order. Empty when it can't be read. */
export function flowJobs(yamlText: string): FlowJob[] {
  let doc: unknown;
  try {
    doc = parse(yamlText);
  } catch {
    return [];
  }
  const jobs = doc && typeof doc === 'object' ? (doc as Record<string, unknown>).jobs : null;
  if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) return [];
  const ids = new Set(Object.keys(jobs));
  return Object.entries(jobs as Record<string, unknown>).map(([id, raw]) => {
    const j = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const needs = (typeof j.needs === 'string' ? [j.needs] : Array.isArray(j.needs) ? j.needs : []).filter(
      (n): n is string => typeof n === 'string' && ids.has(n) && n !== id,
    );
    const strategy = j.strategy && typeof j.strategy === 'object' ? (j.strategy as Record<string, unknown>) : {};
    const steps = Array.isArray(j.steps) ? j.steps.map(stepLabel) : [];
    return {
      id,
      name: typeof j.name === 'string' && j.name.trim() ? j.name.trim() : id,
      needs,
      uses: typeof j.uses === 'string' ? j.uses : null,
      matrix: strategy.matrix != null,
      steps,
    };
  });
}

/** "Checkout", "Run actions/checkout@v4", "Run npm ci": a step's `name:`, else what it runs, as GitHub labels it. */
function stepLabel(raw: unknown): string {
  const s = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (typeof s.name === 'string' && s.name.trim()) return s.name.trim();
  if (typeof s.uses === 'string') return `Run ${s.uses}`;
  if (typeof s.run === 'string') return `Run ${s.run.trim().split('\n')[0]}`;
  return 'Step';
}
