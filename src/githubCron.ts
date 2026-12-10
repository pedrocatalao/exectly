import { describeCron, parseCron, previousRun } from './cron.ts';
import type { Run } from './live.ts';

/**
 * A workflow's own GitHub cron, in words (it's in UTC), and how late GitHub
 * started its last scheduled run: the run's creation time against the latest
 * time the cron was due before it.
 */
export function githubCron(workflowId: number, crons: string[], runs: Run[]) {
  if (!crons.length) return {};
  const parsed = crons.map((expr) => {
    try {
      return { cron: parseCron(expr), description: describeCron(expr) };
    } catch {
      return null; // GitHub accepts a few forms we don't; show those as written
    }
  });
  const last = runs.find((r) => r.workflow_id === workflowId && r.event === 'schedule');
  let lastScheduled = null;
  if (last) {
    const dues = parsed.flatMap((p) => (p ? [previousRun(p.cron, 'UTC', last.created_at)] : [])).filter((t): t is number => t !== null);
    if (dues.length) {
      const due = Math.max(...dues);
      lastScheduled = { due_at: due, created_at: last.created_at, late_ms: last.created_at - due, html_url: last.html_url };
    }
  }
  return { cron_descriptions: parsed.map((p) => p?.description ?? null), github_last_scheduled: lastScheduled };
}

/**
 * Runs GitHub started from a workflow's own cron get `late_ms`: how long after
 * the cron was due GitHub created them. Other runs come back as they are.
 */
export function withLateness<R extends Run>(runs: R[], cronsByWorkflow: Map<number, string[]>): (R & { late_ms?: number })[] {
  const parsedFor = new Map<number, ReturnType<typeof parseCron>[]>();
  return runs.map((r) => {
    if (r.event !== 'schedule') return r;
    if (!parsedFor.has(r.workflow_id)) {
      parsedFor.set(
        r.workflow_id,
        (cronsByWorkflow.get(r.workflow_id) || []).flatMap((expr) => {
          try {
            return [parseCron(expr)];
          } catch {
            return [];
          }
        }),
      );
    }
    const dues = parsedFor.get(r.workflow_id)!.map((c) => previousRun(c, 'UTC', r.created_at)).filter((t): t is number => t !== null);
    return dues.length ? { ...r, late_ms: r.created_at - Math.max(...dues) } : r;
  });
}
