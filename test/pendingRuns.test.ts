// A scheduled run that was cut off, or that GitHub had no answer for: it's looked for on GitHub, and sent
// again only if it isn't there.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runTick } from '../src/dispatcher.ts';
import type { Env } from '../src/env.ts';
import { checkPendingRuns } from '../src/pendingRuns.ts';
import { seal } from '../src/util.ts';
import { NOW, type World, account, schedule, world } from './support/harness.ts';

const MIN = 60_000;
const FAR = `0 0 1 1 *`; // once a year, so the next run isn't due within the hour

const ghRun = (id: number, fields = {}) => ({
  id, workflow_id: 55, name: 'Deploy', display_title: 'Deploy', event: 'workflow_dispatch', status: 'queued', conclusion: null, head_branch: 'main', html_url: `https://github.com/run/${id}`,
  run_number: 1, created_at: new Date(NOW + 1000).toISOString(), run_started_at: new Date(NOW + 1000).toISOString(), updated_at: new Date(NOW + 31_000).toISOString(), ...fields,
});

/** A Worker whose GitHub starts a run per dispatch, and lists the ones it started. */
function setup(t: { after(fn: () => void): void }) {
  const w = world();
  t.after(w.done);
  account(w);
  const onGitHub: ReturnType<typeof ghRun>[] = [];
  let id = 9000;
  w.github
    .on('POST /app/installations/*/access_tokens', { token: 'installation-token', expires_at: new Date(NOW + 3_600_000).toISOString() })
    .on('GET /repos/acme/site/actions/workflows/55/runs', () => ({ total_count: onGitHub.length, workflow_runs: onGitHub }));
  const start = () => (onGitHub.push(ghRun(++id)), Response.json({ workflow_run_id: id, run_url: '', html_url: `https://github.com/run/${id}` }));
  const takes = () => w.github.on('POST /repos/acme/site/actions/workflows/55/dispatches', start);
  takes();
  return { w, onGitHub, start, takes, answers: (fn: () => Response | Promise<Response>) => w.github.on('POST /repos/acme/site/actions/workflows/55/dispatches', fn) };
}

const never = new Promise<never>(() => {});

/** The Worker's env, but it's cut off at its nth transaction: before it, or right after it's written. */
function cutOff(w: World, nth: number, when: 'before' | 'after'): Env {
  let n = 0;
  const DB = {
    prepare: (sql: string) => w.db.prepare(sql),
    batch: async (statements: never[]) => {
      if (++n !== nth) return w.db.batch(statements);
      if (when === 'after') await w.db.batch(statements);
      return never;
    },
  };
  return { ...w.env, DB } as unknown as Env;
}

/** Let something that never ends get as far as it can. */
const until = (work: Promise<unknown>) => Promise.race([work, new Promise((r) => setTimeout(r, 50))]);

const recorded = (w: World) => w.db.rows<{ workflow_run_id: number | null; status: string | null; error: string | null; dispatched_at: number }>(`SELECT workflow_run_id, status, error, dispatched_at FROM runs ORDER BY id`);
const pending = (w: World) => w.db.rows<{ tries: number; retry_at: number }>(`SELECT tries, retry_at FROM pending_runs`);
const sent = (w: World) => w.github.made('/dispatches').length;

async function channel(w: World, id: number): Promise<string[]> {
  w.db.db.prepare(`INSERT INTO destinations (id, account_id, kind, name, url_sealed, url_hint, created_by, created_at, updated_by, updated_at) VALUES (1, 100, 'slack', 'x', ?, '', 1, 0, 1, 0)`).run(await seal('session-secret', 'https://hooks.slack.com/services/T/B/x'));
  w.db.db.prepare(`INSERT INTO schedule_notify (schedule_id, destination_id, on_started, on_succeeded, on_failed) VALUES (?, 1, 1, 1, 1)`).run(id);
  const posts: string[] = [];
  w.github.on('POST https://hooks.slack.com/services/T/B/x', (c) => (posts.push((c.body as { text: string }).text.split('\n')[0]), new Response('ok')));
  return posts;
}

test('cut off before it was sent: it goes out a minute later, once', async (t) => {
  const { w } = setup(t);
  schedule(w, { cron: FAR });
  await until(runTick(cutOff(w, 1, 'after'), NOW));
  assert.equal(sent(w), 0);

  // The schedule has moved on, so a tick finds nothing; and it's too soon to look.
  await runTick(w.env, NOW);
  await checkPendingRuns(w.env, NOW + 30_000);
  assert.equal(sent(w), 0);

  await checkPendingRuns(w.env, NOW + 2 * MIN);
  await checkPendingRuns(w.env, NOW + 10 * MIN);
  assert.equal(sent(w), 1);
  assert.deepEqual(recorded(w).map((r) => r.workflow_run_id), [9001]);
  assert.deepEqual(pending(w), []);
});

