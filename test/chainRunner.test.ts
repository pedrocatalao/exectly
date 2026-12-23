// Running chains: a finished trigger starts its chain, each step goes out as the one before it finishes,
// and the run ends the way its steps did. Also what happens when webhooks come twice, late or never.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type ChainRow, cancelChainRun, onRunFinished, onStepRun, pruneChainRuns, startChain, tickChains } from '../src/chainRunner.ts';
import type { GhRun } from '../src/live.ts';
import { seal } from '../src/util.ts';
import { NOW, type World, account, world } from './support/harness.ts';

const MIN = 60_000;

function setup(t: { after(fn: () => void): void }): World {
  const w = world();
  t.after(w.done);
  account(w);
  w.github.on('POST /app/installations/*/access_tokens', { token: 'installation-token', expires_at: new Date(NOW + 3_600_000).toISOString() });
  return w;
}

const step = (workflow_id: number, parent: number | null, when: 'success' | 'failure' | 'always', extra: Record<string, unknown> = {}) => ({
  repo_id: 10,
  owner: 'acme',
  repo: 'site',
  workflow_id,
  workflow_path: `.github/workflows/w${workflow_id}.yml`,
  workflow_name: `W${workflow_id}`,
  ref: 'main',
  inputs: {},
  parent,
  when,
  ...extra,
});

/**
 * Build (55) is the trigger. When it succeeds, Deploy (56) runs on the release branch with its inputs; when
 * it fails, Alert (57) runs. After Deploy, either way, Smoke test (58) runs.
 */
const STEPS = [
  step(55, null, 'success'),
  step(56, 0, 'success', { ref: 'release', inputs: { env: 'prod' } }),
  step(57, 0, 'failure'),
  step(58, 1, 'always'),
];

function chain(w: World, fields: Record<string, number | string> = {}): ChainRow {
  const row = {
    account_id: 100,
    name: 'Release',
    steps_json: JSON.stringify(STEPS),
    trigger_repo_id: 10,
    trigger_workflow_id: 55,
    trigger_branch: 'main',
    trigger_outside: 0,
    created_by: 1,
    created_at: NOW,
    updated_at: NOW,
    ...fields,
  };
  const cols = Object.keys(row);
  return w.db.db
    .prepare(`INSERT INTO chains (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING *`)
    .get(...Object.values(row)) as unknown as ChainRow;
}

const run = (id: number, workflow_id: number, status: string, conclusion: string | null, extra: Partial<GhRun> = {}): GhRun => ({
  id,
  workflow_id,
  name: `W${workflow_id}`,
  display_title: `W${workflow_id}`,
  event: 'push',
  status,
  conclusion,
  head_branch: 'main',
  html_url: `https://github.com/acme/site/actions/runs/${id}`,
  run_number: 1,
  run_attempt: 1,
  created_at: new Date(NOW).toISOString(),
  run_started_at: new Date(NOW).toISOString(),
  updated_at: new Date(NOW + MIN).toISOString(),
  head_repository: { id: 10 },
  ...extra,
});

/** GitHub takes a dispatch of `workflowId` and says it started run `runId`. */
const takes = (w: World, workflowId: number, runId: number) =>
  w.github.on(`POST /repos/acme/site/actions/workflows/${workflowId}/dispatches`, () =>
    Response.json({ workflow_run_id: runId, run_url: '', html_url: `https://github.com/acme/site/actions/runs/${runId}` }),
  );

const dispatchedTo = (w: World) => w.github.made('/dispatches').map((p) => Number(p.split('/')[6]));
const runs = (w: World) => w.db.rows<{ status: string; error: string | null }>(`SELECT status, error FROM chain_runs ORDER BY id`);
const steps = (w: World) =>
  w.db.rows<{ step: number; triggered: number; workflow_run_id: number | null; status: string | null; conclusion: string | null; error: string | null }>(
    `SELECT step, triggered, workflow_run_id, status, conclusion, error FROM chain_steps ORDER BY step`,
  );

