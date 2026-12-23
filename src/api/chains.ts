// Chains: list, create, change, delete, start, cancel.

import { type Access } from '../access.ts';
import { type Session } from '../auth.ts';
import type { Env } from '../env.ts';
import { installationToken } from '../github.ts';
import { HttpError, json } from '../util.ts';
import { listWorkflows } from '../workflows.ts';
import { parseJson, validTags } from '../scheduleLabels.ts';
import { MAX_CHAIN_STEPS, MAX_NAME } from '../../public/shared/rules.js';
import { type Step, WHENS, type When, sameSteps, seesEveryRepo, stepsLine, treeProblem } from '../chains.ts';
import { type ChainRow, cancelChainRun, parseSteps, startChain as startRun } from '../chainRunner.ts';
import { validNotify } from '../notify.ts';
import { accountIds, readBody } from './http.ts';
import { checkNotify, saveNotify, savedNotify } from './notifyChoices.ts';
import { validInputs, validRef } from './schedules.ts';


type Workflow = Awaited<ReturnType<typeof listWorkflows>>[number];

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
  /** The chain's steps now; the run's own are the ones it started with. */
  chain_steps_json: string;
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
    // Whether the chain still has the steps this run started with.
    latest: sameSteps(plan, parseSteps(r.chain_steps_json)),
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
    trigger_inputs: a.trigger_inputs === null ? null : (JSON.parse(a.trigger_inputs) as Record<string, string>),
    tags: parseJson(a.tags_json, []),
    enabled: a.enabled === 1,
    pause_kind: a.pause_kind,
    paused_reason: a.paused_reason,
    can_write: canChangeChain(a, access),
    runs,
  };
}

/**
 * The runs of these chains, newest first, at most `per` each, with their steps. A run from before an edit
 * can have steps in a repo the chain has since left: only people who can see that repo too get the run.
 */
