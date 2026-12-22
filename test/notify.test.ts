import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type RunNotice, canChange, conclusionEvent, duration, formatNotice, urlHint, validName, validNotify, validWebhook } from '../src/notify.ts';

const SLACK = 'https://hooks.slack.com/services/T0001/B0002/abcdefghijklmnopqrstuvwx';
const CHAT = 'https://chat.googleapis.com/v1/spaces/AAAA_bbb-1/messages?key=KEY123&token=tok_en-9876';

test('accepts only the services’ own webhook addresses', () => {
  assert.equal(validWebhook('slack', ` ${SLACK} `).url, SLACK);
  assert.equal(validWebhook('gchat', CHAT).kind, 'gchat');
  for (const [kind, url] of [
    ['slack', 'http://hooks.slack.com/services/T/B/x'],
    ['slack', 'https://hooks.slack.com.evil.example/services/T/B/x'],
    ['slack', 'https://evil.example/?u=https://hooks.slack.com/services/T/B/x'],
    ['slack', 'https://user:pw@hooks.slack.com/services/T/B/x'],
    ['slack', 'https://hooks.slack.com:8443/services/T/B/x'],
    ['slack', 'https://hooks.slack.com/workflows/T/B/x'],
    ['slack', CHAT],
    ['gchat', SLACK],
    ['gchat', 'https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k'],
    ['teams', SLACK],
    ['slack', ''],
    ['slack', 'not a url'],
  ]) {
    assert.throws(() => validWebhook(kind, url), { status: 400 }, `${kind} ${url}`);
  }
});

test('shows the URL only as its host and last characters', () => {
  assert.equal(urlHint('slack', SLACK), 'hooks.slack.com/…uvwx');
  assert.equal(urlHint('gchat', CHAT), 'chat.googleapis.com/…9876');
  assert.ok(!urlHint('gchat', CHAT).includes('KEY123'));
});

test('names are trimmed and kept short', () => {
  assert.equal(validName('  #ops   alerts '), '#ops alerts');
  assert.throws(() => validName('   '), { status: 400 });
  assert.throws(() => validName('x'.repeat(81)), { status: 400 });
});

test('a schedule’s channels: known events only, none ticked means none', () => {
  assert.deepEqual(
    validNotify([
      { destination_id: 3, events: ['failed', 'started'] },
      { destination_id: 4, events: [] },
      { destination_id: 3, events: ['succeeded'] },
    ]),
    [{ destination_id: 3, events: ['started', 'failed'] }],
  );
  assert.throws(() => validNotify([{ destination_id: 1, events: ['cancelled'] }]), { status: 400 });
  assert.throws(() => validNotify([{ destination_id: 'x', events: [] }]), { status: 400 });
  assert.throws(() => validNotify('nope'), { status: 400 });
});

test('a destination is locked while it posts for repos you can’t push to', () => {
  assert.equal(canChange(true, 0), true);
  assert.equal(canChange(true, 2), false);
  assert.equal(canChange(false, 0), false);
});

test('run conclusions map to started / succeeded / failed', () => {
  assert.equal(conclusionEvent('success'), 'succeeded');
  assert.equal(conclusionEvent('failure'), 'failed');
  assert.equal(conclusionEvent('timed_out'), 'failed');
  assert.equal(conclusionEvent('cancelled'), null);
  assert.equal(conclusionEvent(null), null);
});

test('formats the message for each service', () => {
  const run = { event: 'failed' as const, workflow: 'Nightly <backup> & co', repo: 'acme-labs/site', ref: 'main', number: 405, seconds: 134, url: 'https://github.com/acme-labs/site/actions/runs/1' };
  assert.equal(
    formatNotice('slack', run),
    '❌ *Nightly &lt;backup&gt; &amp; co* failed\nacme-labs/site · #405 · main · ran 2m 14s · <https://github.com/acme-labs/site/actions/runs/1|Open run on GitHub>',
  );
  assert.ok(formatNotice('gchat', run).startsWith('❌ *Nightly ‹backup› & co* failed'));
  const started = formatNotice('slack', { ...run, event: 'started', seconds: null });
  assert.ok(started.startsWith('▶️ *Nightly') && !started.includes('ran '));
  const refused = formatNotice('slack', { ...run, number: null, seconds: null, url: 'https://exectly.at/s/7', error: 'GitHub refused the dispatch (422): No ref' });
  assert.equal(refused, '❌ *Nightly &lt;backup&gt; &amp; co* failed: GitHub refused the dispatch (422): No ref\nacme-labs/site · main · <https://exectly.at/s/7|Open in Exectly>');
  assert.ok(formatNotice('gchat', { ...run, event: 'started', seconds: null, at: '09:00' }).startsWith('▶️ *Nightly ‹backup› & co* started at 09:00\n'));
  assert.ok(formatNotice('slack', { ...run, event: 'started', seconds: null, by: 'marta' }).startsWith('▶️ *Nightly &lt;backup&gt; &amp; co* started by marta\n'));
  assert.equal(duration(3725), '1h 2m');
  assert.equal(duration(9), '9s');
});

test('a chain step’s message says what it ran after, or what runs next', () => {
  const line = (n: object) => formatNotice('gchat', { event: 'started', workflow: 'Test', repo: 'acme/app', ref: 'main', url: 'https://x.test', next: null, ...n } as RunNotice).split('\n')[0];
  const after = (result: string) => ({ after: { workflow: 'Build', result } });
  assert.equal(line(after('succeeded')), '▶️ *Test* started after *Build* succeeded');
  assert.equal(line(after('failed')), '▶️ *Test* started after *Build* failed');
  assert.equal(line({ event: 'succeeded', ...after('succeeded') }), '✅ *Test* succeeded');
  assert.equal(line({ event: 'succeeded', ...after('failed') }), '✅ *Test* succeeded, after *Build* failed');
  assert.equal(line({ event: 'failed', ...after('succeeded'), next: 'Rollback' }), '❌ *Test* failed, *Rollback* runs next');
  assert.equal(line({ event: 'failed', ...after('succeeded') }), '❌ *Test* failed, nothing runs after it');
  const refused = { event: 'failed', ...after('succeeded'), problem: 'start', error: 'GitHub refused it (422): No ref' };
  assert.equal(line(refused), '❌ *Test* couldn’t start after *Build*: GitHub refused it (422): No ref');
});
