// GitHub App webhooks: installation lifecycle and workflow_run results.

import { onRunFinished, onStepRun } from './chainRunner.ts';
import { resumeAccount } from './dispatcher.ts';
import type { Env } from './env.ts';
import { type GhRun, publishRun, toRun } from './live.ts';
import { EVENT_BIT, type NotifyEvent, conclusionEvent, notifySchedules } from './notify.ts';
import { HttpError, hexToBytes, hmacSha256, json, timingSafeEqual } from './util.ts';

interface InstallationEvent {
  action: string;
  installation: { id: number; account: { id: number; login: string; type: string; avatar_url: string } };
}

interface WorkflowRunEvent {
  action: string;
  workflow_run: GhRun;
  repository: { id: number; full_name: string; owner: { id: number } };
}

export async function handleWebhook(req: Request, env: Env): Promise<Response> {
  const body = await req.text();
  const signature = req.headers.get('x-hub-signature-256') ?? '';
  const expected = await hmacSha256(env.GITHUB_WEBHOOK_SECRET, body);
  if (!signature.startsWith('sha256=') || !timingSafeEqual(hexToBytes(signature.slice(7)), expected)) {
    throw new HttpError(401, 'Bad signature');
  }

  const event = req.headers.get('x-github-event');
  const payload = JSON.parse(body);
  const now = Date.now();

  switch (event) {
    case 'installation':
      await onInstallation(env, payload as InstallationEvent, now);
      await expireAccess(env);
      break;
    case 'installation_repositories':
      // Repos were added to or removed from an installation.
      await expireAccess(env);
      break;
    case 'workflow_run':
      await onWorkflowRun(env, payload as WorkflowRunEvent);
      break;
    default:
      // ping, …: nothing to do.
      break;
  }
  return json({ ok: true });
}

/**
 * Who-can-see-what is cached on each session for a few minutes. When an
 * installation changes, drop that cache so the next page load asks GitHub
 * again and the new account or repos show up right away.
 */
async function expireAccess(env: Env): Promise<void> {
  await env.DB.prepare(`UPDATE sessions SET access_checked_at = NULL WHERE access_checked_at IS NOT NULL`).run();
}

async function onInstallation(env: Env, e: InstallationEvent, now: number): Promise<void> {
  const { id, account } = e.installation;
  switch (e.action) {
    case 'created':
    case 'new_permissions_accepted':
    case 'unsuspend':
      // Attach (or re-attach) the installation to the account. A reinstall
      // brings a new installation id; the account and its schedules stay.
      await env.DB.prepare(
        `INSERT INTO accounts (id, login, type, avatar_url, installation_id, suspended, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?6)
         ON CONFLICT(id) DO UPDATE SET login = excluded.login, avatar_url = excluded.avatar_url,
           installation_id = excluded.installation_id, suspended = 0, uninstalled_at = NULL, updated_at = excluded.updated_at`,
      )
        .bind(account.id, account.login, account.type, account.avatar_url, id, now)
        .run();
      await resumeAccount(env, account.id, ['uninstalled', 'suspended']);
      break;
    case 'suspend':
    case 'deleted': {
      const deleted = e.action === 'deleted';
      await env.DB.batch([
        deleted
          ? // Its data is deleted 30 days from now, unless the App is installed again (see retention.ts).
            env.DB.prepare(`UPDATE accounts SET installation_id = NULL, uninstalled_at = ?1, updated_at = ?1 WHERE id = ?2 AND installation_id = ?3`).bind(now, account.id, id)
          : env.DB.prepare(`UPDATE accounts SET suspended = 1, updated_at = ? WHERE id = ? AND installation_id = ?`).bind(now, account.id, id),
        env.DB.prepare(
          `UPDATE schedules SET enabled = 0, next_run_at = NULL, pause_kind = ?1, paused_reason = ?2, updated_at = ?3
            WHERE account_id = ?4 AND enabled = 1
              -- only if the event was about the current installation (not a stale one after a reinstall)
              AND EXISTS (SELECT 1 FROM accounts WHERE id = ?4 AND (installation_id IS NULL OR suspended = 1))`,
        ).bind(
          deleted ? 'uninstalled' : 'suspended',
          deleted
            ? 'Paused: the App was uninstalled from this account. Reinstalling it resumes this schedule.'
            : 'Paused: the App installation is suspended. Unsuspending it resumes this schedule.',
          now,
          account.id,
        ),
      ]);
      break;
    }
  }
}