test('a trigger that succeeds starts its chain: each next step goes out as the App, and the run ends succeeded', async (t) => {
  const w = setup(t);
  chain(w);
  takes(w, 56, 6001);
  takes(w, 58, 6002);

  await onRunFinished(w.env, 10, run(5001, 55, 'completed', 'success'));

  // Deploy went out on its branch, with its inputs, as the App.
  const call = w.github.calls.find((c) => c.url.pathname.endsWith('/56/dispatches'))!;
  assert.equal(call.headers.get('authorization'), 'Bearer installation-token');
  assert.deepEqual(call.body, { ref: 'release', inputs: { env: 'prod' } });
  assert.deepEqual(steps(w), [
    { step: 0, triggered: 1, workflow_run_id: 5001, status: 'completed', conclusion: 'success', error: null },
    { step: 1, triggered: 0, workflow_run_id: 6001, status: 'queued', conclusion: null, error: null },
  ]);
  assert.deepEqual(runs(w), [{ status: 'running', error: null }]);

  // Deploy finishes: Smoke test goes out.
  assert.equal(await onStepRun(w.env, run(6001, 56, 'completed', 'success'), true), true);
  assert.deepEqual(dispatchedTo(w), [56, 58]);

  // Smoke test finishes: nothing follows it, and every step succeeded.
  await onStepRun(w.env, run(6002, 58, 'completed', 'success'), true);
  assert.deepEqual(runs(w), [{ status: 'succeeded', error: null }]);
  assert.deepEqual(dispatchedTo(w), [56, 58]);
});

test('a trigger that fails runs its on-failure step, and the run ends failed', async (t) => {
  const w = setup(t);
  chain(w);
  takes(w, 57, 6003);

  await onRunFinished(w.env, 10, run(5002, 55, 'completed', 'failure'));
  await onStepRun(w.env, run(6003, 57, 'completed', 'success'), true);

  assert.deepEqual(dispatchedTo(w), [57]);
  assert.deepEqual(runs(w), [{ status: 'failed', error: null }]);
});

test('a result that leads nowhere, a run on another branch, and a run not yet finished start nothing', async (t) => {
  const w = setup(t);
  chain(w);

  await onRunFinished(w.env, 10, run(5003, 55, 'completed', 'cancelled'));
  await onRunFinished(w.env, 10, run(5004, 55, 'completed', 'success', { head_branch: 'feature' }));
  await onRunFinished(w.env, 10, run(5005, 55, 'in_progress', null));

  assert.deepEqual(runs(w), []);
  assert.deepEqual(w.github.made('/dispatches'), []);
});

test('a second delivery of the same finished run starts the chain once; a re-run while it’s going is skipped', async (t) => {
  const w = setup(t);
  chain(w);
  takes(w, 56, 6004);

  await onRunFinished(w.env, 10, run(5006, 55, 'completed', 'success'));
  await onRunFinished(w.env, 10, run(5006, 55, 'completed', 'success'));
  await onRunFinished(w.env, 10, run(5006, 55, 'completed', 'success', { run_attempt: 2 }));

  assert.deepEqual(dispatchedTo(w), [56]);
  assert.deepEqual(runs(w), [
    { status: 'running', error: null },
    { status: 'skipped', error: 'Its previous run was still going' },
  ]);
});

test('a run of code from another repo (a fork’s pull request) starts the chain only if the chain allows it', async (t) => {
  const w = setup(t);
  const strict = chain(w);
  chain(w, { name: 'Open', trigger_outside: 1 });
  takes(w, 56, 6005);

  await onRunFinished(w.env, 10, run(5007, 55, 'completed', 'success', { head_repository: { id: 999 } }));

  const started = w.db.rows<{ chain_id: number }>(`SELECT chain_id FROM chain_runs`);
  assert.equal(started.length, 1);
  assert.notEqual(started[0].chain_id, strict.id);
});

