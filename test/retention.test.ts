// Deleting what Exectly no longer needs, once an hour: old runs and caches, ended sessions, people long
// gone, and accounts uninstalled for over 30 days. And nothing else.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pruneData } from '../src/retention.ts';
import { NOW, type World, account, schedule, world } from './support/harness.ts';

const DAY = 86_400_000;

function setup(t: { after(fn: () => void): void }): World {
  const w = world();
  t.after(w.done);
  return w;
}

const ids = (w: World, table: string) => w.db.rows<{ id: number }>(`SELECT id FROM ${table} ORDER BY id`).map((r) => r.id);

function runAt(w: World, scheduleId: number, dispatchedAt: number): number {
  const r = w.db.db
    .prepare(`INSERT INTO runs (schedule_id, kind, scheduled_for, dispatched_at, dispatch_status) VALUES (?, 'schedule', ?, ?, 200) RETURNING id`)
    .get(scheduleId, dispatchedAt, dispatchedAt) as { id: number };
  return r.id;
}

test('runs older than 30 days are deleted; newer ones and their schedule stay', async (t) => {
  const w = setup(t);
  account(w);
  const s = schedule(w);
  runAt(w, s, NOW - 31 * DAY);
  const recent = runAt(w, s, NOW - 29 * DAY);

  await pruneData(w.env, NOW);

  assert.deepEqual(ids(w, 'runs'), [recent]);
  assert.deepEqual(ids(w, 'schedules'), [s]);
});

test('ended sessions are deleted, and so is someone who hasn’t signed in for a year and has none left', async (t) => {
  const w = setup(t);
  const user = (id: number, lastLogin: number) => w.db.db.prepare(`INSERT INTO users (id, login, created_at, last_login_at) VALUES (?, ?, 0, ?)`).run(id, `u${id}`, lastLogin);
  const session = (id: string, userId: number, expiresAt: number) =>
    w.db.db.prepare(`INSERT INTO sessions (id, user_id, token_sealed, token_expires_at, created_at, expires_at) VALUES (?, ?, 'x', 0, 0, ?)`).run(id, userId, expiresAt);
  user(1, NOW - 400 * DAY); // gone a year, session ended: forgotten
  session('ended', 1, NOW - DAY);
  user(2, NOW - 400 * DAY); // gone a year, but still has a session: kept
  session('open', 2, NOW + DAY);
  user(3, NOW - 10 * DAY); // signed in recently: kept

  await pruneData(w.env, NOW);

  assert.deepEqual(ids(w, 'users'), [2, 3]);
  assert.deepEqual(w.db.rows(`SELECT id FROM sessions`), [{ id: 'open' }]);
});

test('cached answers from GitHub older than 30 days are deleted', async (t) => {
  const w = setup(t);
  const old = NOW - 31 * DAY;
  const fresh = NOW - DAY;
  for (const [n, at] of [[1, old], [2, fresh]]) {
    w.db.db.prepare(`INSERT INTO workflow_cache (repo_id, path, sha, dispatchable, cached_at) VALUES (10, ?, 'sha', 1, ?)`).run(`w${n}.yml`, at);
    w.db.db.prepare(`INSERT INTO workflow_jobs (repo_id, path, ref, jobs_json, cached_at) VALUES (10, ?, 'main', '[]', ?)`).run(`w${n}.yml`, at);
    w.db.db.prepare(`INSERT INTO run_jobs (run_id, attempt, repo_id, flow_json, cached_at) VALUES (?, 1, 10, '{}', ?)`).run(n, at);
  }

  await pruneData(w.env, NOW);

  assert.deepEqual(w.db.rows(`SELECT path FROM workflow_cache`), [{ path: 'w2.yml' }]);
  assert.deepEqual(w.db.rows(`SELECT path FROM workflow_jobs`), [{ path: 'w2.yml' }]);
  assert.deepEqual(w.db.rows(`SELECT run_id FROM run_jobs`), [{ run_id: 2 }]);
});