async function onWorkflowRun(env: Env, e: WorkflowRunEvent): Promise<void> {
  const r = e.workflow_run;
  // Open tabs first: requested, in_progress and completed all change what they show.
  try {
    await publishRun(env, e.repository.owner.id, e.repository.id, toRun(r));
  } catch (err) {
    console.error('live push failed', err);
  }
  if (typeof caches !== 'undefined') await caches.default.delete(new Request(`${env.APP_URL}/__cache/repo-actions-tz/${e.repository.id}`));
  if (e.action !== 'in_progress' && e.action !== 'completed') return;
  // A step of a chain: record it, and once it's done, start the next step or finish.
  // Any other finished run may be a chain's trigger.
  try {
    if (await onStepRun(env, r, e.action === 'completed')) return;
    if (e.action === 'completed') await onRunFinished(env, e.repository.id, r);
  } catch (err) {
    console.error('chain step', err);
  }
  // Only runs we dispatched have a row; for every other run this matches nothing.
  const row = await env.DB.prepare(
    `UPDATE runs SET status = ?, conclusion = ?, html_url = COALESCE(html_url, ?),
            started_at = COALESCE(started_at, ?), completed_at = ?
      WHERE workflow_run_id = ?
      RETURNING id, schedule_id, notified, started_at, completed_at`,
  )
    .bind(
      r.status,
      r.conclusion,
      r.html_url,
      r.run_started_at ? Date.parse(r.run_started_at) : null,
      e.action === 'completed' ? Date.parse(r.updated_at) : null,
      r.id,
    )
    .first<{ id: number; schedule_id: number; notified: number; started_at: number | null; completed_at: number | null }>();
  if (row) await announce(env, e, row);
}

/**
 * Post the run to the schedule's channels: "started" once it's in progress,
 * then how it ended. Each is marked on the run first, and only if it wasn't
 * already, so a webhook GitHub delivers twice posts once. If GitHub's
 * in_progress event never came, "started" goes out just before the result.
 */
async function announce(
  env: Env,
  e: WorkflowRunEvent,
  row: { id: number; schedule_id: number; notified: number; started_at: number | null; completed_at: number | null },
): Promise<void> {
  const r = e.workflow_run;
  const result = e.action === 'completed' ? conclusionEvent(r.conclusion) : null;
  const due: NotifyEvent[] = ['started' as const, ...(result ? [result] : [])].filter((ev) => !(row.notified & EVENT_BIT[ev]));
  if (!due.length) return;
  const bits = due.reduce((acc, ev) => acc | EVENT_BIT[ev], 0);
  const claimed = await env.DB.prepare(`UPDATE runs SET notified = notified | ? WHERE id = ? AND notified = ?`).bind(bits, row.id, row.notified).run();
  if (!claimed.meta.changes) return; // another delivery of this event got there first
  const seconds = row.started_at && row.completed_at ? (row.completed_at - row.started_at) / 1000 : null;
  const notice = { workflow: r.name || r.display_title, repo: e.repository.full_name, ref: r.head_branch, number: r.run_number, seconds, url: r.html_url };
  try {
    await notifySchedules(env, due.map((event) => ({ scheduleId: row.schedule_id, notice: { ...notice, event } })));
  } catch (err) {
    console.error('notify failed', err);
  }
}