test('a step GitHub refuses ends the run as failed, saying which step and why', async (t) => {
  const w = setup(t);
  chain(w);
  w.github.on('POST /repos/acme/site/actions/workflows/56/dispatches', () => Response.json({ message: 'Not Found' }, { status: 404 }));

  await onRunFinished(w.env, 10, run(5008, 55, 'completed', 'success'));

  assert.deepEqual(runs(w), [{ status: 'failed', error: 'Step 2: Not Found' }]);
  assert.equal(steps(w)[1].error, 'Not Found');
});

test('a step whose run is cancelled on GitHub ends the run as cancelled', async (t) => {
  const w = setup(t);
  chain(w);
  takes(w, 56, 6006);

  await onRunFinished(w.env, 10, run(5009, 55, 'completed', 'success'));
  await onStepRun(w.env, run(6006, 56, 'completed', 'cancelled'), true);

  assert.deepEqual(runs(w), [{ status: 'cancelled', error: null }]);
  assert.deepEqual(dispatchedTo(w), [56]);
});

test('a step’s webhook that comes twice moves the run on once; a run no chain started isn’t claimed', async (t) => {
  const w = setup(t);
  chain(w);
  takes(w, 56, 6007);
  takes(w, 58, 6008);

  await onRunFinished(w.env, 10, run(5010, 55, 'completed', 'success'));
  assert.equal(await onStepRun(w.env, run(6007, 56, 'completed', 'success'), true), true);
  assert.equal(await onStepRun(w.env, run(6007, 56, 'completed', 'success'), true), true);

  assert.deepEqual(dispatchedTo(w), [56, 58]);
  assert.equal(await onStepRun(w.env, run(4242, 99, 'completed', 'success'), true), false);
});

test('Start chain dispatches the trigger itself, and does nothing while the chain is running', async (t) => {
  const w = setup(t);
  const a = chain(w);
  takes(w, 55, 6009);

  const id = await startChain(w.env, a, 'pat', {});
  assert.ok(id);
  assert.equal(await startChain(w.env, a, 'pat', {}), null);

  assert.deepEqual(dispatchedTo(w), [55]);
  assert.deepEqual(w.db.rows(`SELECT kind, started_by, status FROM chain_runs`), [{ kind: 'manual', started_by: 'pat', status: 'running' }]);
  assert.deepEqual(steps(w), [{ step: 0, triggered: 0, workflow_run_id: 6009, status: 'queued', conclusion: null, error: null }]);
});

test('a cancelled run starts nothing more when its running step finishes', async (t) => {
  const w = setup(t);
  const a = chain(w);
  takes(w, 56, 6010);

  await onRunFinished(w.env, 10, run(5011, 55, 'completed', 'success'));
  assert.equal(await cancelChainRun(w.env, a.id, 'pat'), true);
  await onStepRun(w.env, run(6010, 56, 'completed', 'success'), true);

  assert.deepEqual(runs(w), [{ status: 'cancelled', error: 'Cancelled by pat' }]);
  assert.deepEqual(dispatchedTo(w), [56]);
  assert.equal(await cancelChainRun(w.env, a.id, 'pat'), false);
});

test('a step that went quiet is asked about after 10 minutes, and its result moves the run on', async (t) => {
  const w = setup(t);
  chain(w);
  takes(w, 56, 6011);
  takes(w, 58, 6012);
  await onRunFinished(w.env, 10, run(5012, 55, 'completed', 'success'));
  w.github.on('GET /repos/acme/site/actions/runs/6011', run(6011, 56, 'completed', 'success'));

  await tickChains(w.env, NOW + 5 * MIN);
  assert.deepEqual(w.github.made('/actions/runs/'), []); // too soon to ask

  await tickChains(w.env, NOW + 11 * MIN);
  assert.deepEqual(w.github.made('/actions/runs/'), ['GET /repos/acme/site/actions/runs/6011']);
  assert.deepEqual(dispatchedTo(w), [56, 58]);
});

