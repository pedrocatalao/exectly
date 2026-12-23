// Chains: what a run does next, as plain functions (the runner in
// chainRunner.ts reads and writes the rows and talks to GitHub).
//
// The steps are a tree kept as a list. Step 0 is the trigger: the chain
// starts when that workflow finishes (or from Start chain, which starts it). Every
// other step hangs off an earlier one (`parent`) and runs when that one
// succeeds, fails, or either way (`when`). A step has at most one next step for
// success and one for failure, or a single one for either way, so a run always
// follows one path.

import { MAX_CHAIN_STEPS, nextStep, runsAfter } from '../public/shared/rules.js';

export { nextStep, runsAfter };

export type When = 'success' | 'failure' | 'always';
export const WHENS: When[] = ['success', 'failure', 'always'];

export interface Step {
  repo_id: number;
  owner: string;
  repo: string;
  workflow_id: number;
  workflow_path: string;
  workflow_name: string;
  ref: string;
  /** What it's started with. The trigger has them only in a run someone started (and in chains saved before that). */
  inputs: Record<string, string>;
  /** False on a trigger without workflow_dispatch: it starts the chain when it finishes, but Start chain can't start it. */
  dispatchable?: boolean;
  /** The step this one follows; null for step 0, the trigger. */
  parent: number | null;
  /** Whether it runs when its parent succeeded, failed, or either way. Ignored on step 0. */
  when: When;
}

/**
 * Whether two versions of a chain run the same things in the same order. A renamed repo or workflow is still
 * the same, and so are other inputs on the trigger: those are given each time it's started, not part of the chain.
 */
export function sameSteps(a: Step[], b: Step[]): boolean {
  const key = (steps: Step[]) =>
    JSON.stringify(steps.map((s, i) => [s.repo_id, s.workflow_id, s.ref, Object.entries((i > 0 && s.inputs) || {}).sort(([x], [y]) => (x < y ? -1 : 1)), s.parent, s.when]));
  return key(a) === key(b);
}

/** A step's run so far: whether GitHub took the dispatch, and how the run is doing. */
export interface StepResult {
  error: string | null;
  status: string | null;
  conclusion: string | null;
}

export type RunStatus = 'succeeded' | 'failed' | 'cancelled';

export type NextAction = { kind: 'wait' } | { kind: 'dispatch'; step: number } | { kind: 'finish'; status: RunStatus };

/**
 * Given the steps and the results of the ones started so far (by step), what
 * happens now: wait for the step that's going, start the next on the path, or
 * finish. A refused dispatch or a cancelled run stops the run; so does a
 * result that has no next step. A run succeeded if every step it ran succeeded.
 */
export function nextAction(steps: Step[], results: (StepResult | undefined)[]): NextAction {
  if (!steps.length) return { kind: 'finish', status: 'succeeded' };
  let cur = 0;
  for (let guard = 0; guard <= steps.length; guard++) {
    const r = results[cur];
    if (!r) return { kind: 'dispatch', step: cur };
    if (r.error) return { kind: 'finish', status: 'failed' };
    if (r.status !== 'completed') return { kind: 'wait' };
    if (r.conclusion === 'cancelled') return { kind: 'finish', status: 'cancelled' };
    const next = nextStep(steps, cur, r.conclusion);
    if (next < 0) {
      const ran = results.filter((x): x is StepResult => !!x);
      return { kind: 'finish', status: ran.every((x) => !x.error && x.conclusion === 'success') ? 'succeeded' : 'failed' };
    }
    cur = next;
  }
  return { kind: 'finish', status: 'failed' };
}

/**
 * What's wrong with the shape of these steps, or null: each step after the
 * first follows an earlier one, and no step has two next steps for the same result.
 */
export function treeProblem(steps: Pick<Step, 'parent' | 'when'>[]): string | null {
  if (!steps.length) return 'Add at least one step';
  if (steps.length > MAX_CHAIN_STEPS) return `A chain can have at most ${MAX_CHAIN_STEPS} steps`;
  if (steps[0].parent !== null) return 'The first step is the trigger and follows nothing';
  for (let i = 1; i < steps.length; i++) {
    const p = steps[i].parent;
    if (p === null || !Number.isInteger(p) || p < 0 || p >= i) return `Step ${i + 1} must follow an earlier step`;
    const siblings = steps.filter((s, k) => k > 0 && k !== i && s.parent === p);
    const w = steps[i].when;
    if (siblings.some((s) => s.when === w || s.when === 'always' || w === 'always')) {
      return `Step ${p + 1} has two next steps for the same result; it can have one if it succeeds and one if it fails, or one either way`;
    }
  }
  return null;
}

/** The steps on the path taken when every step succeeds, in order. */
export function happyPath(steps: Pick<Step, 'parent' | 'when'>[]): number[] {
  const out: number[] = [];
  for (let cur = steps.length ? 0 : -1; cur >= 0; cur = nextStep(steps, cur, 'success')) out.push(cur);
  return out;
}

/**
 * "base → runtime → custom-components": the repos (or workflows, within one
 * repo) on the success path, and how many steps only run after a failure.
 */
export function stepsLine(steps: Pick<Step, 'repo' | 'workflow_name' | 'parent' | 'when'>[]): string {
  const path = happyPath(steps);
  const oneRepo = new Set(steps.map((s) => s.repo)).size === 1 && steps.length > 1;
  const line = path.map((i) => (oneRepo ? steps[i].workflow_name : steps[i].repo)).join(' → ');
  const rest = steps.length - path.length;
  return rest ? `${line} · +${rest} if something fails` : line;
}

/**
 * Whether someone who can see these repos may see a chain with these steps (its
 * steps_json): only if they can see every repo it runs in. Unreadable steps: no.
 */
export function seesEveryRepo(stepsJson: string, access: { repos: { id: number }[] }): boolean {
  let steps: unknown;
  try {
    steps = JSON.parse(stepsJson);
  } catch {
    return false;
  }
  if (!Array.isArray(steps) || !steps.length) return false;
  return steps.every((s: { repo_id?: number }) => access.repos.some((r) => r.id === s.repo_id));
}
