// Notifications for a chain's steps: each is about the step's own workflow, and says what it ran after or
// what runs next. The trigger is never announced here: its schedule does that.

import { type Step, nextStep } from './chains.ts';
import type { Env } from './env.ts';
import type { GhRun } from './live.ts';
import { EVENT_BIT, type NotifyEvent, type RunNotice, conclusionEvent, notifyChain } from './notify.ts';

/** A step whose run never came to be, or that Exectly lost sight of: which one, and why. */
export interface StepProblem {
  runId: number;
  step: number;
  problem: 'start' | 'follow';
  why: string;
}

/** A step about to be announced, as things stood when it was read. */
export interface StepContext {
  id: number;
  chainId: number;
  step: number;
  steps: Step[];
  after: RunNotice['after'];
  /** Whether its chain run is still going, so a next step can follow. */
  running: boolean;
}

/** What's needed to announce a step, or null when there's nothing to: it's the trigger, or its chain has no channels. */
export async function stepContext(env: Env, runId: number, step: number): Promise<StepContext | null> {
  if (step === 0) return null;
  const row = await env.DB.prepare(
    `SELECT st.id, r.chain_id, r.status, r.steps_json,
            (SELECT p.conclusion FROM chain_steps p WHERE p.run_id = r.id AND p.step = json_extract(r.steps_json, '$[' || st.step || '].parent')) AS after
       FROM chain_steps st JOIN chain_runs r ON r.id = st.run_id
      WHERE st.run_id = ? AND st.step = ? AND EXISTS (SELECT 1 FROM chain_notify n WHERE n.chain_id = r.chain_id)`,
  )
    .bind(runId, step)
    .first<{ id: number; chain_id: number; status: string; steps_json: string; after: string | null }>();
  if (!row) return null;
  const steps = JSON.parse(row.steps_json) as Step[];
  const parent = steps[steps[step]?.parent ?? -1];
  if (!parent) return null;
  const result = conclusionEvent(row.after);
  return {
    id: row.id,
    chainId: row.chain_id,
    step,
    steps,
    after: { workflow: parent.workflow_name, result: result === 'succeeded' || result === 'failed' ? result : 'ended' },
    running: row.status === 'running',
  };
}

/** Of these events, the ones this step hasn't been announced as yet, now marked as announced. */
async function claim(env: Env, stepId: number, events: NotifyEvent[]): Promise<NotifyEvent[]> {
  const res = await env.DB.batch(events.map((ev) => env.DB.prepare(`UPDATE chain_steps SET notified = notified | ?1 WHERE id = ?2 AND notified & ?1 = 0`).bind(EVENT_BIT[ev], stepId)));
  return events.filter((_, i) => res[i].meta.changes > 0);
}

/** Post how a step's run is going: "started" once it is, then how it ended (a cancelled one posts nothing). */
export async function announceStep(env: Env, c: StepContext, r: GhRun, seconds: number | null): Promise<void> {
  const result = r.status === 'completed' ? conclusionEvent(r.conclusion) : null;
  // If GitHub's in_progress event never came, "started" goes out just before the result.
  const events: NotifyEvent[] = r.status === 'in_progress' ? ['started'] : result ? ['started', result] : [];
  if (!events.length) return;
  try {
    const due = await claim(env, c.id, events);
    const plan = c.steps[c.step];
    const next = c.running ? c.steps[nextStep(c.steps, c.step, r.conclusion)] : undefined;
    const notice = {
      workflow: r.name || plan.workflow_name,
      repo: `${plan.owner}/${plan.repo}`,
      ref: r.head_branch,
      number: r.run_number,
      seconds,
      url: r.html_url,
      after: c.after,
      next: next?.workflow_name ?? null,
    };
    await notifyChain(env, c.chainId, due.map((event) => ({ ...notice, event })));
  } catch (err) {
    console.error('notify failed', err);
  }
}

/** Post a step that couldn't start, or be followed, as failed: no webhook will say so. */
export async function announceProblem(env: Env, p: StepProblem): Promise<void> {
  try {
    const c = await stepContext(env, p.runId, p.step);
    if (!c || !(await claim(env, c.id, ['failed'])).length) return;
    const plan = c.steps[c.step];
    await notifyChain(env, c.chainId, [
      { event: 'failed', workflow: plan.workflow_name, repo: `${plan.owner}/${plan.repo}`, ref: plan.ref, url: `${env.APP_URL}/chain/${c.chainId}`, after: c.after, problem: p.problem, error: p.why },
    ]);
  } catch (err) {
    console.error('notify failed', err);
  }
}