test('a step whose run is gone from GitHub ends the run as failed', async (t) => {
  const w = setup(t);
  chain(w);
  takes(w, 56, 6013);
  await onRunFinished(w.env, 10, run(5013, 55, 'completed', 'success'));
  w.github.on('GET /repos/acme/site/actions/runs/6013', () => Response.json({ message: 'Not Found' }, { status: 404 }));

  await tickChains(w.env, NOW + 11 * MIN);

  assert.deepEqual(runs(w), [{ status: 'failed', error: 'Step 2: its run is gone from GitHub' }]);
});

test('a step GitHub can’t answer about right now is asked again later, and the run keeps going', async (t) => {
  const w = setup(t);
  chain(w);
  takes(w, 56, 6014);
  await onRunFinished(w.env, 10, run(5014, 55, 'completed', 'success'));
  w.github.on('GET /repos/acme/site/actions/runs/6014', () => Response.json({ message: 'Server Error' }, { status: 502 }));

  await tickChains(w.env, NOW + 11 * MIN);
  await tickChains(w.env, NOW + 13 * MIN); // asked again only 5 minutes later
  await tickChains(w.env, NOW + 17 * MIN);

  assert.deepEqual(runs(w), [{ status: 'running', error: null }]);
  assert.equal(w.github.made('/actions/runs/6014').length, 2);
});

test('a step written but never dispatched is given up after 5 minutes, and a run going for 3 days is ended', async (t) => {
  const w = setup(t);
  const a = chain(w);
  const runRow = (startedAt: number) =>
    w.db.db.prepare(`INSERT INTO chain_runs (chain_id, kind, started_at, steps_json, status) VALUES (?, 'manual', ?, ?, 'running') RETURNING id`).get(a.id, startedAt, a.steps_json) as { id: number };
  // The Worker stopped between writing the step and dispatching it.
  const lost = runRow(NOW);
  w.db.db.prepare(`INSERT INTO chain_steps (run_id, step, dispatched_at) VALUES (?, 0, ?)`).run(lost.id, NOW);
  runRow(NOW - 3 * 86_400_000 - MIN); // going for over 3 days

  await tickChains(w.env, NOW + 4 * MIN);
  assert.deepEqual(runs(w), [
    { status: 'running', error: null },
    { status: 'failed', error: 'Gave up: still running after 3 days' },
  ]);

  await tickChains(w.env, NOW + 6 * MIN);
  assert.deepEqual(runs(w)[0], { status: 'failed', error: 'Step 1: Exectly stopped before it could start it' });
});

test('a chain whose account has no installation fails its run instead of calling GitHub', async (t) => {
  const w = setup(t);
  const a = chain(w);
  w.db.db.prepare(`UPDATE accounts SET installation_id = NULL`).run();

  await startChain(w.env, a, 'pat', {});

  assert.deepEqual(runs(w), [{ status: 'failed', error: 'The trigger: The App is not installed on this account' }]);
  assert.deepEqual(w.github.made('/dispatches'), []);
});

test('old finished chain runs are deleted, with their steps; a running one is kept however old', async (t) => {
  const w = setup(t);
  const a = chain(w);
  const insert = (startedAt: number, status: string) =>
    (w.db.db.prepare(`INSERT INTO chain_runs (chain_id, kind, started_at, steps_json, status) VALUES (?, 'manual', ?, '[]', ?) RETURNING id`).get(a.id, startedAt, status) as { id: number }).id;
  const oldDone = insert(NOW - 40 * 86_400_000, 'succeeded');
  w.db.db.prepare(`INSERT INTO chain_steps (run_id, step, dispatched_at) VALUES (?, 0, 0)`).run(oldDone);
  const oldRunning = insert(NOW - 40 * 86_400_000, 'running');
  const recent = insert(NOW - 86_400_000, 'failed');

  await pruneChainRuns(w.env, NOW - 30 * 86_400_000);

  assert.deepEqual(w.db.rows<{ id: number }>(`SELECT id FROM chain_runs ORDER BY id`).map((r) => r.id), [oldRunning, recent]);
  assert.deepEqual(w.db.rows(`SELECT * FROM chain_steps`), []);
});

