// The channels a schedule or a chain posts to, as saved.

import type { Env } from '../env.ts';
import type { NotifyChoice } from '../notify.ts';
import { HttpError } from '../util.ts';

/** Where each keeps its channels (constants, so safe to put in SQL). */
const TABLE = { schedule: ['schedule_notify', 'schedule_id'], chain: ['chain_notify', 'chain_id'] } as const;
type Owner = keyof typeof TABLE;

export async function savedNotify(env: Env, owner: Owner, id: number): Promise<NotifyChoice[]> {
  const [table, column] = TABLE[owner];
  const rows = await env.DB.prepare(`SELECT destination_id, on_started, on_succeeded, on_failed FROM ${table} WHERE ${column} = ? ORDER BY destination_id`)
    .bind(id)
    .all<{ destination_id: number; on_started: number; on_succeeded: number; on_failed: number }>();
  return rows.results.map((r) => ({
    destination_id: r.destination_id,
    events: [r.on_started && 'started', r.on_succeeded && 'succeeded', r.on_failed && 'failed'].filter(Boolean) as NotifyChoice['events'],
  }));
}

/** Channels must be the account's own. */
export async function checkNotify(env: Env, accountId: number, choices: NotifyChoice[]): Promise<void> {
  if (!choices.length) return;
  const found = await env.DB.prepare(`SELECT id FROM destinations WHERE account_id = ? AND id IN (SELECT value FROM json_each(?))`)
    .bind(accountId, JSON.stringify(choices.map((c) => c.destination_id)))
    .all<{ id: number }>();
  if (found.results.length !== choices.length) throw new HttpError(400, 'A notification destination is gone, or belongs to another account');
}

/** Replace the channels with these, checked already. */
export async function saveNotify(env: Env, owner: Owner, id: number, choices: NotifyChoice[]): Promise<void> {
  const [table, column] = TABLE[owner];
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).bind(id),
    ...choices.map((c) =>
      env.DB.prepare(`INSERT INTO ${table} (${column}, destination_id, on_started, on_succeeded, on_failed) VALUES (?, ?, ?, ?, ?)`).bind(
        id,
        c.destination_id,
        c.events.includes('started') ? 1 : 0,
        c.events.includes('succeeded') ? 1 : 0,
        c.events.includes('failed') ? 1 : 0,
      ),
    ),
  ]);
}
