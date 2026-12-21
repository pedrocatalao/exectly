import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refreshTokens } from '../src/auth.ts';
import type { Env } from '../src/env.ts';
import { seal } from '../src/util.ts';

const SECRET = 'test-secret';
const old = { access_token: 'old', refresh_token: 'r1' };

/** A sessions table of one row, whose token another request may replace after `after` reads. */
function fakeEnv(row: { token_sealed: string } | null, replaceWith: string | null = null, after = 0) {
  let reads = 0;
  const writes: string[] = [];
  const deletes: string[] = [];
  const DB = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        first: async () => {
          reads++;
          if (row && replaceWith && reads > after) row.token_sealed = replaceWith;
          return row;
        },
        run: async () => {
          if (sql.startsWith('DELETE')) deletes.push(String(args[0]));
          else writes.push(String(args[0]));
        },
      }),
    }),
  };
  return { env: { DB, SESSION_SECRET: SECRET, GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 's' } as unknown as Env, writes, deletes };
}

function githubSays(body: unknown) {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
}

test('a refresh refused because another request just refreshed takes that token', async () => {
  const sealed = await seal(SECRET, JSON.stringify(old));
  const theirs = { access_token: 'new', refresh_token: 'r2' };
  // The other request saves its token after our first look.
  const { env, deletes } = fakeEnv({ token_sealed: sealed }, await seal(SECRET, JSON.stringify(theirs)), 1);
  githubSays({ error: 'bad_refresh_token' });
  const now = Date.now();
  assert.deepEqual(await refreshTokens(env, 's1', sealed, now - 1000, old, now), theirs);
  assert.deepEqual(deletes, []);
});

test('GitHub failing keeps a token that still works', async () => {
  const sealed = await seal(SECRET, JSON.stringify(old));
  const { env, deletes } = fakeEnv({ token_sealed: sealed });
  githubSays({ error: 'server_error' });
  const now = Date.now();
  assert.deepEqual(await refreshTokens(env, 's1', sealed, now + 60_000, old, now), old);
  assert.deepEqual(deletes, []);
});

test('an expired token nobody could refresh ends the session', async () => {
  const sealed = await seal(SECRET, JSON.stringify(old));
  const { env, deletes } = fakeEnv({ token_sealed: sealed });
  githubSays({ error: 'bad_refresh_token' });
  const now = Date.now();
  assert.equal(await refreshTokens(env, 's1', sealed, now - 1000, old, now), null);
  assert.deepEqual(deletes, ['s1']);
});

test('a refresh that works saves the new token', async () => {
  const sealed = await seal(SECRET, JSON.stringify(old));
  const { env, writes } = fakeEnv({ token_sealed: sealed });
  githubSays({ access_token: 'new', refresh_token: 'r2', expires_in: 28800 });
  const now = Date.now();
  assert.deepEqual(await refreshTokens(env, 's1', sealed, now, old, now), { access_token: 'new', refresh_token: 'r2' });
  assert.equal(writes.length, 1);
});