test('a finished run reaching the webhook starts its chain', async (t) => {
  const w = setup(t);
  chain(w);
  takes(w, 56, 6015);

  const res = await w.webhook('workflow_run', {
    action: 'completed',
    repository: { id: 10, full_name: 'acme/site', owner: { id: 100 } },
    workflow_run: { ...run(5015, 55, 'completed', 'success'), path: '.github/workflows/w55.yml' },
  });

  assert.equal(res.status, 200);
  assert.deepEqual(dispatchedTo(w), [56]);
});

/** A Slack channel the chain posts to, for these events; returns the first line of each message, as they come. */
async function channel(w: World, chainId: number, on: { started?: number; succeeded?: number; failed?: number }): Promise<string[]> {
  w.db.db
    .prepare(`INSERT INTO destinations (id, account_id, kind, name, url_sealed, url_hint, created_by, created_at, updated_by, updated_at) VALUES (1, 100, 'slack', 'deploys', ?, '', 1, 0, 1, 0)`)
    .run(await seal('session-secret', 'https://hooks.slack.com/services/T/B/x'));
  w.db.db.prepare(`INSERT INTO chain_notify (chain_id, destination_id, on_started, on_succeeded, on_failed) VALUES (?, 1, ?, ?, ?)`).run(chainId, on.started ?? 0, on.succeeded ?? 0, on.failed ?? 0);
  const posts: string[] = [];
  w.github.on('POST https://hooks.slack.com/services/T/B/x', (c) => (posts.push((c.body as { text: string }).text), new Response('ok')));
  return posts;
}
const first = (posts: string[]) => posts.map((p) => p.split('\n')[0]);

