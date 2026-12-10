// Dispatches on the minute. Cloudflare starts the every-minute cron trigger at
// a fixed second of its own choosing (about :21 for this Worker), so a run due
// at 09:00 would only go out at 09:00:21. This Durable Object keeps an alarm
// set for the next due schedule instead; alarms fire within milliseconds of
// their time. The cron tick stays as the safety net: it dispatches anything an
// alarm missed and re-arms the alarm every minute.

import { DurableObject } from 'cloudflare:workers';
import { armClock, runTick } from './dispatcher.ts';
import type { Env } from './env.ts';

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
}
