// Notifications: runs posted to Slack or Google Chat through the channel's
// incoming webhook. Each schedule and each chain picks its channels and, for
// each, which of started / succeeded / failed it posts. A message is always
// about one workflow: a schedule posts the workflow it runs, a chain posts its
// steps but never its trigger, so no run is posted twice.

import { MAX_NAME } from '../public/shared/rules.js';
import type { Env } from './env.ts';
import { detailLine, parseJson } from './scheduleLabels.ts';
import { HttpError, unseal } from './util.ts';

export type DestinationKind = 'slack' | 'gchat';
export type NotifyEvent = 'started' | 'succeeded' | 'failed';

export const NOTIFY_EVENTS: readonly NotifyEvent[] = ['started', 'succeeded', 'failed'];
/** runs.notified bits. */
export const EVENT_BIT: Record<NotifyEvent, number> = { started: 1, succeeded: 2, failed: 4 };
/** schedule_notify's and chain_notify's column for each event (constants, so safe to put in SQL). */
const EVENT_COLUMN: Record<NotifyEvent, string> = { started: 'on_started', succeeded: 'on_succeeded', failed: 'on_failed' };

export const KIND_LABEL: Record<DestinationKind, string> = { slack: 'Slack', gchat: 'Google Chat' };

/**
 * Only the services' own webhook addresses are accepted, so a destination can't
 * make Exectly post to anywhere else.
 */
export function validWebhook(kind: unknown, url: unknown): { kind: DestinationKind; url: string } {
  if (kind !== 'slack' && kind !== 'gchat') throw new HttpError(400, 'Pick Slack or Google Chat');
  if (typeof url !== 'string' || !url.trim()) throw new HttpError(400, 'Paste the webhook URL');
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    throw new HttpError(400, 'That isn’t a URL');
  }
  const ok =
    u.protocol === 'https:' &&
    !u.username &&
    !u.password &&
    !u.port &&
    (kind === 'slack'
      ? u.hostname === 'hooks.slack.com' && /^\/services\/[\w/]+$/.test(u.pathname)
      : u.hostname === 'chat.googleapis.com' && /^\/v1\/spaces\/[\w-]+\/messages$/.test(u.pathname) && u.searchParams.has('key') && u.searchParams.has('token'));
  if (!ok) {
    throw new HttpError(
      400,
      kind === 'slack'
        ? 'A Slack incoming webhook URL starts with https://hooks.slack.com/services/'
        : 'A Google Chat webhook URL starts with https://chat.googleapis.com/v1/spaces/ and has a key and a token',
    );
  }
  return { kind, url: u.toString() };
}

/** What the UI shows in place of the URL: its host and last few characters. */
export function urlHint(kind: DestinationKind, url: string): string {
  const u = new URL(url);
  const secret = kind === 'slack' ? u.pathname : (u.searchParams.get('token') ?? '');
  return `${u.hostname}/…${secret.replace(/[^\w]/g, '').slice(-4)}`;
}

export function validName(v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, 'Give the destination a name');
  const name = v.trim().replace(/\s+/g, ' ');
  if (name.length > MAX_NAME) throw new HttpError(400, `Keep the name to ${MAX_NAME} characters`);
  return name;
}

export interface NotifyChoice {
  destination_id: number;
  events: NotifyEvent[];
}

/** A schedule's or chain's channels from the request body; ones with no event ticked are dropped. */
export function validNotify(v: unknown): NotifyChoice[] {
  if (!Array.isArray(v) || v.length > 20) throw new HttpError(400, 'notify must be a list of destinations');
  const seen = new Set<number>();
  const out: NotifyChoice[] = [];
  for (const item of v) {
    const id = Number((item as NotifyChoice)?.destination_id);
    const events = (item as NotifyChoice)?.events;
    if (!Number.isInteger(id) || id <= 0 || !Array.isArray(events)) throw new HttpError(400, 'Each notify entry needs destination_id and events');
    if (events.some((e) => !NOTIFY_EVENTS.includes(e))) throw new HttpError(400, `Events are ${NOTIFY_EVENTS.join(', ')}`);
    if (seen.has(id)) continue;
    seen.add(id);
    const picked = NOTIFY_EVENTS.filter((e) => events.includes(e));
    if (picked.length) out.push({ destination_id: id, events: picked });
  }
  return out;
}