test('each step’s run is posted once, never the trigger’s', async (t) => {
  const w = setup(t);
  const posts = await channel(w, chain(w).id, { started: 1, succeeded: 1, failed: 1 });
  takes(w, 56, 6101);
  takes(w, 58, 6102);

  await onRunFinished(w.env, 10, run(5101, 55, 'completed', 'success'));
  assert.deepEqual(posts, []);
  await onStepRun(w.env, run(6101, 56, 'in_progress', null), false);
  await onStepRun(w.env, run(6101, 56, 'in_progress', null), false); // delivered twice
  await onStepRun(w.env, run(6101, 56, 'completed', 'failure'), true);
  await onStepRun(w.env, run(6101, 56, 'completed', 'failure'), true);
  await onStepRun(w.env, run(6102, 58, 'completed', 'success'), true); // its in_progress never came

  assert.deepEqual(first(posts), [
    '▶️ *W56* started after *W55* succeeded',
    '❌ *W56* failed, *W58* runs next',
    '▶️ *W58* started after *W56* failed',
    '✅ *W58* succeeded, after *W56* failed',
  ]);
  assert.match(posts[1], /\nacme\/site · #1 · main · ran 1m 0s · <https:\/\/github.com\/acme\/site\/actions\/runs\/6101\|Open run on GitHub>$/);
});

test('a channel gets only the events ticked for it, and a cancelled step posts nothing', async (t) => {
  const w = setup(t);
  const posts = await channel(w, chain(w).id, { failed: 1 });
  takes(w, 56, 6111);
  takes(w, 57, 6112);
  takes(w, 58, 6113);

  await onRunFinished(w.env, 10, run(5111, 55, 'completed', 'failure'));
  await onStepRun(w.env, run(6112, 57, 'completed', 'success'), true); // ran after a failure, but went well
  await onRunFinished(w.env, 10, run(5112, 55, 'completed', 'success'));
  await onStepRun(w.env, run(6111, 56, 'completed', 'cancelled'), true);
  assert.deepEqual(posts, []);

  takes(w, 56, 6114);
  await onRunFinished(w.env, 10, run(5113, 55, 'completed', 'success'));
  await onStepRun(w.env, run(6114, 56, 'completed', 'success'), true);
  await onStepRun(w.env, run(6113, 58, 'completed', 'failure'), true);
  assert.deepEqual(first(posts), ['❌ *W58* failed, nothing runs after it']);
});

test('Start chain’s trigger is not posted, whether it fails or can’t start', async (t) => {
  const w = setup(t);
  const a = chain(w, { steps_json: JSON.stringify(STEPS.slice(0, 2)) });
  const posts = await channel(w, a.id, { started: 1, succeeded: 1, failed: 1 });
  takes(w, 55, 6121);
  await startChain(w.env, a, 'pat', {});
  await onStepRun(w.env, run(6121, 55, 'completed', 'failure'), true);
  w.github.on('POST /repos/acme/site/actions/workflows/55/dispatches', () => Response.json({ message: 'No ref' }, { status: 422 }));
  await startChain(w.env, a, 'pat', {});
  assert.deepEqual(posts, []);
});

test('a step that can’t start is posted after the one before it, with a link to the chain', async (t) => {
  const w = setup(t);
  const a = chain(w);
  const posts = await channel(w, a.id, { succeeded: 1, failed: 1 });
  takes(w, 56, 6131);
  w.github.on('POST /repos/acme/site/actions/workflows/58/dispatches', () => Response.json({ message: 'No ref' }, { status: 422 }));

  await onRunFinished(w.env, 10, run(5131, 55, 'completed', 'success'));
  await onStepRun(w.env, run(6131, 56, 'completed', 'success'), true);

  assert.deepEqual(first(posts), ['✅ *W56* succeeded', '❌ *W58* couldn’t start after *W56*: GitHub refused it (422): No ref']);
  assert.ok(posts[1].endsWith(`\nacme/site · main · <https://exectly.test/chain/${a.id}|Open in Exectly>`));
});

test('a step Exectly loses sight of is posted as failed: its run is gone, or it never ends', async (t) => {
  const w = setup(t);
  const posts = await channel(w, chain(w).id, { failed: 1 });
  takes(w, 56, 6141);
  await onRunFinished(w.env, 10, run(5141, 55, 'completed', 'success'));
  w.github.on('GET /repos/acme/site/actions/runs/6141', () => Response.json({ message: 'Not Found' }, { status: 404 }));
  await tickChains(w.env, NOW + 11 * MIN);

  takes(w, 56, 6142);
  await onRunFinished(w.env, 10, run(5142, 55, 'completed', 'success'));
  await tickChains(w.env, Date.now() + 3 * 86_400_000 + MIN);
  await tickChains(w.env, Date.now() + 3 * 86_400_000 + 2 * MIN);

  assert.deepEqual(first(posts), [
    '❌ *W56* couldn’t be followed after *W55*: its run is gone from GitHub',
    '❌ *W56* couldn’t be followed after *W55*: it was still running after 3 days',
  ]);
});

test('a channel that refuses the message doesn’t stop the chain', async (t) => {
  const w = setup(t);
  await channel(w, chain(w).id, { failed: 1, succeeded: 1 });
  w.github.on('POST https://hooks.slack.com/services/T/B/x', () => new Response('no_service', { status: 404 }));
  takes(w, 56, 6151);
  takes(w, 58, 6152);
  await onRunFinished(w.env, 10, run(5151, 55, 'completed', 'success'));
  await onStepRun(w.env, run(6151, 56, 'completed', 'success'), true);
  await onStepRun(w.env, run(6152, 58, 'completed', 'success'), true);
  assert.deepEqual(runs(w), [{ status: 'succeeded', error: null }]);
});
