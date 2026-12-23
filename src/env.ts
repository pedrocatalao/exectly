import type { Clock } from './clock.ts';
import type { LiveHub } from './live.ts';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** One LiveHub per GitHub account: pushes run changes to open tabs. */
  LIVE: DurableObjectNamespace<LiveHub>;
  /** A single Clock whose alarm dispatches schedules on the minute. */
  CLOCK: DurableObjectNamespace<Clock>;

  /** Public origin of this Worker, e.g. https://exectly.example.workers.dev */
  APP_URL: string;
  /** The App's URL slug: github.com/apps/<slug> */
  GITHUB_APP_SLUG: string;
  GITHUB_CLIENT_ID: string;

  // Secrets
  GITHUB_CLIENT_SECRET: string;
  /** The App's private key, PEM. PKCS#1 (as GitHub downloads it) or PKCS#8. */
  GITHUB_APP_PRIVATE_KEY: string;
  GITHUB_WEBHOOK_SECRET: string;
  /** Random string used to seal user tokens at rest and sign the OAuth state. */
  SESSION_SECRET: string;

  // The usage warning (src/usage.ts). Optional: without them it does nothing.
  /** A Cloudflare API token with Account Analytics: Read. */
  CF_ANALYTICS_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  /** Where the warning goes: an address verified in Email Routing. */
  ALERT_EMAIL_TO?: string;
  /** Sends it (wrangler.jsonc's send_email). */
  ALERT_EMAIL?: SendEmail;
}

/**
 * Free plan: 50 subrequests and 50 D1 queries per invocation. A tick spends
 * up to one token fetch plus one dispatch per schedule (≤ 40 subrequests), and
 * a handful of queries whatever their number, plus one per schedule with an invalid cron.
 * Anything beyond this stays due and goes out on the next tick (5 seconds later, see armClock).
 */
export const MAX_DISPATCHES_PER_TICK = 20;

/** Runs older than this are deleted once an hour. */
export const RUN_RETENTION_DAYS = 30;
