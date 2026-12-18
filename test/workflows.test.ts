import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dispatchInfo, flowJobs } from '../src/workflows.ts';

test('on: as string, list and map', () => {
  assert.equal(dispatchInfo('on: workflow_dispatch\njobs: {}').dispatchable, true);
  assert.equal(dispatchInfo('on: [push, workflow_dispatch]\njobs: {}').dispatchable, true);
  assert.equal(dispatchInfo('on:\n  push:\n  workflow_dispatch:\njobs: {}').dispatchable, true);
  assert.equal(dispatchInfo('on:\n  schedule:\n    - cron: "0 * * * *"\njobs: {}').dispatchable, false);
});

test('workflow_call alone is not dispatchable from outside', () => {
  assert.equal(dispatchInfo('on:\n  workflow_call:\njobs: {}').dispatchable, false);
});

test('reads inputs', () => {
  const yaml = `
on:
  workflow_dispatch:
    inputs:
      theme:
        description: Card colours
        type: choice
        options: [dark, light, cyber]
        default: dark
      dry_run:
        type: boolean
        required: true
      note:
        description: Free text
jobs: {}
`;
  const info = dispatchInfo(yaml);
  assert.equal(info.dispatchable, true);
  assert.deepEqual(info.inputs.theme, { description: 'Card colours', required: false, default: 'dark', type: 'choice', options: ['dark', 'light', 'cyber'] });
  assert.deepEqual(info.inputs.dry_run, { description: '', required: true, default: null, type: 'boolean', options: [] });
  assert.equal(info.inputs.note.type, 'string');
});

test('invalid YAML is not dispatchable', () => {
  assert.equal(dispatchInfo('on: [unclosed').dispatchable, false);
});

test('reads triggers and GitHub schedule crons', () => {
  const info = dispatchInfo('on:\n  push:\n    branches: [main]\n  schedule:\n    - cron: "0 9 * * 1-5"\n    - cron: "30 2 * * *"\njobs: {}');
  assert.deepEqual(info.events, ['push', 'schedule']);
  assert.deepEqual(info.crons, [{ cron: '0 9 * * 1-5', timezone: 'UTC' }, { cron: '30 2 * * *', timezone: 'UTC' }]);
  // GitHub's timezone: key; one it wouldn't know counts as UTC.
  const zoned = dispatchInfo("on:\n  schedule:\n    - cron: '10 6 * * 1-5'\n      timezone: 'Europe/Amsterdam'\n    - cron: '0 1 * * *'\n      timezone: 'Mars/Olympus'\njobs: {}");
  assert.deepEqual(zoned.crons, [{ cron: '10 6 * * 1-5', timezone: 'Europe/Amsterdam' }, { cron: '0 1 * * *', timezone: 'UTC' }]);
  assert.equal(info.dispatchable, false);
  assert.deepEqual(dispatchInfo('on: [push, workflow_dispatch]\njobs: {}').events, ['push', 'workflow_dispatch']);
  assert.deepEqual(dispatchInfo('on: pull_request\njobs: {}').events, ['pull_request']);
});

test('flowJobs reads jobs, needs, matrix and step labels in file order', () => {
  const yaml = `
on: push
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: |
          npm ci
          npm run lint
  test:
    name: Test
    needs: lint
    strategy:
      matrix:
        node: [20, 22]
    steps:
      - name: Checkout
        uses: actions/checkout@v4
  deploy:
    needs: [test, lint, nope]
    uses: ./.github/workflows/deploy.yml
`;
  assert.deepEqual(flowJobs(yaml), [
    { id: 'lint', name: 'lint', needs: [], uses: null, matrix: false, steps: ['Run actions/checkout@v4', 'Run npm ci'] },
    { id: 'test', name: 'Test', needs: ['lint'], uses: null, matrix: true, steps: ['Checkout'] },
    { id: 'deploy', name: 'deploy', needs: ['test', 'lint'], uses: './.github/workflows/deploy.yml', matrix: false, steps: [] },
  ]);
});

test('flowJobs gives nothing for a file it cannot read', () => {
  assert.deepEqual(flowJobs('jobs: ['), []);
  assert.deepEqual(flowJobs('on: push'), []);
});
