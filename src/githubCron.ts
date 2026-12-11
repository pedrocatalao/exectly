import { describeCron, nextRun, parseCron, previousRun } from './cron.ts';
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

/** One of GitHub's own cron runs, with when it was due and how late it started. */
export interface CronRun {
  id: number;
  number: number;
  status: string | null;
  conclusion: string | null;
  html_url: string;
  created_at: number;
  due_at: number | null;
  late_ms: number | null;
}

export interface CronHistory {
  runs: CronRun[];
  /** Times the cron was due from the first of these runs to the last, and how many GitHub skipped. */
  due: number;
  skipped: number;
  median_late_ms: number | null;
  from: number | null;
  to: number | null;
}

const MAX_DUE_COUNT = 50_000;

/**
 * GitHub's history of running a workflow from its own cron. Each run is
 * measured against the cron in the workflow file as it was at the run's
 * commit (`cronsAt`), since the cron may have changed or gone since.
 * Runs come newest first, as GitHub lists them.
 */
export function cronHistory(runs: (Run & { head_sha?: string })[], cronsAt: Map<string, string[]>): CronHistory {
  const parsedAt = new Map<string, ReturnType<typeof parseCron>[]>();
  const parsedFor = (sha: string | undefined) => {
    if (!sha) return [];
    if (!parsedAt.has(sha)) {
      parsedAt.set(
        sha,
        (cronsAt.get(sha) || []).flatMap((expr) => {
          try {
            return [parseCron(expr)];
          } catch {
            return [];
          }
        }),
      );
    }
    return parsedAt.get(sha)!;
  };

  const out: CronRun[] = runs.map((r) => {
    const dues = parsedFor(r.head_sha).map((c) => previousRun(c, 'UTC', r.created_at)).filter((t): t is number => t !== null);
    const due = dues.length ? Math.max(...dues) : null;
    return {
      id: r.id,
      number: r.number,
      status: r.status,
      conclusion: r.conclusion,
      html_url: r.html_url,
      created_at: r.created_at,
      due_at: due,
      late_ms: due === null ? null : r.created_at - due,
    };
  });

  // How many times the cron was due: the first run's own due time, then, between
  // each run and the next, the due times of the cron the next run was started from.
  const oldestFirst = runs.map((r, i) => ({ r, c: out[i] })).filter((x) => x.c.due_at !== null).reverse();
  let due = 0;
  for (let i = 0; i < oldestFirst.length; i++) {
    if (i === 0) {
      due++;
      continue;
    }
    const from = oldestFirst[i - 1].c.due_at!;
    const to = oldestFirst[i].c.due_at!;
    const times = new Set<number>();
    for (const c of parsedFor(oldestFirst[i].r.head_sha)) {
      for (let t = nextRun(c, 'UTC', from); t !== null && t <= to && times.size < MAX_DUE_COUNT; t = nextRun(c, 'UTC', t)) times.add(t);
    }
    due += times.size;
  }

  const lates = out.flatMap((r) => (r.late_ms === null ? [] : [r.late_ms])).sort((a, b) => a - b);
  const median = lates.length ? (lates.length % 2 ? lates[(lates.length - 1) / 2] : (lates[lates.length / 2 - 1] + lates[lates.length / 2]) / 2) : null;
  return {
    runs: out,
    due,
    skipped: Math.max(0, due - oldestFirst.length),
    median_late_ms: median,
    from: oldestFirst.length ? oldestFirst[0].c.due_at : null,
    to: oldestFirst.length ? oldestFirst[oldestFirst.length - 1].r.created_at : null,
  };
}

/** GitHub's cron history across workflows, while it's still news. */
export interface CronSummary {
  /** Runs measured against their cron, and their average lateness. */
  runs: number;
  avg_late_ms: number;
  due: number;
  skipped: number;
  last_at: number;
}

/** How long after GitHub's last cron run its figures are still shown. */
export const CRON_NEWS_MS = 15 * 86_400_000;

/**
 * Adds up GitHub's cron histories of several workflows. Nothing to say if
 * none was measured, or if GitHub's last cron run is older than `CRON_NEWS_MS`.
 */
export function cronSummary(histories: CronHistory[], now: number): CronSummary | null {
  const lates = histories.flatMap((h) => h.runs.flatMap((r) => (r.late_ms === null ? [] : [r.late_ms])));
  const lastAt = Math.max(0, ...histories.flatMap((h) => h.runs.map((r) => r.created_at)));
  if (!lates.length || now - lastAt > CRON_NEWS_MS) return null;
  return {
    runs: lates.length,
    avg_late_ms: lates.reduce((a, b) => a + b, 0) / lates.length,
    due: histories.reduce((a, h) => a + h.due, 0),
    skipped: histories.reduce((a, h) => a + h.skipped, 0),
    last_at: lastAt,
  };
}