/**
 * Who may change a destination: anyone who can push to a repo of its account,
 * unless it serves a schedule or chain in a repo they can't push to (`blocked`);
 * then they can still use it, or make another. With none left, anyone may.
 */
export function canChange(writableHere: boolean, blocked: number): boolean {
  return writableHere && blocked === 0;
}

// ---- messages ----

export interface RunNotice {
  event: NotifyEvent;
  workflow: string;
  repo: string; // owner/name
  ref: string | null;
  number?: number | null;
  seconds?: number | null;
  url: string;
  /** Why the dispatch failed, when GitHub refused it (then there's no run). */
  error?: string | null;
  /** The schedule's tags and changed inputs, on a line of their own (see detailLine). */
  details?: string | null;
  /** A schedule's run: when it started, "09:00" in the schedule's time zone. */
  at?: string | null;
  /** A run someone started from Exectly: their login. */
  by?: string;
  /** A chain's step: the workflow it ran after, and how that one ended. */
  after?: { workflow: string; result: 'succeeded' | 'failed' | 'ended' };
  /** A chain's step: the workflow that runs next, or null for none. */
  next?: string | null;
  /** A chain's step: `error` is why it couldn't start, or why Exectly lost sight of it. */
  problem?: 'start' | 'follow';
}

const MARK: Record<NotifyEvent, string> = { started: '▶️', succeeded: '✅', failed: '❌' };

export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * The message. Slack and Google Chat read the same markup: *bold* and
 * <url|text> links. Slack wants &, < and > escaped; Google Chat shows entities
 * as typed, so there they become look-alikes.
 */
export function formatNotice(kind: DestinationKind, n: RunNotice): string {
  const esc = (t: string) =>
    kind === 'slack' ? t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : t.replace(/</g, '‹').replace(/>/g, '›');
  const what = () => {
    const after = n.after && `after *${esc(n.after.workflow)}*`;
    if (n.problem) return `${n.problem === 'start' ? 'couldn’t start' : 'couldn’t be followed'} ${after}: ${esc(n.error ?? '')}`;
    if (n.error) return `failed: ${esc(n.error)}`;
    if (n.event === 'started') return after ? `started ${after} ${n.after!.result}` : n.by ? `started by ${esc(n.by)}` : n.at ? `started at ${n.at}` : 'started';
    if (n.event === 'succeeded') return n.after?.result === 'failed' ? `succeeded, ${after} failed` : 'succeeded';
    if (n.next === undefined) return 'failed';
    return n.next === null ? 'failed, nothing runs after it' : `failed, *${esc(n.next)}* runs next`;
  };
  const facts = [esc(n.repo), n.number ? `#${n.number}` : null, n.ref ? esc(n.ref) : null, n.seconds != null && n.event !== 'started' ? `ran ${duration(n.seconds)}` : null];
  const link = `<${n.url}|${n.error ? 'Open in Exectly' : 'Open run on GitHub'}>`;
  const details = n.details ? `\n${esc(n.details)}` : '';
  return `${MARK[n.event]} *${esc(n.workflow)}* ${what()}\n${facts.filter(Boolean).join(' · ')} · ${link}${details}`;
}

export async function postMessage(kind: DestinationKind, url: string, text: string): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    const said = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`${KIND_LABEL[kind]} answered ${res.status}${said ? `: ${said}` : ''}`);
  }
}

interface Channel extends Record<string, unknown> {
  id: number;
  kind: DestinationKind;
  url_sealed: string;
}

/** Post these in order, so a run's "started" lands before its result. A channel that fails is logged and skipped. */
async function send(env: Env, posts: { d: Channel; notice: RunNotice }[]): Promise<void> {
  for (const { d, notice } of posts) {
    try {
      await postMessage(d.kind, await unseal(env.SESSION_SECRET, d.url_sealed), formatNotice(d.kind, notice));
    } catch (e) {
      console.error(`notify destination ${d.id} failed`, e);
    }
  }
}