test('cut off before the claim was written: nothing changed, so the next tick sends it', async (t) => {
  const { w } = setup(t);
  schedule(w);
  await until(runTick(cutOff(w, 1, 'before'), NOW));
  assert.deepEqual(pending(w), []);
  await runTick(w.env, NOW);
  assert.equal(sent(w), 1);
  assert.equal(recorded(w).length, 1);
});

test('cut off after GitHub took it: its run is found and recorded, and not sent again', async (t) => {
  const { w, onGitHub } = setup(t);
  const posts = await channel(w, schedule(w, { cron: FAR }));
  await until(runTick(cutOff(w, 2, 'before'), NOW));
  assert.equal(sent(w), 1);
  assert.equal(recorded(w).length, 0);

  // It finished meanwhile: its webhooks found no record.
  Object.assign(onGitHub[0], { status: 'completed', conclusion: 'success' });
  await checkPendingRuns(w.env, NOW + 2 * MIN);

  assert.equal(sent(w), 1);
  assert.deepEqual(recorded(w), [{ workflow_run_id: 9001, status: 'completed', error: null, dispatched_at: Date.parse(onGitHub[0].created_at) }]);
  assert.deepEqual(posts.map((p) => p.slice(0, 12)), ['▶️ *Deploy* s', '✅ *Deploy* su'].map((p) => p.slice(0, 12)));
  assert.deepEqual(pending(w), []);
});

test('cut off again while sending it again: still one run', async (t) => {
  const { w } = setup(t);
  schedule(w, { cron: FAR });
  await until(runTick(cutOff(w, 1, 'after'), NOW));
  // The check's own transactions: only the one that records the result, as GitHub lists no run to compare.
  await until(checkPendingRuns(cutOff(w, 1, 'before'), NOW + 2 * MIN));
  assert.equal(sent(w), 1);
  assert.equal(recorded(w).length, 0);

  await checkPendingRuns(w.env, NOW + 10 * MIN);
  assert.equal(sent(w), 1);
  assert.deepEqual(recorded(w).map((r) => r.workflow_run_id), [9001]);
});

test('GitHub down: tried again with longer waits, and nothing is posted once it goes out', async (t) => {
  const { w, answers, takes } = setup(t);
  const posts = await channel(w, schedule(w, { cron: FAR }));
  answers(() => Response.json({ message: 'Server Error' }, { status: 503 }));
  await runTick(w.env, NOW);
  await checkPendingRuns(w.env, NOW + 2 * MIN);
  assert.equal(sent(w), 2);
  const [p] = pending(w);
  assert.equal(p.tries, 2);
  assert.equal(p.retry_at, NOW + 4 * MIN);

  takes();
  await checkPendingRuns(w.env, NOW + 3 * MIN); // not yet
  assert.equal(sent(w), 2);
  await checkPendingRuns(w.env, NOW + 4 * MIN);
  assert.equal(sent(w), 3);
  assert.deepEqual(recorded(w).map((r) => [r.workflow_run_id, r.error]), [[9001, null]]);
  assert.deepEqual(posts, []);
});

test('GitHub answered an error but started it all the same: not sent again', async (t) => {
  const { w, answers, start } = setup(t);
  schedule(w, { cron: FAR });
  answers(() => (start(), Response.json({ message: 'Gateway Timeout' }, { status: 504 })));
  await runTick(w.env, NOW);
  await checkPendingRuns(w.env, NOW + 2 * MIN);
  assert.equal(sent(w), 1);
  assert.deepEqual(recorded(w).map((r) => r.workflow_run_id), [9001]);
});

test('after an hour it is given up, recorded and posted as failed, without counting toward the pause', async (t) => {
  const { w, answers } = setup(t);
  const id = schedule(w, { cron: FAR, failure_streak: 9 });
  const posts = await channel(w, id);
  answers(() => Response.json({ message: 'Server Error' }, { status: 503 }));
  await runTick(w.env, NOW);
  for (let m = 2; m <= 59; m++) await checkPendingRuns(w.env, NOW + m * MIN);
  assert.equal(recorded(w).length, 0);
  const tried = sent(w);
  assert.ok(tried > 8 && tried < 20, `${tried} tries`);

  for (let m = 60; m <= 66; m++) await checkPendingRuns(w.env, NOW + m * MIN);
  assert.equal(sent(w), tried);
  assert.deepEqual(pending(w), []);
  assert.equal(recorded(w)[0].error, 'GitHub didn’t take it (503: Server Error), and it was too late to send it again');
  assert.deepEqual(posts, ['❌ *Deploy* failed: GitHub didn’t take it (503: Server Error), and it was too late to send it again']);
  assert.deepEqual(w.db.rows(`SELECT enabled, failure_streak FROM schedules WHERE id = ?`, id), [{ enabled: 1, failure_streak: 9 }]);
});