test('an account uninstalled over 30 days ago is deleted with everything in it; others are left alone', async (t) => {
  const w = setup(t);
  account(w, 100, 'gone', 900);
  account(w, 101, 'recent', 901);
  account(w, 102, 'installed', 902);
  w.db.db.prepare(`UPDATE accounts SET installation_id = NULL, uninstalled_at = ? WHERE id = 100`).run(NOW - 31 * DAY);
  w.db.db.prepare(`UPDATE accounts SET installation_id = NULL, uninstalled_at = ? WHERE id = 101`).run(NOW - 10 * DAY);

  // Each account gets a schedule with a run, a channel it posts to, and a chain with a run and a step.
  const made: Record<number, { schedule: number; run: number; destination: number; chain: number; chainRun: number }> = {};
  for (const accountId of [100, 101, 102]) {
    const s = schedule(w, { account_id: accountId, enabled: 0, next_run_at: null });
    const run = runAt(w, s, NOW - DAY);
    const destination = (
      w.db.db
        .prepare(`INSERT INTO destinations (account_id, kind, name, url_sealed, url_hint, created_by, created_at, updated_by, updated_at) VALUES (?, 'slack', 'x', 'x', 'x', 1, 0, 1, 0) RETURNING id`)
        .get(accountId) as { id: number }
    ).id;
    w.db.db.prepare(`INSERT INTO schedule_notify (schedule_id, destination_id, on_failed) VALUES (?, ?, 1)`).run(s, destination);
    const chain = (
      w.db.db
        .prepare(`INSERT INTO chains (account_id, name, steps_json, trigger_repo_id, trigger_workflow_id, trigger_branch, created_by, created_at, updated_at) VALUES (?, 'c', '[]', 10, 55, 'main', 1, 0, 0) RETURNING id`)
        .get(accountId) as { id: number }
    ).id;
    w.db.db.prepare(`INSERT INTO chain_notify (chain_id, destination_id, on_failed) VALUES (?, ?, 1)`).run(chain, destination);
    const chainRun = (
      w.db.db.prepare(`INSERT INTO chain_runs (chain_id, kind, started_at, steps_json, status) VALUES (?, 'manual', ?, '[]', 'succeeded') RETURNING id`).get(chain, NOW - DAY) as { id: number }
    ).id;
    w.db.db.prepare(`INSERT INTO chain_steps (run_id, step, dispatched_at) VALUES (?, 0, 0)`).run(chainRun);
    made[accountId] = { schedule: s, run, destination, chain, chainRun };
  }

  await pruneData(w.env, NOW);

  const kept = [made[101], made[102]];
  assert.deepEqual(ids(w, 'accounts'), [101, 102]);
  assert.deepEqual(ids(w, 'schedules'), kept.map((m) => m.schedule));
  assert.deepEqual(ids(w, 'runs'), kept.map((m) => m.run));
  assert.deepEqual(ids(w, 'destinations'), kept.map((m) => m.destination));
  assert.deepEqual(w.db.rows<{ schedule_id: number }>(`SELECT schedule_id FROM schedule_notify ORDER BY schedule_id`).map((r) => r.schedule_id), kept.map((m) => m.schedule));
  assert.deepEqual(ids(w, 'chains'), kept.map((m) => m.chain));
  assert.deepEqual(w.db.rows<{ chain_id: number }>(`SELECT chain_id FROM chain_notify ORDER BY chain_id`).map((r) => r.chain_id), kept.map((m) => m.chain));
  assert.deepEqual(ids(w, 'chain_runs'), kept.map((m) => m.chainRun));
  assert.equal(w.db.rows(`SELECT * FROM chain_steps`).length, 2);
});

test('an account reinstalled after being away long enough to be deleted is kept', async (t) => {
  const w = setup(t);
  account(w);
  // Reinstalled: it has an installation again, even if an old uninstall date were still on it.
  w.db.db.prepare(`UPDATE accounts SET uninstalled_at = ?`).run(NOW - 60 * DAY);
  const s = schedule(w);

  await pruneData(w.env, NOW);

  assert.deepEqual(ids(w, 'accounts'), [100]);
  assert.deepEqual(ids(w, 'schedules'), [s]);
});

test('with nothing old, nothing is deleted', async (t) => {
  const w = setup(t);
  account(w);
  const s = schedule(w);
  const run = runAt(w, s, NOW - DAY);
  w.db.db.prepare(`INSERT INTO users (id, login, created_at, last_login_at) VALUES (1, 'pat', 0, ?)`).run(NOW);

  await pruneData(w.env, NOW);

  assert.deepEqual([ids(w, 'accounts'), ids(w, 'schedules'), ids(w, 'runs'), ids(w, 'users')], [[100], [s], [run], [1]]);
});

test('a run started by hand whose end GitHub never told is forgotten after a week', async (t) => {
  const w = world();
  t.after(w.done);
  const add = (id: number, days: number) => w.db.db.prepare(`INSERT INTO runs_by_hand (workflow_run_id, repo_id, workflow_id, started_by, started_at) VALUES (?, 1, 1, 'x', ?)`).run(id, NOW - days * 86_400_000);
  add(1, 8);
  add(2, 6);
  await pruneData(w.env, NOW);
  assert.deepEqual(w.db.rows(`SELECT workflow_run_id FROM runs_by_hand`), [{ workflow_run_id: 2 }]);
});

test('what a run was sent with is kept as long as runs are', async (t) => {
  const w = world();
  t.after(w.done);
  const add = (id: number, days: number) => w.db.db.prepare(`INSERT INTO started_here (workflow_run_id, inputs_json, started_at) VALUES (?, '{}', ?)`).run(id, NOW - days * 86_400_000);
  add(1, 31);
  add(2, 29);
  await pruneData(w.env, NOW);
  assert.deepEqual(w.db.rows(`SELECT workflow_run_id FROM started_here`), [{ workflow_run_id: 2 }]);
});