/** "09:00", in this time zone. */
const clockTime = (at: number, timezone: string) => new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit' }).format(at);

/**
 * Post each notice to the channels of its schedule that want its event: one
 * query for all of them, then at most `limit` posts (each is a subrequest, and
 * the per-minute tick has a budget). Returns how many posts were tried.
 */
export async function notifySchedules(env: Env, notices: { scheduleId: number; notice: RunNotice; startedAt?: number | null }[], limit = 10): Promise<number> {
  if (!notices.length || limit <= 0) return 0;
  const rows = await env.DB.prepare(
    `SELECT n.schedule_id, n.on_started, n.on_succeeded, n.on_failed, d.id, d.kind, d.url_sealed,
            s.timezone, s.tags_json, s.inputs_json, s.changed_inputs_json
       FROM schedule_notify n JOIN destinations d ON d.id = n.destination_id JOIN schedules s ON s.id = n.schedule_id
      WHERE n.schedule_id IN (SELECT value FROM json_each(?))
      ORDER BY n.schedule_id, d.id`,
  )
    .bind(JSON.stringify([...new Set(notices.map((n) => n.scheduleId))]))
    .all<Channel & { schedule_id: number; timezone: string; tags_json: string; inputs_json: string; changed_inputs_json: string }>();
  const posts = notices
    .flatMap(({ scheduleId, notice, startedAt }) =>
      rows.results
        .filter((d) => d.schedule_id === scheduleId && d[EVENT_COLUMN[notice.event]] === 1)
        .map((d) => ({
          d,
          notice: {
            ...notice,
            at: startedAt ? clockTime(startedAt, d.timezone) : null,
            details: detailLine(parseJson(d.tags_json, []), parseJson(d.inputs_json, {}), parseJson(d.changed_inputs_json, [])),
          },
        })),
    )
    .slice(0, limit);
  await send(env, posts);
  return posts.length;
}

/** Post these to each channel that wants their event: at most `limit` posts. */
const sendWanted = (env: Env, channels: Channel[], notices: RunNotice[], limit: number) =>
  send(env, notices.flatMap((notice) => channels.filter((d) => d[EVENT_COLUMN[notice.event]] === 1).map((d) => ({ d, notice }))).slice(0, limit));

/** Post notices about a run of a workflow to the channels of all its schedules, once each: a channel gets what any of them has it get. */
export async function notifyWorkflow(env: Env, repoId: number, workflowId: number, notices: RunNotice[], limit = 6): Promise<void> {
  if (!notices.length) return;
  const rows = await env.DB.prepare(
    `SELECT MAX(n.on_started) AS on_started, MAX(n.on_succeeded) AS on_succeeded, MAX(n.on_failed) AS on_failed, d.id, d.kind, d.url_sealed
       FROM schedules s JOIN schedule_notify n ON n.schedule_id = s.id JOIN destinations d ON d.id = n.destination_id
      WHERE s.repo_id = ? AND s.workflow_id = ? GROUP BY d.id ORDER BY d.id`,
  )
    .bind(repoId, workflowId)
    .all<Channel>();
  await sendWanted(env, rows.results, notices, limit);
}

/** Post notices about a chain's step to the chain's channels that want them: one query, then at most `limit` posts. */
export async function notifyChain(env: Env, chainId: number, notices: RunNotice[], limit = 6): Promise<void> {
  if (!notices.length) return;
  const rows = await env.DB.prepare(
    `SELECT n.on_started, n.on_succeeded, n.on_failed, d.id, d.kind, d.url_sealed
       FROM chain_notify n JOIN destinations d ON d.id = n.destination_id WHERE n.chain_id = ? ORDER BY d.id`,
  )
    .bind(chainId)
    .all<Channel>();
  await sendWanted(env, rows.results, notices, limit);
}

/** A GitHub run's conclusion as one of our events (cancelled, skipped and the like post nothing). */
export function conclusionEvent(conclusion: string | null): NotifyEvent | null {
  if (conclusion === 'success') return 'succeeded';
  if (conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'startup_failure') return 'failed';
  return null;
}
