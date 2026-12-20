import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditError, applyChange } from '../src/workflowEdit.ts';

const nightly = `name: Nightly
# triggers
on:
  push:
    branches: [main]
  # nightly build
  schedule:
    - cron: '0 3 * * *'   # 3am
    - cron: "30 4 * * 1"
  pull_request:

jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo "a very long line that a YAML printer would happily fold if it were allowed to touch it at all, which it is not"
`;

test('adds workflow_dispatch to a block map, keeping everything else byte for byte', () => {
  const out = applyChange(nightly, 'add_dispatch');
  assert.equal(out, nightly.replace('on:\n  push:', 'on:\n  workflow_dispatch:\n  push:'));
});

test('adds workflow_dispatch to the string, list and flow forms', () => {
  assert.equal(applyChange('on: push\njobs: {}\n', 'add_dispatch'), 'on: [push, workflow_dispatch]\njobs: {}\n');
  assert.equal(applyChange('on: [push, pull_request]\njobs: {}\n', 'add_dispatch'), 'on: [push, pull_request, workflow_dispatch]\njobs: {}\n');
  assert.equal(applyChange('on:\n  - push\njobs: {}\n', 'add_dispatch'), 'on:\n  - workflow_dispatch\n  - push\njobs: {}\n');
  assert.equal(applyChange('on: { push: {} }\njobs: {}\n', 'add_dispatch'), 'on: { workflow_dispatch: {}, push: {} }\njobs: {}\n');
  assert.equal(applyChange('"on":\n    schedule:\n      - cron: "0 * * * *"\njobs: {}\n', 'add_dispatch'), '"on":\n    workflow_dispatch:\n    schedule:\n      - cron: "0 * * * *"\njobs: {}\n');
});

test('refuses to add workflow_dispatch twice', () => {
  assert.throws(() => applyChange('on:\n  workflow_dispatch:\njobs: {}\n', 'add_dispatch'), EditError);
  assert.throws(() => applyChange('on: [workflow_dispatch]\njobs: {}\n', 'add_dispatch'), EditError);
});

test('removes the schedule and the comment above it, nothing else', () => {
  const withDispatch = applyChange(nightly, 'add_dispatch');
  const out = applyChange(withDispatch, 'remove_schedule');
  assert.equal(out, withDispatch.replace(`  # nightly build\n  schedule:\n    - cron: '0 3 * * *'   # 3am\n    - cron: "30 4 * * 1"\n`, ''));
});

test('removes a schedule that is the last trigger', () => {
  const src = 'on:\n  workflow_dispatch:\n  schedule:\n    - cron: "0 * * * *"\n\njobs:\n  a: {}\n';
  assert.equal(applyChange(src, 'remove_schedule'), 'on:\n  workflow_dispatch:\n\njobs:\n  a: {}\n');
});

test('will not remove the schedule while nothing else could start the workflow', () => {
  assert.throws(() => applyChange(nightly, 'remove_schedule'), /Add workflow_dispatch first/);
  assert.throws(() => applyChange('on:\n  push:\n  workflow_dispatch:\njobs: {}\n', 'remove_schedule'), /no `schedule:`/);
});

test('adds a GitHub cron back as a new schedule, first under on:', () => {
  const src = 'on:\n  workflow_dispatch:\n  push:\njobs: {}\n';
  assert.equal(applyChange(src, 'add_schedule', { cron: '0 7 * * 1-5', timezone: 'Europe/Vienna' }), "on:\n  schedule:\n    - cron: '0 7 * * 1-5'\n      timezone: Europe/Vienna\n  workflow_dispatch:\n  push:\njobs: {}\n");
  assert.equal(applyChange(src, 'add_schedule', { cron: '0 7 * * *', timezone: 'UTC' }), "on:\n  schedule:\n    - cron: '0 7 * * *'\n  workflow_dispatch:\n  push:\njobs: {}\n");
});

test('adds a GitHub cron at the end of the schedule list, comments kept', () => {
  const out = applyChange(nightly, 'add_schedule', { cron: '15 6 * * 0', timezone: 'UTC' });
  assert.equal(out, nightly.replace(`    - cron: "30 4 * * 1"\n`, `    - cron: "30 4 * * 1"\n    - cron: '15 6 * * 0'\n`));
});

test('will not add a cron to an on: it cannot edit safely', () => {
  assert.throws(() => applyChange('on: [push, workflow_dispatch]\njobs: {}\n', 'add_schedule', { cron: '0 7 * * *', timezone: 'UTC' }), /add the schedule by hand/);
  assert.throws(() => applyChange('on:\n  schedule: [{ cron: "0 3 * * *" }]\njobs: {}\n', 'add_schedule', { cron: '0 7 * * *', timezone: 'UTC' }), /add the cron by hand/);
});
