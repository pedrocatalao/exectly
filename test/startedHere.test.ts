// Chains that start only from runs Exectly started, and only with certain inputs.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRunFinished } from '../src/chainRunner.ts';
import { runTick } from '../src/dispatcher.ts';
import type { GhRun } from '../src/live.ts';
import { checkPendingRuns } from '../src/pendingRuns.ts';
import { hadInputs } from '../src/startedHere.ts';
import type { WorkflowInput } from '../src/workflows.ts';
import { NOW, type World, account, schedule, world } from './support/harness.ts';

const MIN = 60_000;
const spec = (type: WorkflowInput['type'], def: string | null = null): WorkflowInput => ({ description: '', required: false, default: def, type, options: [] });

const run = (id: number, extra: Partial<GhRun> = {}): GhRun => ({
  id, workflow_id: 55, name: 'Deploy', display_title: 'Deploy', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', head_branch: 'main',
  html_url: `https://github.com/run/${id}`, run_number: 1, created_at: new Date(NOW + 1000).toISOString(), run_started_at: new Date(NOW + 1000).toISOString(), updated_at: new Date(NOW + 31_000).toISOString(), ...extra,
}) as GhRun;

/** Deploy (55) starts a chain per entry, each with its own step (100, 101…) after it. */
function setup(t: { after(fn: () => void): void }, wants: (string | null)[]) {
  const w = world();
  t.after(w.done);
  account(w);
  let id = 9000;
  w.github
    .on('POST /app/installations/*/access_tokens', { token: 'installation-token', expires_at: new Date(NOW + 3_600_000).toISOString() })
    .on('POST /repos/acme/site/actions/workflows/*/dispatches', () => Response.json({ workflow_run_id: ++id, run_url: '', html_url: '' }));
  wants.forEach((want, i) => {
    const step = (workflow_id: number, parent: number | null) => ({ repo_id: 10, owner: 'acme', repo: 'site', workflow_id, workflow_path: `.github/workflows/w${workflow_id}.yml`, workflow_name: `W${workflow_id}`, ref: 'main', inputs: {}, parent, when: 'success' });
    w.db.db
      .prepare(`INSERT INTO chains (account_id, name, steps_json, trigger_repo_id, trigger_workflow_id, trigger_branch, trigger_inputs, created_by, created_at, updated_at) VALUES (100, ?, ?, 10, 55, 'main', ?, 1, 0, 0)`)
      .run(`C${i}`, JSON.stringify([step(55, null), step(100 + i, 0)]), want);
  });
  return w;
}

const started = (w: World) => w.db.rows<{ name: string }>(`SELECT c.name FROM chain_runs r JOIN chains c ON c.id = r.chain_id ORDER BY c.id`).map((r) => r.name);

test('a scheduled run starts the chains that take its inputs; one from GitHub only those that take any run', async (t) => {
  const w = setup(t, [null, '{}', '{"target":"dev"}', '{"target":"wcg"}', '{"target":"dev","force":"true"}']);
  schedule(w, { inputs_json: '{"target":"dev","force":"false"}' });
  await runTick(w.env, NOW);
  // Edited before it ends: what counts is what it was sent with.
  w.db.db.prepare(`UPDATE schedules SET inputs_json = '{"target":"wcg"}'`).run();
  await onRunFinished(w.env, 10, run(9001));
  assert.deepEqual(started(w), ['C0', 'C1', 'C2']);

  w.db.db.prepare(`DELETE FROM chain_runs`).run();
  await onRunFinished(w.env, 10, run(4242));
  assert.deepEqual(started(w), ['C0']);
});

test('many chains that don’t fit a run don’t keep the one that does from starting', async (t) => {
  const w = setup(t, [...Array.from({ length: 8 }, (_, i) => `{"target":"t${i}"}`), '{"target":"dev"}']);
  schedule(w, { inputs_json: '{"target":"dev"}' });
  await runTick(w.env, NOW);
  await onRunFinished(w.env, 10, run(9001));
  assert.deepEqual(started(w), ['C8']);
});

test('an input the run wasn’t sent had the workflow’s default', async (t) => {
  const w = setup(t, ['{"target":"dev"}', '{"target":"wcg"}', '{"force":"false"}']);
  w.db.db
    .prepare(`INSERT INTO workflow_cache (repo_id, path, sha, dispatchable, inputs_json, cached_at) VALUES (10, '.github/workflows/w55.yml', 'x', 1, ?, 0)`)
    .run(JSON.stringify({ target: spec('string', 'dev'), force: spec('boolean') }));
  schedule(w);
  await runTick(w.env, NOW);
  await onRunFinished(w.env, 10, run(9001));
  assert.deepEqual(started(w), ['C0', 'C2']);
});

test('hadInputs: a name every object has isn’t an input', () => {
  assert.equal(hadInputs({ constructor: 'x' }, {}, {}), false);
  assert.equal(hadInputs({}, {}, {}), true);
  assert.equal(hadInputs({ a: '1' }, { a: '2' }, { a: spec('string', '1') }), false);
});

test('a lost run found on GitHub after it ended starts its chain, once, and not if its schedule was edited since', async (t) => {
  for (const edited of [false, true]) {
    const w = setup(t, [null, '{"target":"dev"}']);
    w.github.on('GET /repos/acme/site/actions/workflows/55/runs', { total_count: 1, workflow_runs: [run(7000)] });
    const id = schedule(w, { cron: '0 0 1 1 *', inputs_json: '{"target":"dev"}' });
    w.github.on('POST /repos/acme/site/actions/workflows/55/dispatches', () => Response.json({ message: 'Gateway Timeout' }, { status: 504 }));
    await runTick(w.env, NOW);
    await onRunFinished(w.env, 10, run(7000)); // its webhook, before Exectly knows the run
    assert.deepEqual(started(w), ['C0']);
    if (edited) w.db.db.prepare(`UPDATE schedules SET inputs_json = '{"target":"wcg"}', updated_at = ? WHERE id = ?`).run(NOW + MIN, id);
    await checkPendingRuns(w.env, NOW + 2 * MIN);
    // Its chain knowing it doesn't mean it was found: it isn't sent again.
    assert.equal(w.github.calls.filter((c) => c.url.pathname.endsWith('/55/dispatches')).length, 1);
    assert.deepEqual(started(w), edited ? ['C0'] : ['C0', 'C1']);
    w.done();
  }
});