test('an every-minute schedule isn’t sent twice for the same minute: by then its next run is due', async (t) => {
  const { w, answers } = setup(t);
  schedule(w, { cron: '* * * * *' });
  answers(() => Response.json({ message: 'Server Error' }, { status: 503 }));
  await runTick(w.env, NOW);
  await checkPendingRuns(w.env, NOW + 2 * MIN);
  assert.equal(sent(w), 1);
  assert.match(recorded(w)[0].error!, /too late/);
});

test('a schedule paused or deleted meanwhile isn’t sent', async (t) => {
  const { w, answers } = setup(t);
  const paused = schedule(w, { cron: FAR });
  const deleted = schedule(w, { cron: FAR });
  answers(() => Response.json({ message: 'Server Error' }, { status: 503 }));
  await runTick(w.env, NOW);
  w.db.db.prepare(`UPDATE schedules SET enabled = 0, next_run_at = NULL WHERE id = ?`).run(paused);
  w.db.db.prepare(`DELETE FROM schedules WHERE id = ?`).run(deleted);
  await checkPendingRuns(w.env, NOW + 2 * MIN);
  assert.equal(sent(w), 2);
  assert.match(recorded(w)[0].error!, /paused since/);
  assert.deepEqual(pending(w), []);
});

test('runs Exectly knows, or from before, are not mistaken for the lost one', async (t) => {
  const { w, onGitHub } = setup(t);
  const lost = schedule(w, { cron: FAR });
  await until(runTick(cutOff(w, 1, 'after'), NOW));
  onGitHub.push(ghRun(1, { created_at: new Date(NOW - 5 * MIN).toISOString() }), ghRun(2));
  w.db.db.prepare(`INSERT INTO runs (schedule_id, kind, scheduled_for, dispatched_at, dispatch_status, workflow_run_id) VALUES (?, 'schedule', 0, 0, 200, 2)`).run(schedule(w, { next_run_at: NOW + 1e9 }));
  // GitHub was asked only for the App's runs since then; the fake lists the old one all the same, so drop it as GitHub would.
  onGitHub.shift();
  await checkPendingRuns(w.env, NOW + 2 * MIN);
  const asked = w.github.calls.find((c) => c.method === 'GET' && c.url.pathname.endsWith('/runs'))!.url.searchParams;
  assert.equal(asked.get('actor'), 'exectly-test[bot]');
  assert.ok(Date.parse(asked.get('created')!.slice(2)) > NOW - MIN);
  assert.equal(sent(w), 1);
  assert.deepEqual(w.db.rows(`SELECT workflow_run_id FROM runs WHERE schedule_id = ?`, lost), [{ workflow_run_id: 9001 }]);
});

test('two lost at once for the same workflow: both found, or both sent, or neither if one can’t be told apart', async (t) => {
  for (const [started, ends] of [[2, 'found'], [0, 'sent'], [1, 'unclear']] as const) {
    const { w, start } = setup(t);
    schedule(w, { cron: FAR });
    schedule(w, { cron: FAR, inputs_json: '{"env":"prod"}' });
    await until(runTick(cutOff(w, 1, 'after'), NOW));
    for (let i = 0; i < started; i++) start();
    for (let m = 2; m <= 20; m++) await checkPendingRuns(w.env, NOW + m * MIN);
    const rows = recorded(w);
    assert.equal(rows.length, 2, ends);
    assert.equal(sent(w), ends === 'sent' ? 2 : 0, ends);
    if (ends === 'unclear') assert.match(rows[0].error!, /check on GitHub whether it started/);
    else assert.deepEqual(rows.map((r) => r.workflow_run_id).sort(), [9001, 9002], ends);
    w.done();
  }
});

test('two checks at once send it once', async (t) => {
  const { w } = setup(t);
  schedule(w, { cron: FAR });
  await until(runTick(cutOff(w, 1, 'after'), NOW));
  await Promise.all([checkPendingRuns(w.env, NOW + 2 * MIN), checkPendingRuns(w.env, NOW + 2 * MIN)]);
  assert.equal(sent(w), 1);
});
