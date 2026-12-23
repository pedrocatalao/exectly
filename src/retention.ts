import { pruneChainRuns } from './chainRunner.ts';
import { RUN_RETENTION_DAYS, type Env } from './env.ts';

// How long Exectly keeps things. /privacy says the same: change both together.
const DAY = 86_400_000;
/** After the App is uninstalled, a reinstall within this long brings the account's schedules, chains and channels back. */
export const UNINSTALLED_KEEP_DAYS = 30;
/** Someone who hasn't signed in for this long is forgotten. */
export const INACTIVE_USER_DAYS = 365;
/** Cached answers from GitHub (parsed workflow files, a run's jobs) are read again after this long. */
export const CACHE_DAYS = 30;

/** Once an hour (from the cron tick), delete what Exectly no longer needs. */
export async function pruneData(env: Env, now: number): Promise<void> {
  const uninstalledBefore = now - UNINSTALLED_KEEP_DAYS * DAY;
  // Accounts whose App was uninstalled long enough ago, and not reinstalled since.
  const gone = `SELECT id FROM accounts WHERE installation_id IS NULL AND uninstalled_at < ?1`;
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM runs WHERE dispatched_at < ?`).bind(now - RUN_RETENTION_DAYS * DAY),
    env.DB.prepare(`DELETE FROM sessions WHERE expires_at < ?`).bind(now),
    // Sessions last 30 days, so someone this long gone has none left.
    env.DB.prepare(`DELETE FROM users WHERE last_login_at < ? AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = users.id)`).bind(
      now - INACTIVE_USER_DAYS * DAY,
    ),
    env.DB.prepare(`DELETE FROM workflow_cache WHERE cached_at < ?`).bind(now - CACHE_DAYS * DAY),
    env.DB.prepare(`DELETE FROM workflow_jobs WHERE cached_at < ?`).bind(now - CACHE_DAYS * DAY),
    env.DB.prepare(`DELETE FROM run_jobs WHERE cached_at < ?`).bind(now - CACHE_DAYS * DAY),
    // These go when their run ends; one whose end GitHub never told goes here.
    env.DB.prepare(`DELETE FROM runs_by_hand WHERE started_at < ?`).bind(now - 7 * DAY),
    env.DB.prepare(`DELETE FROM started_here WHERE started_at < ?`).bind(now - RUN_RETENTION_DAYS * DAY),
    env.DB.prepare(`DELETE FROM usage_warnings WHERE day < ?`).bind(new Date(now - 7 * DAY).toISOString().slice(0, 10)),
    // An uninstalled account's data. Runs, chain runs and notification settings go with their schedules and chains.
    env.DB.prepare(`DELETE FROM chains WHERE account_id IN (${gone})`).bind(uninstalledBefore),
    env.DB.prepare(`DELETE FROM schedules WHERE account_id IN (${gone})`).bind(uninstalledBefore),
    env.DB.prepare(`DELETE FROM destinations WHERE account_id IN (${gone})`).bind(uninstalledBefore),
    env.DB.prepare(`DELETE FROM accounts WHERE id IN (${gone})`).bind(uninstalledBefore),
  ]);
  await pruneChainRuns(env, now - RUN_RETENTION_DAYS * DAY);
}
