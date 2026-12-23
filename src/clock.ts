// Dispatches on the minute. Cloudflare starts the every-minute cron trigger at
// a fixed second of its own choosing (about :21 for this Worker), so a run due
// at 09:00 would only go out at 09:00:21. This Durable Object keeps an alarm
// set for the next due schedule instead; alarms fire within milliseconds of
// their time. The cron tick stays as the safety net: it dispatches anything an
// alarm missed and re-arms the alarm every minute.

import { DurableObject } from 'cloudflare:workers';
import { tickChains } from './chainRunner.ts';
import { armClock, runTick } from './dispatcher.ts';
import type { Env } from './env.ts';
import { checkPendingRuns } from './pendingRuns.ts';

export class Clock extends DurableObject<Env> {
  /** Set the alarm for `at` (ms since epoch), or clear it when nothing is due. */
  async arm(at: number | null): Promise<void> {
    const storage = this.ctx.storage;
    if (at === null) await storage.deleteAlarm();
    else if ((await storage.getAlarm()) !== at) await storage.setAlarm(at);
  }

  async alarm(): Promise<void> {
    try {
      await runTick(this.env, Date.now());
    } finally {
      await armClock(this.env, this);
    }
  }

  /** Chains' minute, on the instance named "chains", so it has its own request budget. */
  async chains(now: number): Promise<void> {
    await tickChains(this.env, now);
  }

  /** Runs GitHub never answered for, on the instance named "pending", for the same reason. */
  async pending(now: number): Promise<void> {
    await checkPendingRuns(this.env, now);
  }
}

/** Check on chain steps gone quiet, in their own Durable Object call (see Clock.chains). Once a minute, from the cron tick. */
export async function runChains(env: Env, now: number): Promise<void> {
  try {
    await env.CLOCK.get(env.CLOCK.idFromName('chains')).chains(now);
  } catch (e) {
    console.error('chains tick', e);
  }
}

/** Look at the scheduled runs GitHub never answered for, in their own Durable Object call. Once a minute, from the cron tick. */
export async function runPending(env: Env, now: number): Promise<void> {
  try {
    await env.CLOCK.get(env.CLOCK.idFromName('pending')).pending(now);
  } catch (e) {
    console.error('pending runs', e);
  }
}
