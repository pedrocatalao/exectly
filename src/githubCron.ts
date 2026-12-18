import { describeCron, nextRun, parseCron, previousRun } from './cron.ts';
import type { Run } from './live.ts';
import type { GhCron } from './workflows.ts';

/** Crons parsed for measuring, each with its zone; GitHub accepts a few forms we don't, which go unmeasured. */
function parsedCrons(crons: GhCron[]) {
  return crons.flatMap((c) => {
    try {
      return [{ cron: parseCron(c.cron), timezone: c.timezone }];
    } catch {
      return [];
    }
  });
}

/** The latest time any of the crons was due at or before `t`, and the zone of the cron it was. */
function lastDue(parsed: ReturnType<typeof parsedCrons>, t: number): { at: number; timezone: string } | null {
  let best: { at: number; timezone: string } | null = null;
  for (const p of parsed) {
    const at = previousRun(p.cron, p.timezone, t);
    if (at !== null && (!best || at > best.at)) best = { at, timezone: p.timezone };
  }
  return best;
}

/**
 * A workflow's own GitHub cron, in words (in its own time zone), and how late
 * GitHub started its last scheduled run: the run's creation time against the
 * latest time the cron was due before it.
 */
export function githubCron(workflowId: number, crons: GhCron[], runs: Run[]) {
  if (!crons.length) return {};
  const descriptions = crons.map((c) => {
    try {
      return describeCron(c.cron);
    } catch {
      return null; // shown as written
    }
  });
  const last = runs.find((r) => r.workflow_id === workflowId && r.event === 'schedule');
  const due = last ? lastDue(parsedCrons(crons), last.created_at) : null;
  const lastScheduled = last && due ? { due_at: due.at, timezone: due.timezone, created_at: last.created_at, late_ms: last.created_at - due.at, html_url: last.html_url } : null;
  return { cron_descriptions: descriptions, github_last_scheduled: lastScheduled };
}

/**
 * Runs GitHub started from a workflow's own cron get `late_ms`: how long after
 * the cron was due GitHub created them. Other runs come back as they are.
 */
export function withLateness<R extends Run>(runs: R[], cronsByWorkflow: Map<number, GhCron[]>): (R & { late_ms?: number })[] {
  const parsedFor = new Map<number, ReturnType<typeof parsedCrons>>();
  return runs.map((r) => {
    if (r.event !== 'schedule') return r;
    if (!parsedFor.has(r.workflow_id)) parsedFor.set(r.workflow_id, parsedCrons(cronsByWorkflow.get(r.workflow_id) || []));
    const due = lastDue(parsedFor.get(r.workflow_id)!, r.created_at);
    return due ? { ...r, late_ms: r.created_at - due.at } : r;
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
export function cronHistory(runs: (Run & { head_sha?: string })[], cronsAt: Map<string, GhCron[]>): CronHistory {
  const parsedAt = new Map<string, ReturnType<typeof parsedCrons>>();
  const parsedFor = (sha: string | undefined) => {
    if (!sha) return [];
    if (!parsedAt.has(sha)) parsedAt.set(sha, parsedCrons(cronsAt.get(sha) || []));
    return parsedAt.get(sha)!;
  };

  const out: CronRun[] = runs.map((r) => {
    const due = lastDue(parsedFor(r.head_sha), r.created_at)?.at ?? null;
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
      for (let t = nextRun(c.cron, c.timezone, from); t !== null && t <= to && times.size < MAX_DUE_COUNT; t = nextRun(c.cron, c.timezone, t)) times.add(t);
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

/**
 * Adds up GitHub's cron histories of several workflows. Nothing to say if
 * none of their runs was measured.
 */
export function cronSummary(histories: CronHistory[]): CronSummary | null {
  const lates = histories.flatMap((h) => h.runs.flatMap((r) => (r.late_ms === null ? [] : [r.late_ms])));
  const lastAt = Math.max(0, ...histories.flatMap((h) => h.runs.map((r) => r.created_at)));
  if (!lates.length) return null;
  return {
    runs: lates.length,
    avg_late_ms: lates.reduce((a, b) => a + b, 0) / lates.length,
    due: histories.reduce((a, h) => a + h.due, 0),
    skipped: histories.reduce((a, h) => a + h.skipped, 0),
    last_at: lastAt,
  };
}
