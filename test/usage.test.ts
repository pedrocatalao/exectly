// The hourly usage check: it reads today's usage from Cloudflare's analytics and emails a warning at 70%
// of a free-plan limit, once a day per limit, or says so when the usage can't be read.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkUsage } from '../src/usage.ts';
import { type World, world } from './support/harness.ts';

const GRAPHQL = 'POST https://api.cloudflare.com/client/v4/graphql';
// 10:05 UTC on a fixed day.
const AT = Date.parse('2026-12-21T10:05:00Z');

interface Sent {
  from: string;
  to: string;
  raw: string;
}

function setup(t: { after(fn: () => void): void }, configured = true): World & { sent: Sent[] } {
  const w = world();
  t.after(w.done);
  const sent: Sent[] = [];
  if (configured) {
    Object.assign(w.env, {
      CF_ANALYTICS_TOKEN: 'analytics-token',
      CF_ACCOUNT_ID: 'abc123',
      ALERT_EMAIL_TO: 'ops@example.com',
      ALERT_EMAIL: { send: async (m: Sent) => void sent.push(m) },
    });
  }
  return Object.assign(w, { sent });
}

/** Cloudflare's answer for this much usage today, split over rows as the analytics returns it. */
const usage = (u: { worker?: number; durableObject?: number; read?: number; written?: number }) => ({
  data: {
    viewer: {
      accounts: [
        {
          workers: [{ sum: { requests: Math.floor((u.worker ?? 0) / 2) } }, { sum: { requests: Math.ceil((u.worker ?? 0) / 2) } }],
          durableObjects: [{ sum: { requests: u.durableObject ?? 0 } }],
          d1: [{ sum: { rowsRead: u.read ?? 0, rowsWritten: u.written ?? 0 } }],
        },
      ],
    },
  },
  errors: null,
});

test('it asks Cloudflare for today’s usage of this account, with the token', async (t) => {
  const w = setup(t);
  w.github.on(GRAPHQL, usage({ worker: 10 }));

  await checkUsage(w.env, AT);

  const call = w.github.calls[0];
  assert.equal(call.headers.get('authorization'), 'Bearer analytics-token');
  const { variables } = call.body as { variables: Record<string, string> };
  assert.deepEqual(variables, { account: 'abc123', start: '2026-12-21T00:00:00Z', end: '2026-12-21T10:05:00.000Z', date: '2026-12-21' });
  assert.deepEqual(w.sent, []);
});

test('at 70% of a limit it emails a warning with all four numbers, once that day, and again the next', async (t) => {
  const w = setup(t);
  w.github.on(GRAPHQL, usage({ worker: 72_345, durableObject: 3_000, read: 40_000, written: 9_000 }));

  await checkUsage(w.env, AT);
  await checkUsage(w.env, AT + 3_600_000);

  assert.equal(w.sent.length, 1);
  const { from, to, raw } = w.sent[0];
  assert.equal(from, 'alerts@exectly.at');
  assert.equal(to, 'ops@example.com');
  assert.match(raw, /^Subject: Exectly is at 72% of its Worker requests for today\r$/m);
  assert.match(raw, /^Message-ID: <[0-9a-f-]+@exectly\.at>\r$/m);
  assert.match(raw, /- Worker requests: 72,345 of 100,000 \(72%\)/);
  assert.match(raw, /- Durable Object requests: 3,000 of 100,000 \(3%\)/);
  assert.match(raw, /- D1 rows written: 9,000 of 100,000 \(9%\)/);
  assert.match(raw, /- D1 rows read: 40,000 of 5,000,000 \(0%\)/);

  await checkUsage(w.env, AT + 86_400_000);
  assert.equal(w.sent.length, 2);
});

test('a second limit reaching 70% later the same day warns too, about that one only', async (t) => {
  const w = setup(t);
  w.github.on(GRAPHQL, usage({ worker: 80_000 }));
  await checkUsage(w.env, AT);
  w.github.on(GRAPHQL, usage({ worker: 85_000, written: 75_000 }));
  await checkUsage(w.env, AT + 3_600_000);

  assert.equal(w.sent.length, 2);
  assert.match(w.sent[1].raw, /^Subject: Exectly is at 75% of its D1 rows written for today\r$/m);
});

test('below 70% of every limit, nothing is sent', async (t) => {
  const w = setup(t);
  w.github.on(GRAPHQL, usage({ worker: 69_999, durableObject: 69_999, read: 3_499_999, written: 69_999 }));

  await checkUsage(w.env, AT);

  assert.deepEqual(w.sent, []);
});

test('when Cloudflare won’t give the usage, it emails why, once a day', async (t) => {
  const w = setup(t);
  w.github.on(GRAPHQL, { data: null, errors: [{ message: 'not authorized for that account' }] });

  await checkUsage(w.env, AT);
  await checkUsage(w.env, AT + 3_600_000);

  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].raw, /^Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=\r$/m); // "can’t" isn't ASCII
  assert.match(w.sent[0].raw, /The error: not authorized for that account/);
});

test('an answer that isn’t JSON is reported the same way', async (t) => {
  const w = setup(t);
  w.github.on(GRAPHQL, () => new Response('<html>Bad gateway</html>', { status: 502 }));

  await checkUsage(w.env, AT);

  assert.match(w.sent[0].raw, /The error: Cloudflare answered 502: <html>Bad gateway<\/html>/);
});

test('not set up (no token, account or address), it does nothing', async (t) => {
  const w = setup(t, false);

  await checkUsage(w.env, AT);

  assert.deepEqual(w.github.calls, []);
});
