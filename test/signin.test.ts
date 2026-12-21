// Sign in with GitHub: the state check, the session it leaves (the cookie is never stored, the token is
// sealed), signing out, and deleting one's data.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256Hex } from '../src/util.ts';
import { APP_URL, NOW, type World, account, signedIn, userCanSee, world } from './support/harness.ts';

function setup(t: { after(fn: () => void): void }): World {
  const w = world();
  t.after(w.done);
  account(w);
  return w;
}

const cookies = (res: Response) => Object.fromEntries(res.headers.getSetCookie().map((c) => [c.split('=')[0], c]));
const value = (setCookie: string) => decodeURIComponent(setCookie.split(';')[0].split('=').slice(1).join('='));

async function startSignIn(w: World): Promise<{ state: string; stateCookie: string }> {
  const res = await w.request('/auth/login');
  assert.equal(res.status, 303);
  const to = new URL(res.headers.get('location')!);
  assert.equal(to.origin + to.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(to.searchParams.get('client_id'), 'Iv1.test');
  assert.equal(to.searchParams.get('redirect_uri'), `${APP_URL}/auth/callback`);
  const set = cookies(res).ex_state;
  assert.match(set, /HttpOnly/);
  assert.match(set, /Secure/);
  assert.match(set, /Path=\/auth/);
  return { state: to.searchParams.get('state')!, stateCookie: `ex_state=${value(set)}` };
}

function gitHubSignsIn(w: World) {
  w.github
    .on('POST https://github.com/login/oauth/access_token', (c) => {
      const b = c.body as Record<string, string>;
      assert.equal(b.code, 'the-code');
      assert.equal(b.client_secret, 'client-secret');
      return { access_token: 'ghu_new', refresh_token: 'ghr_new', expires_in: 28_800 };
    })
    .on('GET /user', { id: 7, login: 'sam', name: 'Sam', avatar_url: 'https://avatars.githubusercontent.com/u/7' });
}

test('signing in leaves a session that the API accepts, holding neither the cookie nor the token in clear', async (t) => {
  const w = setup(t);
  gitHubSignsIn(w);
  const { state, stateCookie } = await startSignIn(w);

  const res = await w.request(`/auth/callback?code=the-code&state=${state}`, { cookie: stateCookie });

  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
  const set = cookies(res);
  assert.match(set.ex_session, /HttpOnly/);
  assert.match(set.ex_state, /Max-Age=0/);
  const raw = value(set.ex_session);
  const [session] = w.db.rows<{ id: string; user_id: number; token_sealed: string; token_expires_at: number }>(`SELECT * FROM sessions`);
  assert.equal(session.id, await sha256Hex(raw));
  assert.equal(session.user_id, 7);
  assert.ok(!session.token_sealed.includes('ghu_new'));
  assert.ok(Math.abs(session.token_expires_at - (NOW + 28_800_000)) < 60_000);
  assert.deepEqual(w.db.rows(`SELECT id, login, name FROM users`), [{ id: 7, login: 'sam', name: 'Sam' }]);

  userCanSee(w, [{ id: 10, name: 'site' }], 'ghu_new');
  const me = await w.request('/api/me', { cookie: `ex_session=${raw}` });
  assert.equal(me.status, 200);
  const body = (await me.json()) as { user: { login: string }; accounts: { login: string }[] };
  assert.equal(body.user.login, 'sam');
  assert.deepEqual(body.accounts.map((a) => a.login), ['acme']);
});

test('a callback whose state doesn’t match the cookie signs no one in', async (t) => {
  const w = setup(t);
  gitHubSignsIn(w);
  const { stateCookie } = await startSignIn(w);
  for (const [query, cookie] of [
    ['code=the-code&state=forged', stateCookie],
    ['code=the-code&state=x', 'ex_state=x.not-the-mac'],
    ['code=the-code&state=x', ''],
  ]) {
    const res = await w.request(`/auth/callback?${query}`, { cookie });
    assert.equal(res.status, 303);
    assert.match(res.headers.get('location')!, /^\/#\/\?error=/);
    assert.equal(cookies(res).ex_session, undefined);
  }
  assert.deepEqual(w.github.made('oauth/access_token'), []);
  assert.equal(w.db.rows(`SELECT * FROM sessions`).length, 0);
});

test('the API refuses requests without a live session', async (t) => {
  const w = setup(t);
  assert.equal((await w.request('/api/me')).status, 401);
  assert.equal((await w.request('/api/me', { cookie: 'ex_session=made-up' })).status, 401);
  const cookie = await signedIn(w);
  w.db.db.prepare(`UPDATE sessions SET expires_at = ?`).run(NOW - 1);
  assert.equal((await w.request('/api/me', { cookie })).status, 401);
});

test('signing out ends the session', async (t) => {
  const w = setup(t);
  const cookie = await signedIn(w);
  const res = await w.request('/auth/logout', { method: 'POST', cookie });
  assert.equal(res.status, 303);
  assert.match(cookies(res).ex_session, /Max-Age=0/);
  assert.equal(w.db.rows(`SELECT * FROM sessions`).length, 0);
  assert.equal((await w.request('/api/me', { cookie })).status, 401);
});

test('deleting one’s data removes the user and their sessions, and revokes the grant on GitHub', async (t) => {
  const w = setup(t);
  userCanSee(w, [{ id: 10, name: 'site' }]);
  w.github.on('DELETE /applications/Iv1.test/grant', (c) => {
    assert.equal(c.headers.get('authorization'), `Basic ${btoa('Iv1.test:client-secret')}`);
    assert.deepEqual(c.body, { access_token: 'user-token' });
    return new Response(null, { status: 204 });
  });
  const cookie = await signedIn(w);

  const res = await w.request('/api/me', { method: 'DELETE', cookie });

  assert.equal(res.status, 200);
  assert.deepEqual(w.github.made('/grant'), ['DELETE /applications/Iv1.test/grant']);
  assert.equal(w.db.rows(`SELECT * FROM users`).length, 0);
  assert.equal(w.db.rows(`SELECT * FROM sessions`).length, 0);
});
