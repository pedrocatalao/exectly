import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cronHistory, cronSummary, githubCron, withLateness } from '../src/githubCron.ts';
import type { Run } from '../src/live.ts';

const utc = (cron: string) => ({ cron, timezone: 'UTC' });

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
  const info = githubCron(7, [utc('20 14 * * 5')], runs);
  assert.equal(info.cron_descriptions?.[0], 'At 14:20, on Friday');
  assert.equal(info.github_last_scheduled?.late_ms, 47 * 60_000);
  assert.equal(new Date(info.github_last_scheduled!.due_at).toISOString(), '2026-12-04T14:20:00.000Z');
});

test("a GitHub cron with a timezone: is measured in that zone", () => {
  // fluxygen's Deploy Scheduler: 06:10 Amsterdam on weekdays is 05:10 UTC in winter; GitHub started it at 05:20 UTC.
  const amsterdam = [{ cron: '10 6 * * 1-5', timezone: 'Europe/Amsterdam' }];
  const runs = [run({ created_at: Date.parse('2026-12-15T05:20:24Z') })];
  const info = githubCron(7, amsterdam, runs);
  assert.equal(new Date(info.github_last_scheduled!.due_at).toISOString(), '2026-12-15T05:10:00.000Z');
  assert.equal(info.github_last_scheduled!.timezone, 'Europe/Amsterdam');
  assert.equal(Math.round(info.github_last_scheduled!.late_ms / 1000), 10 * 60 + 24);
  assert.equal(withLateness(runs, new Map([[7, amsterdam]]))[0].late_ms, info.github_last_scheduled!.late_ms);
  // Two weekdays in a row, nothing skipped; in summer the same cron is due at 04:10 UTC.
  const h = cronHistory(
    [{ ...run({ created_at: Date.parse('2026-12-16T05:13:58Z') }), head_sha: 'a' }, { ...run({ created_at: Date.parse('2026-12-15T05:20:24Z') }), head_sha: 'a' }],
    new Map([['a', amsterdam]]),
  );
  assert.deepEqual([h.due, h.skipped], [2, 0]);
  assert.equal(new Date(githubCron(7, amsterdam, [run({ created_at: Date.parse('2026-07-01T04:12:00Z') })]).github_last_scheduled!.due_at).toISOString(), '2026-07-01T04:10:00.000Z');
});

test('no cron, nothing to say; no scheduled run yet, no lateness', () => {
  assert.deepEqual(githubCron(7, [], []), {});
  assert.equal(githubCron(7, [utc('0 3 * * *')], [run({ event: 'push' })]).github_last_scheduled, null);
});

test('runs from a GitHub cron get how late they started; others stay as they are', () => {
  const runs = withLateness(
    [run({ id: 2, created_at: Date.parse('2026-12-10T14:40:00Z') }), run({ id: 1, event: 'push', created_at: Date.parse('2026-12-10T13:00:00Z') })],
    new Map([[7, [utc('19 */2 * * *')]]]),
  );
  assert.equal(runs[0].late_ms, 21 * 60_000);
  assert.equal('late_ms' in runs[1], false);
});

test("GitHub's cron history: each run against the cron of its commit, with the due times it skipped", () => {
  const at = (s: string) => Date.parse(s);
  // Newest first, as GitHub lists them. Every 2 hours at :17 until commit b, then 3 a.m. daily.
  const runs = [
    { ...run({ id: 4, created_at: at('2026-12-06T03:30:00Z') }), head_sha: 'b' },
    { ...run({ id: 3, created_at: at('2026-12-05T10:49:00Z') }), head_sha: 'a' },
    { ...run({ id: 2, created_at: at('2026-12-05T01:00:00Z') }), head_sha: 'a' },
    { ...run({ id: 1, created_at: at('2026-12-04T17:03:00Z') }), head_sha: 'a' },
  ];
  const h = cronHistory(runs, new Map([['a', [utc('17 */2 * * *')]], ['b', [utc('0 3 * * *')]]]));
  assert.deepEqual(h.runs.map((r) => r.late_ms! / 60_000), [30, 32, 43, 46]);
  assert.equal(new Date(h.runs[1].due_at!).toISOString(), '2026-12-05T10:17:00.000Z');
  // Due at 16:17 on the 4th, then every 2 h to 10:17 on the 5th (9 more), then 3:00 on the 6th.
  assert.equal(h.due, 11);
  assert.equal(h.skipped, 7);
  assert.equal(h.median_late_ms, 37.5 * 60_000);
  assert.equal(new Date(h.from!).toISOString(), '2026-12-04T16:17:00.000Z');
  assert.equal(h.to, at('2026-12-06T03:30:00Z'));
});

test("a run whose commit's file had no cron goes unmeasured", () => {
  const h = cronHistory([{ ...run({ created_at: Date.parse('2026-12-05T10:49:00Z') }), head_sha: 'x' }], new Map());
  assert.equal(h.runs[0].late_ms, null);
  assert.deepEqual([h.due, h.skipped, h.median_late_ms, h.from], [0, 0, null, null]);
});

test("GitHub's cron figures add up across workflows", () => {
  const h = (lates: (number | null)[], due: number, skipped: number, lastAt: number) => ({
    runs: lates.map((l, i) => ({ id: i, number: i, status: 'completed', conclusion: 'success', html_url: '#', created_at: lastAt - i * 1000, due_at: null, late_ms: l })),
    due, skipped, median_late_ms: null, from: null, to: null,
  });
  const now = Date.parse('2026-12-11T12:00:00Z');
  const s = cronSummary([h([60_000, 180_000], 10, 8, now - 86_400_000), h([120_000, null], 5, 3, now - 3 * 86_400_000)]);
  assert.deepEqual(s, { runs: 3, avg_late_ms: 120_000, due: 15, skipped: 11, last_at: now - 86_400_000 });
  assert.equal(cronSummary([h([null], 1, 0, now)]), null);
  assert.equal(cronSummary([]), null);
});
