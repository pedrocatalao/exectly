// Watches the free plan's daily limits. Once an hour it asks Cloudflare's analytics how much of today
// (UTC) the account has used, and emails a warning when anything reaches 70% of its limit: past the
// limit, Cloudflare stops serving the Worker (and so the dispatching) until 00:00 UTC. Each limit warns
// at most once a day. If the analytics can't be read, that is emailed instead (once a day), so a broken
// check doesn't go quiet.
//
// Set up with three secrets (see docs/ARCHITECTURE.md): CF_ANALYTICS_TOKEN (an API token with Account
// Analytics: Read), CF_ACCOUNT_ID, and ALERT_EMAIL_TO (an address verified in Email Routing). Without
// them the check does nothing.

import { EmailMessage } from 'cloudflare:email';
import type { Env } from './env.ts';

/** The free plan's daily limits, from Cloudflare's docs (December 2026). All reset at 00:00 UTC. */
export const LIMITS = [
  { key: 'workerRequests', label: 'Worker requests', limit: 100_000 },
  { key: 'durableObjectRequests', label: 'Durable Object requests', limit: 100_000 },
  { key: 'rowsWritten', label: 'D1 rows written', limit: 100_000 },
  { key: 'rowsRead', label: 'D1 rows read', limit: 5_000_000 },
] as const;

export type Usage = Record<(typeof LIMITS)[number]['key'], number>;

/** The share of a limit that warns. */
export const WARN_AT = 0.7;

const FROM = 'alerts@exectly.at';
const GRAPHQL = 'https://api.cloudflare.com/client/v4/graphql';

const QUERY = `query Usage($account: string!, $start: Time!, $end: Time!, $date: Date!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      workers: workersInvocationsAdaptive(limit: 10000, filter: { datetime_geq: $start, datetime_leq: $end }) { sum { requests } }
      durableObjects: durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: { date_geq: $date, date_leq: $date }) { sum { requests } }
      d1: d1AnalyticsAdaptiveGroups(limit: 10000, filter: { date_geq: $date, date_leq: $date }) { sum { rowsRead rowsWritten } }
    }
  }
}`;

interface UsageAnswer {
  data?: {
    viewer?: {
      accounts?: {
        workers?: { sum: { requests: number } }[];
        durableObjects?: { sum: { requests: number } }[];
        d1?: { sum: { rowsRead: number; rowsWritten: number } }[];
      }[];
    };
  } | null;
  errors?: { message: string }[] | null;
}

/** How much of today (UTC, up to `now`) the account has used, from Cloudflare's analytics. */
export async function todaysUsage(env: Env, now: number): Promise<Usage> {
  const date = new Date(now).toISOString().slice(0, 10);
  const res = await fetch(GRAPHQL, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      query: QUERY,
      variables: { account: env.CF_ACCOUNT_ID, start: `${date}T00:00:00Z`, end: new Date(now).toISOString(), date },
    }),
  });
  const text = await res.text();
  let answer: UsageAnswer;
  try {
    answer = JSON.parse(text);
  } catch {
    throw new Error(`Cloudflare answered ${res.status}: ${text.slice(0, 300)}`);
  }
  if (answer.errors?.length) throw new Error(answer.errors.map((e) => e.message).join('; '));
  const account = answer.data?.viewer?.accounts?.[0];
  if (!res.ok || !account) throw new Error(`Cloudflare answered ${res.status} without usage for this account`);
  const total = <T>(rows: T[] | undefined, pick: (r: T) => number) => (rows ?? []).reduce((n, r) => n + (pick(r) || 0), 0);
  return {
    workerRequests: total(account.workers, (r) => r.sum.requests),
    durableObjectRequests: total(account.durableObjects, (r) => r.sum.requests),
    rowsWritten: total(account.d1, (r) => r.sum.rowsWritten),
    rowsRead: total(account.d1, (r) => r.sum.rowsRead),
  };
}

/** Once an hour: warn by email about any limit at 70% or more, or that usage couldn't be read. */
export async function checkUsage(env: Env, now: number): Promise<void> {
  if (!env.CF_ANALYTICS_TOKEN || !env.CF_ACCOUNT_ID || !env.ALERT_EMAIL || !env.ALERT_EMAIL_TO) return;
  const day = new Date(now).toISOString().slice(0, 10);
  let usage: Usage;
  try {
    usage = await todaysUsage(env, now);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    console.error('usage check', why);
    if (await firstToday(env, day, 'check-failed')) {
      await send(env, now, 'Exectly can’t read its Cloudflare usage', [
        `The hourly check of the free plan’s daily limits failed, so it can’t warn you before one runs out.`,
        ``,
        `The error: ${why}`,
        ``,
        `Check that CF_ANALYTICS_TOKEN has Account Analytics: Read and that CF_ACCOUNT_ID is right. This email comes at most once a day.`,
      ]);
    }
    return;
  }
  const near = LIMITS.filter((l) => usage[l.key] >= l.limit * WARN_AT);
  const fresh = [];
  for (const l of near) if (await firstToday(env, day, l.key)) fresh.push(l);
  if (!fresh.length) return;
  const pct = (l: (typeof LIMITS)[number]) => Math.floor((usage[l.key] / l.limit) * 100);
  await send(env, now, `Exectly is at ${fresh.map((l) => `${pct(l)}% of its ${l.label}`).join(', ')} for today`, [
    `On the free plan, Cloudflare stops serving the Worker once a daily limit runs out, and schedules stop going out until 00:00 UTC.`,
    ``,
    `Used so far today (UTC):`,
    ...LIMITS.map((l) => `- ${l.label}: ${usage[l.key].toLocaleString('en')} of ${l.limit.toLocaleString('en')} (${pct(l)}%)`),
    ``,
    `Each limit warns once a day, at ${WARN_AT * 100}%.`,
  ]);
}

/** Whether this is the first time today for `what` (and remember that it was). */
async function firstToday(env: Env, day: string, what: string): Promise<boolean> {
  const row = await env.DB.prepare(`INSERT INTO usage_warnings (day, what) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING day`).bind(day, what).first();
  return !!row;
}

async function send(env: Env, now: number, subject: string, lines: string[]): Promise<void> {
  const to = env.ALERT_EMAIL_TO!;
  const raw = [
    `From: Exectly.at <${FROM}>`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date(now).toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@exectly.at>`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=utf-8`,
    `Content-Transfer-Encoding: 8bit`,
    ``,
    ...lines,
    ``,
  ].join('\r\n');
  await env.ALERT_EMAIL!.send(new EmailMessage(FROM, to, raw));
}

/** A header value as RFC 2047 UTF-8 when it isn't plain ASCII. */
function encodeHeader(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const bytes = new TextEncoder().encode(s);
  return `=?UTF-8?B?${btoa(String.fromCharCode(...bytes))}?=`;
}