async function chainRuns(env: Env, access: Access, ids: number[], per: number) {
  if (!ids.length) return new Map<number, ReturnType<typeof runApi>[]>();
  const runs = await env.DB.prepare(
    `SELECT r.*, a.steps_json AS chain_steps_json FROM chain_runs r JOIN chains a ON a.id = r.chain_id
      WHERE r.chain_id IN (SELECT value FROM json_each(?1))
        AND r.id IN (SELECT id FROM chain_runs x WHERE x.chain_id = r.chain_id ORDER BY x.id DESC LIMIT ?2)
      ORDER BY r.id DESC`,
  )
    .bind(JSON.stringify(ids), per)
    .all<ChainRunRow>();
  const visible = runs.results.filter((r) => seesEveryRepo(r.steps_json, access));
  const steps = visible.length
    ? await env.DB.prepare(`SELECT * FROM chain_steps WHERE run_id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(visible.map((r) => r.id))).all<ChainStepRow>()
    : { results: [] as ChainStepRow[] };
  const out = new Map<number, ReturnType<typeof runApi>[]>();
  for (const r of visible) out.set(r.chain_id, [...(out.get(r.chain_id) || []), runApi(r, steps.results)]);
  return out;
}

export async function listChains(env: Env, access: Access, url: URL): Promise<Response> {
  const account = url.searchParams.get('account_id');
  const rows = await env.DB.prepare(
    `SELECT * FROM chains WHERE account_id IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR account_id = ?2) ORDER BY name COLLATE NOCASE, id`,
  )
    .bind(accountIds(access), account ? Number(account) : null)
    .all<ChainRow>();
  const shown = rows.results.filter((a) => visibleChain(a, access));
  const runs = await chainRuns(env, access, shown.map((a) => a.id), 10);
  return json({ chains: shown.map((a) => chainApi(a, access, runs.get(a.id) || [])) });
}

async function loadChain(env: Env, access: Access, id: number): Promise<ChainRow> {
  const a = await env.DB.prepare(`SELECT * FROM chains WHERE id = ?`).bind(id).first<ChainRow>();
  if (!a || !visibleChain(a, access)) throw new HttpError(404, 'Chain not found');
  return a;
}

export async function getChain(env: Env, access: Access, id: number): Promise<Response> {
  const a = await loadChain(env, access, id);
  const runs = await chainRuns(env, access, [a.id], 30);
  return json({ chain: { ...chainApi(a, access, runs.get(a.id) || []), notify: await savedNotify(env, 'chain', id) } });
}

function validChainName(v: unknown): string {
  const name = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  if (!name) throw new HttpError(400, 'Give the chain a name');
  if (name.length > MAX_NAME) throw new HttpError(400, `The name can be at most ${MAX_NAME} characters`);
  return name;
}

/**
 * The steps, checked: a tree (see treeProblem), each step in a repo of the
 * chain's account that this person can push to, required inputs given (the
 * trigger keeps none: Run now asks for them, and its own runs bring theirs).
 * Every step after the trigger needs workflow_dispatch; the trigger doesn't, as
 * it starts the chain by finishing (but then Run now can't start it).
 */
async function validSteps(env: Env, access: Access, accountId: number, v: unknown): Promise<{ steps: Step[]; trigger: Workflow }> {
  if (!Array.isArray(v) || !v.length) throw new HttpError(400, 'Add at least one step');
  if (v.length > MAX_CHAIN_STEPS) throw new HttpError(400, `A chain can have at most ${MAX_CHAIN_STEPS} steps`);
  const workflowsOf = new Map<number, Workflow[]>();
  let trigger: Workflow | null = null;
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
    trigger ??= wf;
    const inputs = i > 0 ? validInputs(o.inputs) : {};
    const missing = i > 0 ? Object.entries(wf.inputs).filter(([k, x]) => x.required && x.default === null && !(k in inputs)) : [];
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
  return { steps, trigger: trigger! };
}

/**
 * Which runs of the trigger start the chain: null for any, or the inputs a run Exectly started must have had
 * ({} for any inputs). Refused if no run could ever fit: the chain would silently never start.
 */
function validTriggerInputs(v: unknown, trigger: Workflow): string | null {
  if (v === undefined || v === null) return null;
  const wanted = validInputs(v);
  if (!trigger.dispatchable) throw new HttpError(400, `${trigger.name} has no workflow_dispatch trigger, so Exectly can’t start it: let any of its runs start the chain`);
  for (const [k, value] of Object.entries(wanted)) {
    const spec = Object.hasOwn(trigger.inputs, k) ? trigger.inputs[k] : null;
    if (!spec) throw new HttpError(400, `${trigger.name} has no input “${k}”`);
    if (spec.type === 'choice' && spec.options?.length && !spec.options.includes(value)) throw new HttpError(400, `“${value}” isn’t one of ${k}’s options`);
  }
  return JSON.stringify(wanted);
}

/** The columns that find a chain from its trigger's finished runs. */
function triggerOf(steps: Step[]): [number, number, string] {
  return [steps[0].repo_id, steps[0].workflow_id, steps[0].ref];
}

export async function createChain(req: Request, env: Env, session: Session, access: Access): Promise<Response> {
  const body = await readBody(req);
  const accountId = Number(body.account_id);
  if (!access.accounts.some((a) => a.id === accountId)) throw new HttpError(404, 'Unknown account');
  const name = validChainName(body.name);
  const tags = validTags(body.tags);
  const { steps, trigger } = await validSteps(env, access, accountId, body.steps);
  const triggerInputs = validTriggerInputs(body.trigger_inputs, trigger);
  const enabled = body.enabled !== false;
  const notify = body.notify !== undefined ? validNotify(body.notify) : [];
  await checkNotify(env, accountId, notify);
  const outside = body.trigger_outside === true;
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO chains (account_id, name, steps_json, trigger_repo_id, trigger_workflow_id, trigger_branch, trigger_outside, trigger_inputs, tags_json, enabled, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(accountId, name, JSON.stringify(steps), ...triggerOf(steps), outside ? 1 : 0, triggerInputs, JSON.stringify(tags), enabled ? 1 : 0, session.user.id, now, now)
    .first<{ id: number }>();
  if (notify.length) await saveNotify(env, 'chain', row!.id, notify);
  return getChain(env, access, row!.id).then((r) => new Response(r.body, { status: 201, headers: r.headers }));
}

export async function updateChain(req: Request, env: Env, access: Access, id: number): Promise<Response> {
  const a = await loadChain(env, access, id);
  if (!canChangeChain(a, access)) throw new HttpError(403, 'You need write access to every repository this chain runs in');
  const body = await readBody(req);
  const name = body.name !== undefined ? validChainName(body.name) : a.name;
  const tags = body.tags !== undefined ? JSON.stringify(validTags(body.tags)) : a.tags_json;
  if (body.trigger_inputs !== undefined && body.steps === undefined) throw new HttpError(400, 'Send the steps along with trigger_inputs');
  const checked = body.steps !== undefined ? await validSteps(env, access, a.account_id, body.steps) : null;
  const steps = checked?.steps ?? parseSteps(a.steps_json);
  // A page from before this choice sends none: it stays as it is, if it still fits the trigger.
  const kept = a.trigger_inputs === null ? null : JSON.parse(a.trigger_inputs);
  const triggerInputs = checked ? validTriggerInputs(body.trigger_inputs !== undefined ? body.trigger_inputs : kept, checked.trigger) : a.trigger_inputs;
  const enabled = body.enabled !== undefined ? body.enabled === true : a.enabled === 1;
  const outside = body.trigger_outside !== undefined ? body.trigger_outside === true : a.trigger_outside === 1;
  const notify = body.notify !== undefined ? validNotify(body.notify) : null;
  if (notify) await checkNotify(env, a.account_id, notify);
  await env.DB.prepare(
    `UPDATE chains SET name = ?1, steps_json = ?2, trigger_repo_id = ?3, trigger_workflow_id = ?4, trigger_branch = ?5, tags_json = ?6, enabled = ?7,
            pause_kind = CASE WHEN ?7 THEN NULL ELSE 'user' END, paused_reason = CASE WHEN ?7 THEN NULL ELSE paused_reason END, updated_at = ?8,
            trigger_outside = ?10, trigger_inputs = ?11
      WHERE id = ?9`,
  )
    .bind(name, JSON.stringify(steps), ...triggerOf(steps), tags, enabled ? 1 : 0, Date.now(), id, outside ? 1 : 0, triggerInputs)
    .run();
  if (notify) await saveNotify(env, 'chain', id, notify);
  return getChain(env, access, id);
}

export async function deleteChain(env: Env, access: Access, id: number): Promise<Response> {
  const a = await loadChain(env, access, id);
  if (!canChangeChain(a, access)) throw new HttpError(403, 'You need write access to every repository this chain runs in');
  await env.DB.prepare(`DELETE FROM chains WHERE id = ?`).bind(id).run();
  return json({ ok: true });
}

export async function startChain(req: Request, env: Env, session: Session, access: Access, id: number): Promise<Response> {
  const a = await loadChain(env, access, id);
  if (!canChangeChain(a, access)) throw new HttpError(403, 'You need write access to every repository this chain runs in');
  const trigger = parseSteps(a.steps_json)[0];
  if (trigger?.dispatchable === false) throw new HttpError(400, `${trigger.workflow_name} has no workflow_dispatch trigger, so Exectly can’t start it; the chain starts when it finishes`);
  // A page from before the inputs were asked for sends no body: the ones saved then still count.
  const body = req.headers.get('content-type') ? await readBody(req) : {};
  const given = body.inputs !== undefined ? validInputs(body.inputs) : (trigger?.inputs ?? {});
  // The inputs it starts only with are part of the chain.
  const inputs = { ...given, ...(a.trigger_inputs === null ? {} : (JSON.parse(a.trigger_inputs) as Record<string, string>)) };
  const runId = await startRun(env, a, session.user.login, inputs);
  if (runId === null) throw new HttpError(409, 'It’s still running; start it again once this run has finished');
  const run = await env.DB.prepare(`SELECT status, error FROM chain_runs WHERE id = ?`).bind(runId).first<{ status: string; error: string | null }>();
  if (run?.status === 'failed') throw new HttpError(502, run.error || 'The trigger could not be started');
  return json({ ok: true, run_id: runId });
}

export async function cancelChain(env: Env, session: Session, access: Access, id: number): Promise<Response> {
  const a = await loadChain(env, access, id);
  if (!canChangeChain(a, access)) throw new HttpError(403, 'You need write access to every repository this chain runs in');
  if (!(await cancelChainRun(env, a.id, session.user.login))) throw new HttpError(409, 'It isn’t running');
  return json({ ok: true });
}
