import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubCron, withLateness } from '../src/githubCron.ts';
import type { Run } from '../src/live.ts';

const run = (over: Partial<Run>): Run => ({
  id: 1, workflow_id: 7, name: 'w', title: 'w', event: 'schedule', status: 'completed', conclusion: 'success', branch: 'main',
  html_url: 'https://github.com/o/r/actions/runs/1', number: 1, attempt: 1, created_at: 0, started_at: null, updated_at: 0, actor: null, ...over,
});

test('a GitHub cron is described, with how late its last scheduled run started', () => {
  const runs = [
    run({ id: 3, event: 'push', created_at: Date.parse('2026-12-04T16:00:00Z') }),
    run({ id: 2, created_at: Date.parse('2026-12-04T15:07:00Z') }),
    run({ id: 1, created_at: Date.parse('2026-11-27T14:31:00Z') }),
  ];
  const info = githubCron(7, ['20 14 * * 5'], runs);
  assert.equal(info.cron_descriptions?.[0], 'At 14:20, on Friday');
  assert.equal(info.github_last_scheduled?.late_ms, 47 * 60_000);
  assert.equal(new Date(info.github_last_scheduled!.due_at).toISOString(), '2026-12-04T14:20:00.000Z');
});

test('no cron, nothing to say; no scheduled run yet, no lateness', () => {
  assert.deepEqual(githubCron(7, [], []), {});
  assert.equal(githubCron(7, ['0 3 * * *'], [run({ event: 'push' })]).github_last_scheduled, null);
});

test('runs from a GitHub cron get how late they started; others stay as they are', () => {
  const runs = withLateness(
    [run({ id: 2, created_at: Date.parse('2026-12-10T14:40:00Z') }), run({ id: 1, event: 'push', created_at: Date.parse('2026-12-10T13:00:00Z') })],
    new Map([[7, ['19 */2 * * *']]]),
  );
  assert.equal(runs[0].late_ms, 21 * 60_000);
  assert.equal('late_ms' in runs[1], false);
});
