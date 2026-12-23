// Runs started from Exectly by a person, with a workflow's Run now or a chain's Start chain. They post to the channels of
// the workflow's schedules, as the schedules' own runs do (a schedule's Run now is one of those: see runs).
// GitHub doesn't say a run came from here, so each is written down until it ends.

import type { Env } from './env.ts';
import type { GhRun } from './live.ts';
import { type NotifyEvent, conclusionEvent, notifyWorkflow } from './notify.ts';

/** Remember a run just started, if its workflow has a schedule that posts somewhere. Never fails the start itself. */
export async function rememberByHand(env: Env, runId: number | null, repoId: number, workflowId: number, startedBy: string): Promise<void> {
  if (!runId) return;
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO runs_by_hand (workflow_run_id, repo_id, workflow_id, started_by, started_at)
       SELECT ?1, ?2, ?3, ?4, ?5
        WHERE EXISTS (SELECT 1 FROM schedules s JOIN schedule_notify n ON n.schedule_id = s.id WHERE s.repo_id = ?2 AND s.workflow_id = ?3)`,
    )
      .bind(runId, repoId, workflowId, startedBy, Date.now())
      .run();
  } catch (e) {
    console.error('run by hand', e);
  }
}

/**
 * GitHub's webhook says a run is going, or has ended: post it if it was started here by hand. The row is marked,
 * or deleted, first, so a webhook delivered twice posts once. If in_progress never came, "started" goes out
 * just before the result.
 */
export async function announceByHand(env: Env, r: GhRun, repo: string, completed: boolean): Promise<void> {
  try {
    const row = await env.DB.prepare(
      completed
        ? `DELETE FROM runs_by_hand WHERE workflow_run_id = ? RETURNING repo_id, workflow_id, started_by, notified`
        : `UPDATE runs_by_hand SET notified = 1 WHERE workflow_run_id = ? AND notified = 0 RETURNING repo_id, workflow_id, started_by, 0 AS notified`,
    )
      .bind(r.id)
      .first<{ repo_id: number; workflow_id: number; started_by: string; notified: number }>();
    if (!row) return;
    const result = completed ? conclusionEvent(r.conclusion) : null;
    const events: NotifyEvent[] = [...(row.notified ? [] : ['started' as const]), ...(result ? [result] : [])];
    if (completed && !result) return; // cancelled and the like post nothing
    const seconds = completed && r.run_started_at ? (Date.parse(r.updated_at) - Date.parse(r.run_started_at)) / 1000 : null;
    const notice = { workflow: r.name || r.display_title, repo, ref: r.head_branch, number: r.run_number, seconds, url: r.html_url, by: row.started_by };
    await notifyWorkflow(env, row.repo_id, row.workflow_id, events.map((event) => ({ ...notice, event })));
  } catch (e) {
    console.error('notify failed', e);
  }
}
