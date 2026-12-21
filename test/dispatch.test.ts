// The minute tick: due schedules go out once each, as the App, and what GitHub answers is recorded.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runTick } from '../src/dispatcher.ts';
import { NOW, type World, account, schedule, world } from './support/harness.ts';

interface RunRow {
  schedule_id: number;
  kind: string;
  dispatch_status: number;
  error: string | null;
  workflow_run_id: number | null;
  html_url: string | null;
  status: string | null;
}

function setup(t: { after(fn: () => void): void }): World {
  const w = world();
  t.after(w.done);
  account(w);
  w.github.on('POST /app/installations/*/access_tokens', { token: 'installation-token', expires_at: new Date(NOW + 3_600_000).toISOString() });
  return w;
}

const dispatched = (runId: number) => () => Response.json({ workflow_run_id: runId, run_url: '', html_url: `https://github.com/acme/site/actions/runs/${runId}` });

test('a due schedule is dispatched as the App, with its ref and inputs, and recorded', async (t) => {
  const w = setup(t);
  const id = schedule(w, { inputs_json: '{"env":"prod"}' });
  w.github.on('POST /repos/acme/site/actions/workflows/55/dispatches', dispatched(7001));

  await runTick(w.env, NOW);

  const call = w.github.calls.find((c) => c.url.pathname.endsWith('/dispatches'))!;
  assert.equal(call.headers.get('authorization'), 'Bearer installation-token');
  assert.deepEqual(call.body, { ref: 'main', inputs: { env: 'prod' } });
  const runs = w.db.rows<RunRow>(`SELECT * FROM runs`);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].schedule_id, id);
  assert.equal(runs[0].kind, 'schedule');
  assert.equal(runs[0].workflow_run_id, 7001);
  assert.equal(runs[0].html_url, 'https://github.com/acme/site/actions/runs/7001');
  assert.equal(runs[0].status, 'queued');
  assert.equal(runs[0].error, null);
  // It moved on to its next time: 09:00 UTC after now.
  const [{ next_run_at }] = w.db.rows<{ next_run_at: number }>(`SELECT next_run_at FROM schedules WHERE id = ?`, id);
  assert.ok(next_run_at > NOW && new Date(next_run_at).getUTCHours() === 9 && new Date(next_run_at).getUTCMinutes() === 0);
});

test('two ticks at the same moment dispatch a schedule once', async (t) => {
  const w = setup(t);
  schedule(w);
  w.github.on('POST /repos/acme/site/actions/workflows/55/dispatches', dispatched(7002));

  await Promise.all([runTick(w.env, NOW), runTick(w.env, NOW)]);

  assert.equal(w.github.made('/dispatches').length, 1);
  assert.equal(w.db.rows(`SELECT * FROM runs`).length, 1);
});

test('schedules that are not due, paused, or in no account stay put', async (t) => {
  const w = setup(t);
  schedule(w, { next_run_at: NOW + 60_000 });
  schedule(w, { enabled: 0, next_run_at: null, pause_kind: 'user' });

  await runTick(w.env, NOW);

  assert.deepEqual(w.github.made('/dispatches'), []);
  assert.equal(w.db.rows(`SELECT * FROM runs`).length, 0);
});

test('a dispatch GitHub refuses is recorded with its reason, and posted to the schedule’s channel', async (t) => {
  const w = setup(t);
  const id = schedule(w);
  w.github.on('POST /repos/acme/site/actions/workflows/55/dispatches', () => Response.json({ message: "Workflow does not have 'workflow_dispatch' trigger" }, { status: 422 }));
  const { seal } = await import('../src/util.ts');
  w.db.db.prepare(`INSERT INTO destinations (id, account_id, kind, name, url_sealed, url_hint, created_by, created_at, updated_by, updated_at) VALUES (1, 100, 'slack', 'deploys', ?, 'hooks.slack.com/…', 1, 0, 1, 0)`).run(await seal('session-secret', 'https://hooks.slack.com/services/T/B/x'));
  w.db.db.prepare(`INSERT INTO schedule_notify (schedule_id, destination_id, on_failed) VALUES (?, 1, 1)`).run(id);
  const posts: string[] = [];
  w.github.on('POST https://hooks.slack.com/services/T/B/x', (c) => (posts.push((c.body as { text: string }).text), new Response('ok')));

  await runTick(w.env, NOW);

  const [run] = w.db.rows<RunRow>(`SELECT * FROM runs`);
  assert.equal(run.dispatch_status, 422);
  assert.match(run.error!, /workflow_dispatch/);
  assert.equal(run.status, null);
  assert.equal(posts.length, 1);
  assert.match(posts[0], /refused the dispatch \(422\)/);
});

test('a schedule whose account has no installation records why, without calling GitHub', async (t) => {
  const w = setup(t);
  w.db.db.prepare(`UPDATE accounts SET installation_id = NULL`).run();
  schedule(w);

  await runTick(w.env, NOW);

  assert.deepEqual(w.github.made('/dispatches'), []);
  const [run] = w.db.rows<RunRow>(`SELECT * FROM runs`);
  assert.equal(run.error, 'The App is not installed on this account');
});

test('a cron that no longer parses pauses its schedule instead of dispatching', async (t) => {
  const w = setup(t);
  const id = schedule(w, { cron: '61 * * * *' });

  await runTick(w.env, NOW);

  assert.deepEqual(w.github.made('/dispatches'), []);
  const [s] = w.db.rows<{ enabled: number; pause_kind: string; paused_reason: string; next_run_at: number | null }>(`SELECT * FROM schedules WHERE id = ?`, id);
  assert.equal(s.enabled, 0);
  assert.equal(s.pause_kind, 'invalid');
  assert.equal(s.next_run_at, null);
  assert.match(s.paused_reason, /^Paused: /);
});

test('the tenth refused dispatch in a row pauses the schedule; one that goes out starts the count again', async (t) => {
  const w = setup(t);
  const failing = schedule(w, { failure_streak: 9 });
  const recovering = schedule(w, { failure_streak: 9, workflow_id: 56 });
  w.github
    .on('POST /repos/acme/site/actions/workflows/55/dispatches', () => Response.json({ message: 'Not Found' }, { status: 404 }))
    .on('POST /repos/acme/site/actions/workflows/56/dispatches', dispatched(7003));

  await runTick(w.env, NOW);

  const row = (id: number) => w.db.rows<{ enabled: number; pause_kind: string | null; failure_streak: number; next_run_at: number | null }>(`SELECT * FROM schedules WHERE id = ?`, id)[0];
  assert.equal(row(failing).enabled, 0);
  assert.equal(row(failing).pause_kind, 'failures');
  assert.equal(row(failing).next_run_at, null);
  assert.equal(row(recovering).enabled, 1);
  assert.equal(row(recovering).failure_streak, 0);
});
