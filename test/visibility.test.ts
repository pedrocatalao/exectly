import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seesEveryRepo } from '../src/chains.ts';

const steps = (...repoIds: number[]) =>
  JSON.stringify(repoIds.map((repo_id, i) => ({ repo_id, owner: 'acme', repo: `r${repo_id}`, workflow_id: i + 1, workflow_path: 'x.yml', workflow_name: 'x', ref: 'main', inputs: {}, when: 'success', parent: i ? 0 : null })));
const access = { repos: [{ id: 1 }, { id: 2 }] };

test('a chain shows in Activity only to people who can see every repo it runs in', () => {
  assert.equal(seesEveryRepo(steps(1, 2), access), true);
  assert.equal(seesEveryRepo(steps(1, 3), access), false); // one step in a repo they can't see
  assert.equal(seesEveryRepo(steps(3), access), false);
  assert.equal(seesEveryRepo('not json', access), false);
  assert.equal(seesEveryRepo('[]', access), false);
});
