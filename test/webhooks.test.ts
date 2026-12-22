// GitHub's webhooks: only signed deliveries count; installs pause and resume schedules; finished runs
// update Exectly's own and post to their channels once.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seal } from '../src/util.ts';
import { NOW, type World, account, schedule, world } from './support/harness.ts';

function setup(t: { after(fn: () => void): void }): World {
  const w = world();
  t.after(w.done);
  account(w);
  return w;
}

const installation = (action: string, id = 900) => ({
  action,
  installation: { id, account: { id: 100, login: 'acme', type: 'Organization', avatar_url: 'https://avatars.githubusercontent.com/u/100' } },
});

interface ScheduleState {
  enabled: number;
  next_run_at: number | null;
  pause_kind: string | null;
}
const state = (w: World, id: number) => w.db.rows<ScheduleState>(`SELECT enabled, next_run_at, pause_kind FROM schedules WHERE id = ?`, id)[0];

test('a delivery without the right signature is refused, and changes nothing', async (t) => {
  const w = setup(t);
  const id = schedule(w);
  for (const sig of ['', 'sha256=00', 'sha1=abc']) {
    const res = await w.webhook('installation', installation('deleted'), sig);
    assert.equal(res.status, 401);
  }
  assert.equal(state(w, id).enabled, 1);
});

test('uninstalling pauses the account’s schedules; installing again resumes them', async (t) => {
  const w = setup(t);
  const id = schedule(w, { next_run_at: NOW + 60_000 });
  const mine = schedule(w, { enabled: 0, next_run_at: null, pause_kind: 'user' });

  assert.equal((await w.webhook('installation', installation('deleted'))).status, 200);
  assert.deepEqual(state(w, id), { enabled: 0, next_run_at: null, pause_kind: 'uninstalled' });
  const [acct] = w.db.rows<{ installation_id: number | null; uninstalled_at: number | null }>(`SELECT installation_id, uninstalled_at FROM accounts`);
  assert.equal(acct.installation_id, null);
  assert.ok(acct.uninstalled_at);

  // A new installation id: the account and its schedules stay.
  await w.webhook('installation', installation('created', 901));
  const back = state(w, id);
  assert.equal(back.enabled, 1);
  assert.equal(back.pause_kind, null);
  assert.ok(back.next_run_at! > NOW);
  assert.deepEqual(w.db.rows(`SELECT installation_id, uninstalled_at FROM accounts`), [{ installation_id: 901, uninstalled_at: null }]);
  // One paused by its owner stays paused.
  assert.equal(state(w, mine).pause_kind, 'user');
  assert.ok(w.alarms.length, 'the clock is pointed at the resumed schedule');
});

test('a late "deleted" for an old installation does not pause the new one', async (t) => {
  const w = setup(t);
  w.db.db.prepare(`UPDATE accounts SET installation_id = 901`).run();
  const id = schedule(w);
  await w.webhook('installation', installation('deleted', 900));
  assert.equal(state(w, id).enabled, 1);
  assert.deepEqual(w.db.rows(`SELECT installation_id FROM accounts`), [{ installation_id: 901 }]);
});

test('suspending pauses, and unsuspending resumes', async (t) => {
  const w = setup(t);
  const id = schedule(w);
  await w.webhook('installation', installation('suspend'));
  assert.equal(state(w, id).pause_kind, 'suspended');
  await w.webhook('installation', installation('unsuspend'));
  assert.equal(state(w, id).enabled, 1);
});

test('an installation change makes every session ask GitHub again what it can see', async (t) => {
  const w = setup(t);
  w.db.db.prepare(`INSERT INTO users (id, login, created_at, last_login_at) VALUES (1, 'pat', 0, 0)`).run();
  w.db.db.prepare(`INSERT INTO sessions (id, user_id, token_sealed, token_expires_at, access_json, access_checked_at, created_at, expires_at) VALUES ('s', 1, 'x', 0, '{}', ?, 0, ?)`).run(NOW, NOW + 1e9);
  await w.webhook('installation_repositories', { action: 'added', installation: installation('').installation });
  assert.deepEqual(w.db.rows(`SELECT access_checked_at FROM sessions`), [{ access_checked_at: null }]);
});

const workflowRun = (action: string, run: Record<string, unknown>) => ({
  action,
  repository: { id: 10, full_name: 'acme/site', owner: { id: 100 } },
  workflow_run: {
    id: 7001,
    name: 'Deploy',
    display_title: 'Deploy',
    run_number: 12,
    run_attempt: 1,
    workflow_id: 55,
    path: '.github/workflows/deploy.yml',
    event: 'workflow_dispatch',
    head_branch: 'main',
    status: 'in_progress',
    conclusion: null,
    html_url: 'https://github.com/acme/site/actions/runs/7001',
    created_at: new Date(NOW).toISOString(),
    run_started_at: new Date(NOW).toISOString(),
    updated_at: new Date(NOW + 90_000).toISOString(),
    actor: { login: 'exectly-at[bot]' },
    triggering_actor: { login: 'exectly-at[bot]' },
    ...run,
  },
});

test('a finished run updates Exectly’s record, tells open tabs, and posts to the channel once', async (t) => {
  const w = setup(t);
  const id = schedule(w);
  w.db.db.prepare(`INSERT INTO runs (schedule_id, kind, scheduled_for, dispatched_at, dispatch_status, workflow_run_id, status) VALUES (?, 'schedule', ?, ?, 200, 7001, 'queued')`).run(id, NOW, NOW);
  w.db.db.prepare(`INSERT INTO destinations (id, account_id, kind, name, url_sealed, url_hint, created_by, created_at, updated_by, updated_at) VALUES (1, 100, 'slack', 'deploys', ?, '', 1, 0, 1, 0)`).run(await seal('session-secret', 'https://hooks.slack.com/services/T/B/x'));
  w.db.db.prepare(`INSERT INTO schedule_notify (schedule_id, destination_id, on_started, on_succeeded, on_failed) VALUES (?, 1, 1, 1, 1)`).run(id);
  const posts: string[] = [];
  w.github.on('POST https://hooks.slack.com/services/T/B/x', (c) => (posts.push((c.body as { text: string }).text), new Response('ok')));

  const done = workflowRun('completed', { status: 'completed', conclusion: 'failure' });
  await w.webhook('workflow_run', done);
  await w.webhook('workflow_run', done); // GitHub delivers some events twice

  const [run] = w.db.rows<{ status: string; conclusion: string; started_at: number; completed_at: number }>(`SELECT status, conclusion, started_at, completed_at FROM runs`);
  assert.equal(run.status, 'completed');
  assert.equal(run.conclusion, 'failure');
  assert.equal(run.completed_at - run.started_at, 90_000);
  assert.equal(posts.length, 2, 'started, then failed: each once');
  assert.match(posts[0], /started at \d\d:\d\d\n/);
  assert.match(posts[1], /fail/i);
  assert.equal(w.pushed.length, 2);
  assert.equal(w.pushed[0][0], '100');
  assert.equal((w.pushed[0][1] as { run: { id: number } }).run.id, 7001);
});

test('a run Exectly didn’t dispatch changes no record', async (t) => {
  const w = setup(t);
  schedule(w);
  const res = await w.webhook('workflow_run', workflowRun('completed', { id: 9999, status: 'completed', conclusion: 'success' }));
  assert.equal(res.status, 200);
  assert.equal(w.db.rows(`SELECT * FROM runs`).length, 0);
});
