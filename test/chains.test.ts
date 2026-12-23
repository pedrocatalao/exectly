import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Step, type StepResult, happyPath, nextAction, nextStep, runsAfter, sameSteps, stepsLine, treeProblem } from '../src/chains.ts';

const step = (repo: string, parent: number | null = null, when: Step['when'] = 'success'): Step => ({
  repo_id: 1, owner: 'assimbly', repo, workflow_id: 1, workflow_path: '.github/workflows/release.yml', workflow_name: 'Release', ref: 'develop', inputs: {}, parent, when,
});
const done = (conclusion: string): StepResult => ({ error: null, status: 'completed', conclusion });
const going: StepResult = { error: null, status: 'in_progress', conclusion: null };
const refused: StepResult = { error: 'Workflow does not have workflow_dispatch trigger', status: null, conclusion: null };

// base → runtime → custom-components, and a rollback if base fails.
const tree = [step('base'), step('runtime', 0), step('custom-components', 1), step('rollback', 0, 'failure')];

test('a run starts with the trigger, waits for it, then follows the success path', () => {
  assert.deepEqual(nextAction(tree, []), { kind: 'dispatch', step: 0 });
  assert.deepEqual(nextAction(tree, [going]), { kind: 'wait' });
  assert.deepEqual(nextAction(tree, [done('success')]), { kind: 'dispatch', step: 1 });
  assert.deepEqual(nextAction(tree, [done('success'), done('success')]), { kind: 'dispatch', step: 2 });
  assert.deepEqual(nextAction(tree, [done('success'), done('success'), done('success')]), { kind: 'finish', status: 'succeeded' });
});

test('a failure takes the failure branch, and the run counts as failed', () => {
  assert.deepEqual(nextAction(tree, [done('failure')]), { kind: 'dispatch', step: 3 });
  assert.deepEqual(nextAction(tree, [done('timed_out')]), { kind: 'dispatch', step: 3 });
  const r: (StepResult | undefined)[] = [done('failure')];
  r[3] = done('success');
  assert.deepEqual(nextAction(tree, r), { kind: 'finish', status: 'failed' });
  // runtime fails: it has no failure branch, so the run ends there.
  assert.deepEqual(nextAction(tree, [done('success'), done('failure')]), { kind: 'finish', status: 'failed' });
});

test('a refused dispatch or a cancelled run stops the run, whatever comes next', () => {
  const either = [step('a'), step('b', 0, 'always')];
  assert.deepEqual(nextAction(either, [refused]), { kind: 'finish', status: 'failed' });
  assert.deepEqual(nextAction(either, [done('cancelled')]), { kind: 'finish', status: 'cancelled' });
  assert.deepEqual(nextAction(either, [done('failure')]), { kind: 'dispatch', step: 1 });
  assert.deepEqual(nextAction(either, [done('success')]), { kind: 'dispatch', step: 1 });
});

test('which step comes next, for each result', () => {
  assert.equal(nextStep(tree, 0, 'success'), 1);
  assert.equal(nextStep(tree, 0, 'failure'), 3);
  assert.equal(nextStep(tree, 0, 'cancelled'), -1);
  assert.equal(nextStep(tree, 1, 'failure'), -1);
  assert.equal(runsAfter('failure', 'success'), false);
  assert.equal(runsAfter('success', 'skipped'), false);
});

test('the shape is checked: earlier parents, one next step per result', () => {
  assert.equal(treeProblem(tree), null);
  assert.match(treeProblem([step('a', 0)])!, /trigger/);
  assert.match(treeProblem([step('a'), step('b', 1)])!, /earlier step/);
  assert.match(treeProblem([step('a'), step('b', 0), step('c', 0)])!, /two next steps/);
  assert.match(treeProblem([step('a'), step('b', 0, 'always'), step('c', 0, 'failure')])!, /two next steps/);
  assert.equal(treeProblem([step('a'), step('b', 0, 'success'), step('c', 0, 'failure')]), null);
  assert.match(treeProblem([])!, /at least one/);
});

test('the line: the success path, and what only runs after a failure', () => {
  assert.deepEqual(happyPath(tree), [0, 1, 2]);
  assert.equal(stepsLine(tree), 'base → runtime → custom-components · +1 if something fails');
  assert.equal(stepsLine([{ repo: 'hub', workflow_name: 'Build', parent: null, when: 'success' }, { repo: 'hub', workflow_name: 'Deploy', parent: 0, when: 'always' }]), 'Build → Deploy');
});

test('a chain is the same version until what it runs changes', () => {
  const edit = (change: Partial<Step>) => tree.map((s, i) => (i === 1 ? { ...s, ...change } : s));
  assert.equal(sameSteps(tree, edit({})), true);
  assert.equal(sameSteps(tree, edit({ repo: 'renamed', workflow_name: 'Renamed' })), true);
  assert.equal(sameSteps(edit({ inputs: { a: '1', b: '2' } }), edit({ inputs: { b: '2', a: '1' } })), true);
  assert.equal(sameSteps(tree, edit({ inputs: { a: '1' } })), false);
  assert.equal(sameSteps(tree, edit({ ref: 'main' })), false);
  assert.equal(sameSteps(tree, edit({ workflow_id: 2 })), false);
  assert.equal(sameSteps(tree, edit({ when: 'always' })), false);
  assert.equal(sameSteps(tree, tree.slice(0, 3)), false);
  // The trigger's inputs are given when it's started, so they don't make another version.
  assert.equal(sameSteps(tree, tree.map((s, i) => (i === 0 ? { ...s, inputs: { a: '1' } } : s))), true);
});
