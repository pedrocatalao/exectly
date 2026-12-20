import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CronError, describeCron, nextRun, nextRuns, parseCron, previousRun, toGithubCron } from '../src/cron.ts';

const at = (iso: string) => Date.parse(iso);
const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

test('every minute is strictly after the given instant', () => {
  const c = parseCron('* * * * *');
  assert.equal(iso(nextRun(c, 'UTC', at('2026-12-05T10:00:00Z'))), '2026-12-05T10:01:00.000Z');
  assert.equal(iso(nextRun(c, 'UTC', at('2026-12-05T10:00:30Z'))), '2026-12-05T10:01:00.000Z');
});

test('steps, lists and ranges', () => {
  const c = parseCron('*/15 9-17 * * 1-5');
  const runs = nextRuns(c, 'UTC', at('2026-12-04T17:40:00Z'), 3).map(iso); // Friday
  assert.deepEqual(runs, ['2026-12-04T17:45:00.000Z', '2026-12-07T09:00:00.000Z', '2026-12-07T09:15:00.000Z']);
});

test('runs in the schedule time zone', () => {
  const c = parseCron('0 9 * * *');
  // Lisbon is UTC+0 in winter, UTC+1 in summer.
  assert.equal(iso(nextRun(c, 'Europe/Lisbon', at('2026-12-05T10:00:00Z'))), '2026-12-06T09:00:00.000Z');
  assert.equal(iso(nextRun(c, 'Europe/Lisbon', at('2026-07-01T10:00:00Z'))), '2026-07-02T08:00:00.000Z');
  assert.equal(iso(nextRun(c, 'Asia/Kolkata', at('2026-12-05T00:00:00Z'))), '2026-12-05T03:30:00.000Z');
});

test('spring-forward gap shifts the run forward instead of skipping it', () => {
  // 2027-03-14 02:30 does not exist in New York (02:00 -> 03:00 EDT).
  const c = parseCron('30 2 * * *');
  assert.equal(iso(nextRun(c, 'America/New_York', at('2027-03-14T06:00:00Z'))), '2027-03-14T07:30:00.000Z');
});

test('fall-back hour runs once, at the first occurrence', () => {
  // 2026-11-01 01:30 happens twice in New York.
  const c = parseCron('30 1 * * *');
  const first = nextRun(c, 'America/New_York', at('2026-11-01T04:00:00Z'));
  assert.equal(iso(first), '2026-11-01T05:30:00.000Z');
  assert.equal(iso(nextRun(c, 'America/New_York', first!)), '2026-11-02T06:30:00.000Z');
});

test('day of month OR day of week when both are restricted', () => {
  const c = parseCron('0 0 13 * 5'); // the 13th, or any Friday
  const runs = nextRuns(c, 'UTC', at('2026-12-01T00:00:00Z'), 3).map(iso);
  assert.deepEqual(runs, ['2026-12-04T00:00:00.000Z', '2026-12-11T00:00:00.000Z', '2026-12-13T00:00:00.000Z']);
});

test('names, macros and Sunday as 7', () => {
  assert.equal(iso(nextRun(parseCron('0 12 * JAN mon'), 'UTC', at('2026-12-05T00:00:00Z'))), '2027-01-04T12:00:00.000Z');
  assert.equal(iso(nextRun(parseCron('@daily'), 'UTC', at('2026-12-05T10:00:00Z'))), '2026-12-06T00:00:00.000Z');
  assert.equal(iso(nextRun(parseCron('0 0 * * 7'), 'UTC', at('2026-12-05T10:00:00Z'))), '2026-12-06T00:00:00.000Z');
});

test('Feb 29 and impossible dates', () => {
  assert.equal(iso(nextRun(parseCron('0 0 29 2 *'), 'UTC', at('2026-12-05T00:00:00Z'))), '2028-02-29T00:00:00.000Z');
  assert.equal(nextRun(parseCron('0 0 31 2 *'), 'UTC', at('2026-12-05T00:00:00Z')), null);
});

test('rejects bad expressions', () => {
  for (const bad of ['', '* * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '5-1 * * * *', '*/0 * * * *', 'x * * * *']) {
    assert.throws(() => parseCron(bad), CronError, bad);
  }
});

test('descriptions', () => {
  assert.equal(describeCron('* * * * *'), 'Every minute');
  assert.equal(describeCron('*/5 * * * *'), 'Every 5 minutes');
  assert.equal(describeCron('0 * * * *'), 'Every hour, on the hour');
  assert.equal(describeCron('7 */2 * * *'), 'Every 2 hours at :07');
  assert.equal(describeCron('30 9 * * *'), 'At 09:30, every day');
  assert.equal(describeCron('0 9 * * 1-5'), 'At 09:00, on Monday through Friday');
  assert.equal(describeCron('0 8,20 1 * *'), 'At 08:00, 20:00, on day 1 of the month');
  assert.equal(describeCron('0 0 1 jan *'), 'At 00:00, on day 1 of the month in January');
  // Steps that start somewhere other than 0
  assert.equal(describeCron('19 1/2 * * *'), 'Every 2 hours at :19, from 01:19 to 23:19');
  assert.equal(describeCron('0 8-18/3 * * 1-5'), 'Every 3 hours at :00, from 08:00 to 17:00, on Monday through Friday');
  assert.equal(describeCron('5/15 * * * *'), 'Every 15 minutes, at :05, :20, :35 and :50');
  assert.equal(describeCron('10/5 * * * *'), 'Every 5 minutes from :10 to :55');
  assert.equal(describeCron('0,30 1/6 * * *'), 'At 01:00, 01:30, 07:00, 07:30, 13:00, 13:30, 19:00, 19:30, every day');
  assert.equal(describeCron('0 0-23/1 * * *'), 'Every hour, on the hour');
});

test('previousRun finds the last due time at or before an instant', () => {
  const c = parseCron('20 14 * * 5'); // Fridays 14:20 UTC
  // A run GitHub started 47 minutes late was due at 14:20 that Friday.
  assert.equal(iso(previousRun(c, 'UTC', at('2026-12-04T15:07:12Z'))), '2026-12-04T14:20:00.000Z');
  assert.equal(iso(previousRun(c, 'UTC', at('2026-12-04T14:20:00Z'))), '2026-12-04T14:20:00.000Z');
  // Looks back a week by default; nothing due within a shorter window.
  assert.equal(iso(previousRun(c, 'UTC', at('2026-12-02T10:00:00Z'))), '2026-11-27T14:20:00.000Z');
  assert.equal(previousRun(c, 'UTC', at('2026-12-02T10:00:00Z'), 2 * 86_400_000), null);
  assert.equal(iso(previousRun(parseCron('19 */2 * * *'), 'UTC', at('2026-12-10T13:40:00Z'))), '2026-12-10T12:19:00.000Z');
});

test('writes a cron in the plain form GitHub reads', () => {
  assert.equal(toGithubCron('@daily'), '0 0 * * *');
  assert.equal(toGithubCron('  0  7 * JAN-mar MON-FRI '), '0 7 * 1-3 1-5');
  assert.equal(toGithubCron('*/15 * * * sun,sat'), '*/15 * * * 0,6');
  assert.throws(() => toGithubCron('0 7 * *'), CronError);
});
