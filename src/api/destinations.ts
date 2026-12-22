// Notification destinations: Slack and Google Chat channels.

import { type Access } from '../access.ts';
import { type Session } from '../auth.ts';
import type { Env } from '../env.ts';
import { HttpError, json, seal, unseal } from '../util.ts';
import { type DestinationKind, KIND_LABEL, canChange, postMessage, urlHint, validName, validWebhook } from '../notify.ts';
import { accountIds, readBody } from './http.ts';

interface DestinationRow {
  id: number;
  account_id: number;
  kind: DestinationKind;
  name: string;
  url_hint: string;
  url_sealed: string;
  updated_at: number;
  updated_by_login: string | null;
  repo_ids: string;
  chain_steps: string;
}

const DESTINATION_SELECT = `
  SELECT d.*, u.login AS updated_by_login,
         (SELECT json_group_array(s.repo_id) FROM schedule_notify n JOIN schedules s ON s.id = n.schedule_id
           WHERE n.destination_id = d.id) AS repo_ids,
         (SELECT json_group_array(json(c.steps_json)) FROM chain_notify n JOIN chains c ON c.id = n.chain_id
           WHERE n.destination_id = d.id) AS chain_steps
    FROM destinations d LEFT JOIN users u ON u.id = d.updated_by`;

const writableIn = (access: Access, accountId: number) => access.repos.some((r) => r.account_id === accountId && r.can_write);

function destinationApi(d: DestinationRow, access: Access) {
  const repoIds = JSON.parse(d.repo_ids || '[]') as number[];
  const chains = JSON.parse(d.chain_steps || '[]') as { repo_id: number }[][];
  const canPush = (id: number) => access.repos.some((r) => r.id === id && r.can_write);
  // Schedules and chains in repos this person can't push to (or can't see): counted, never named.
  const blocked = repoIds.filter((id) => !canPush(id)).length + chains.filter((steps) => !steps.every((s) => canPush(s.repo_id))).length;
  const writable = writableIn(access, d.account_id);
  return {
    id: d.id,
    account_id: d.account_id,
    kind: d.kind,
    name: d.name,
    url_hint: d.url_hint,
    schedules: repoIds.length,
    chains: chains.length,
    blocked,
    can_use: writable,
    can_change: canChange(writable, blocked),
    updated_at: d.updated_at,
    updated_by: d.updated_by_login,
  };
}

export async function listDestinations(env: Env, access: Access): Promise<Response> {
  const rows = await env.DB.prepare(`${DESTINATION_SELECT} WHERE d.account_id IN (SELECT value FROM json_each(?)) ORDER BY d.name COLLATE NOCASE, d.id`)
    .bind(accountIds(access))
    .all<DestinationRow>();
  return json({ destinations: rows.results.map((d) => destinationApi(d, access)) });
}

async function loadDestination(env: Env, access: Access, id: number): Promise<DestinationRow> {
  const d = await env.DB.prepare(`${DESTINATION_SELECT} WHERE d.id = ?`).bind(id).first<DestinationRow>();
  if (!d || !access.accounts.some((a) => a.id === d.account_id)) throw new HttpError(404, 'Destination not found');
  return d;
}

function requireChange(d: DestinationRow, access: Access): void {
  const api = destinationApi(d, access);
  if (!api.can_use) throw new HttpError(403, 'You need push access to a repository of this account to change its notifications');
  if (!api.can_change) {
    throw new HttpError(
      403,
      `This destination posts for ${api.blocked === 1 ? 'a schedule or chain' : `${api.blocked} schedules and chains`} in repositories you can’t push to, so you can’t change it. You can still use it, or add another.`,
    );
  }
}

export async function createDestination(req: Request, env: Env, session: Session, access: Access): Promise<Response> {
  const body = await readBody(req);
  const accountId = Number(body.account_id);
  if (!access.accounts.some((a) => a.id === accountId)) throw new HttpError(404, 'Account not found');
  if (!writableIn(access, accountId)) throw new HttpError(403, 'You need push access to a repository of this account to add notifications');
  const name = validName(body.name);
  const { kind, url } = validWebhook(body.kind, body.url);
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO destinations (account_id, kind, name, url_sealed, url_hint, created_by, created_at, updated_by, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?6, ?7) RETURNING id`,
  )
    .bind(accountId, kind, name, await seal(env.SESSION_SECRET, url), urlHint(kind, url), session.user.id, now)
    .first<{ id: number }>();
  return json({ destination: destinationApi(await loadDestination(env, access, row!.id), access) }, 201);
}

export async function updateDestination(req: Request, env: Env, session: Session, access: Access, id: number): Promise<Response> {
  const d = await loadDestination(env, access, id);
  requireChange(d, access);
  const body = await readBody(req);
  const name = body.name !== undefined ? validName(body.name) : d.name;
  // The URL is never sent back, so it only changes when a new one is given (with its kind).
  const hook = body.url !== undefined && body.url !== '' ? validWebhook(body.kind ?? d.kind, body.url) : null;
  if (!hook && body.kind !== undefined && body.kind !== d.kind) throw new HttpError(400, `Paste the ${KIND_LABEL[body.kind as DestinationKind] ?? ''} webhook URL too`);
  await env.DB.prepare(`UPDATE destinations SET name = ?, kind = ?, url_sealed = ?, url_hint = ?, updated_by = ?, updated_at = ? WHERE id = ?`)
    .bind(
      name,
      hook?.kind ?? d.kind,
      hook ? await seal(env.SESSION_SECRET, hook.url) : d.url_sealed,
      hook ? urlHint(hook.kind, hook.url) : d.url_hint,
      session.user.id,
      Date.now(),
      id,
    )
    .run();
  return json({ destination: destinationApi(await loadDestination(env, access, id), access) });
}

export async function deleteDestination(env: Env, access: Access, id: number): Promise<Response> {
  const d = await loadDestination(env, access, id);
  requireChange(d, access);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM schedule_notify WHERE destination_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM chain_notify WHERE destination_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM destinations WHERE id = ?`).bind(id),
  ]);
  return json({ ok: true });
}

/** "Send test": to a saved destination (by id), or to a URL being added. */
export async function testDestination(req: Request, env: Env, access: Access): Promise<Response> {
  const body = await readBody(req);
  let kind: DestinationKind;
  let url: string;
  let name: string;
  if (body.id !== undefined) {
    const d = await loadDestination(env, access, Number(body.id));
    if (!writableIn(access, d.account_id)) throw new HttpError(403, 'You need push access to a repository of this account to use its notifications');
    kind = d.kind;
    url = await unseal(env.SESSION_SECRET, d.url_sealed);
    name = d.name;
  } else {
    ({ kind, url } = validWebhook(body.kind, body.url));
    name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'this destination';
  }
  const label = kind === 'slack' ? name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : name.replace(/</g, '‹').replace(/>/g, '›');
  try {
    await postMessage(kind, url, `👋 <${env.APP_URL}|Exectly.at> can post here. Schedules and chains that pick *${label}* will post their runs to this channel.`);
  } catch (e) {
    throw new HttpError(502, `The test message didn’t go through. ${e instanceof Error ? e.message : String(e)}`);
  }
  return json({ ok: true });
}
