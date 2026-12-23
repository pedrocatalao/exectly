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
  assert.equal(w.db.rows(`SELECT * FROM pending_runs`).length, 0);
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

test('GitHub being down, slow or rate-limited does not count toward the pause; a refusal still does', async (t) => {
  const w = setup(t);
  const down = schedule(w, { failure_streak: 9 });
  const limited = schedule(w, { failure_streak: 9, workflow_id: 56 });
  const unreachable = schedule(w, { failure_streak: 9, workflow_id: 57 });
  const refused = schedule(w, { failure_streak: 9, workflow_id: 58 });
  w.github
    .on('POST /repos/acme/site/actions/workflows/55/dispatches', () => Response.json({ message: 'Server Error' }, { status: 503 }))
    .on('POST /repos/acme/site/actions/workflows/56/dispatches', () => Response.json({ message: 'You have exceeded a secondary rate limit.' }, { status: 403 }))
    .on('POST /repos/acme/site/actions/workflows/57/dispatches', () => {
      throw new TypeError('Network connection lost.');
    })
    .on('POST /repos/acme/site/actions/workflows/58/dispatches', () => Response.json({ message: 'Resource not accessible by integration' }, { status: 403 }));

  await runTick(w.env, NOW);

  const row = (id: number) => w.db.rows<{ enabled: number; failure_streak: number; pause_kind: string | null }>(`SELECT enabled, failure_streak, pause_kind FROM schedules WHERE id = ?`, id)[0];
  for (const id of [down, limited, unreachable]) assert.deepEqual(row(id), { enabled: 1, failure_streak: 9, pause_kind: null });
  assert.deepEqual(row(refused), { enabled: 0, failure_streak: 10, pause_kind: 'failures' });
  // The refusal is recorded. The others may still go out, so they stay pending, with GitHub's answer.
  assert.deepEqual(w.db.rows(`SELECT schedule_id, dispatch_status, transient FROM runs`), [{ schedule_id: refused, dispatch_status: 403, transient: 0 }]);
  assert.deepEqual(w.db.rows(`SELECT schedule_id, last_status FROM pending_runs ORDER BY schedule_id`), [
    { schedule_id: down, last_status: 503 },
    { schedule_id: limited, last_status: 403 },
    { schedule_id: unreachable, last_status: 0 },
  ]);
});

test('an installation token GitHub can’t give right now does not count toward the pause', async (t) => {
  const w = setup(t);
  // Its own installation: tokens are cached per installation for the whole file.
  account(w, 101, 'other', 901);
  const id = schedule(w, { account_id: 101, failure_streak: 9 });
  w.github.on('POST /app/installations/901/access_tokens', () => Response.json({ message: 'Bad Gateway' }, { status: 502 }));

  await runTick(w.env, NOW);

  assert.deepEqual(w.db.rows(`SELECT enabled, failure_streak FROM schedules WHERE id = ?`, id), [{ enabled: 1, failure_streak: 9 }]);
  assert.deepEqual(w.db.rows(`SELECT last_status, last_error FROM pending_runs`), [{ last_status: 502, last_error: 'Could not get an installation token: Bad Gateway' }]);
  assert.equal(w.db.rows(`SELECT * FROM runs`).length, 0);
});

test('each account with something due gets a turn before any account gets a second', async (t) => {
  const w = setup(t);
  account(w, 101, 'beta', 901);
  account(w, 102, 'gamma', 902);
  // acme has 25 schedules due, all earlier than the other two accounts' one each.
  for (let i = 0; i < 25; i++) schedule(w, { workflow_id: 1000 + i, next_run_at: NOW - 60_000 + i });
  const beta = schedule(w, { account_id: 101, owner: 'beta', next_run_at: NOW - 1000 });
  const gamma = schedule(w, { account_id: 102, owner: 'gamma', next_run_at: NOW - 500 });
  let n = 8000;
  w.github.on('POST /repos/*/site/actions/workflows/*/dispatches', () => Response.json({ workflow_run_id: n++, run_url: '', html_url: '' }));

  await runTick(w.env, NOW);

  const sent = w.db.rows<{ schedule_id: number }>(`SELECT schedule_id FROM runs`).map((r) => r.schedule_id);
  assert.equal(sent.length, 20);
  assert.ok(sent.includes(beta) && sent.includes(gamma));
  // acme's 18 that went are its earliest; the rest wait for the next tick.
  const acmeSent = w.db.rows<{ workflow_id: number }>(`SELECT s.workflow_id FROM runs r JOIN schedules s ON s.id = r.schedule_id WHERE s.account_id = 100 ORDER BY s.workflow_id`);
  assert.deepEqual(acmeSent.map((r) => r.workflow_id), Array.from({ length: 18 }, (_, i) => 1000 + i));
});
