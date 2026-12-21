// "Sign in with GitHub" through the GitHub App's user authorization.
// The user token is sealed in D1 and used only to ask GitHub which
// installations and repositories the user can reach.

import type { Env } from './env.ts';
import { USER_AGENT, gh } from './github.ts';
import {
  HttpError,
  b64url,
  cookie,
  getCookie,
  hmacSha256,
  isSecureOrigin,
  randomToken,
  redirect,
  seal,
  sha256Hex,
  unseal,
} from './util.ts';

const SESSION_COOKIE = 'ex_session';
const STATE_COOKIE = 'ex_state';
const SESSION_DAYS = 30;

export interface Session {
  id: string;
  user: { id: number; login: string; name: string | null; avatar_url: string | null };
  accessToken: string;
  accessJson: string | null;
  accessCheckedAt: number | null;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface StoredTokens {
  access_token: string;
  refresh_token: string | null;
}

function callbackUrl(env: Env): string {
  return new URL('/auth/callback', env.APP_URL).toString();
}

export async function login(_req: Request, env: Env): Promise<Response> {
  const state = randomToken(24);
  const url = new URL('https://github.com/login/oauth/authorize');
  url.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
  url.searchParams.set('redirect_uri', callbackUrl(env));
  url.searchParams.set('state', state);
  const signed = `${state}.${b64url(await hmacSha256(env.SESSION_SECRET, state))}`;
  return redirect(url.toString(), [cookie(STATE_COOKIE, signed, 600, isSecureOrigin(env.APP_URL), '/auth')]);
}

export async function callback(req: Request, env: Env, url: URL): Promise<Response> {
  const secure = isSecureOrigin(env.APP_URL);
  const clearState = cookie(STATE_COOKIE, '', 0, secure, '/auth');
  try {
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const stored = getCookie(req, STATE_COOKIE);
    if (url.searchParams.get('error')) throw new HttpError(400, url.searchParams.get('error_description') ?? 'Sign-in cancelled');
    if (!code || !state || !stored) throw new HttpError(400, 'Sign-in expired, try again');
    const [storedState, mac] = stored.split('.');
    if (storedState !== state || mac !== b64url(await hmacSha256(env.SESSION_SECRET, state))) {
      throw new HttpError(400, 'Sign-in state mismatch, try again');
    }

    const tokens = await exchange(env, { code, redirect_uri: callbackUrl(env) });
    const user = await gh<{ id: number; login: string; name: string | null; avatar_url: string }>(tokens.access_token!, 'GET', '/user');
    const now = Date.now();

    const raw = randomToken(32);
    const sessionId = await sha256Hex(raw);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, login, name, avatar_url, created_at, last_login_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)
         ON CONFLICT(id) DO UPDATE SET login = excluded.login, name = excluded.name, avatar_url = excluded.avatar_url, last_login_at = excluded.last_login_at`,
      ).bind(user.id, user.login, user.name, user.avatar_url, now),
      env.DB.prepare(
        `INSERT INTO sessions (id, user_id, token_sealed, token_expires_at, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(sessionId, user.id, await sealTokens(env, tokens), tokenExpiry(tokens, now), now, now + SESSION_DAYS * 86_400_000),
      env.DB.prepare(`DELETE FROM sessions WHERE expires_at < ?`).bind(now),
    ]);

    return redirect('/', [cookie(SESSION_COOKIE, raw, SESSION_DAYS * 86_400, secure), clearState]);
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Sign-in failed';
    console.error('sign-in failed', message);
    return redirect(`/#/?error=${encodeURIComponent(message)}`, [clearState]);
  }
}

export async function logout(req: Request, env: Env): Promise<Response> {
  const raw = getCookie(req, SESSION_COOKIE);
  if (raw) await endSession(env, await sha256Hex(raw));
  return redirect('/', [cookie(SESSION_COOKIE, '', 0, isSecureOrigin(env.APP_URL))]);
}

/**
 * "Delete my data": forget this person (their sessions go with them), and take
 * back the sign-in they gave Exectly on GitHub. Their accounts' schedules,
 * chains and channels belong to the account, not to them: uninstalling the App
 * deletes those (see retention.ts).
 */
export async function deleteMe(env: Env, session: Session): Promise<Response> {
  await env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(session.user.id).run();
  try {
    // Revokes the token too. GitHub then lists Exectly.at under the person's authorized apps no more.
    await fetch(`https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/grant`, {
      method: 'DELETE',
      headers: {
        authorization: `Basic ${btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`)}`,
        accept: 'application/vnd.github+json',
        'user-agent': USER_AGENT,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ access_token: session.accessToken }),
    });
  } catch (e) {
    console.error('revoking the GitHub grant failed', e);
  }
  return new Response(JSON.stringify({ ok: true }), {
    headers: { 'content-type': 'application/json', 'set-cookie': cookie(SESSION_COOKIE, '', 0, isSecureOrigin(env.APP_URL)) },
  });
}

/** The signed-in session, refreshing the GitHub user token when it is about to expire. */
export async function getSession(req: Request, env: Env): Promise<Session | null> {
  const raw = getCookie(req, SESSION_COOKIE);
  if (!raw) return null;
  const id = await sha256Hex(raw);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT s.id, s.token_sealed, s.token_expires_at, s.access_json, s.access_checked_at,
            u.id AS user_id, u.login, u.name, u.avatar_url
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id = ? AND s.expires_at > ?`,
  )
    .bind(id, now)
    .first<{
      id: string;
      token_sealed: string;
      token_expires_at: number;
      access_json: string | null;
      access_checked_at: number | null;
      user_id: number;
      login: string;
      name: string | null;
      avatar_url: string | null;
    }>();
  if (!row) return null;

  let tokens: StoredTokens;
  try {
    tokens = JSON.parse(await unseal(env.SESSION_SECRET, row.token_sealed)) as StoredTokens;
  } catch {
    await endSession(env, id);
    return null;
  }

  if (row.token_expires_at - now < 5 * 60_000) {
    const fresh = await refreshTokens(env, id, row.token_sealed, row.token_expires_at, tokens, now);
    if (!fresh) return null;
    tokens = fresh;
  }

  return {
    id,
    user: { id: row.user_id, login: row.login, name: row.name, avatar_url: row.avatar_url },
    accessToken: tokens.access_token,
    accessJson: row.access_json,
    accessCheckedAt: row.access_checked_at,
  };
}

/**
 * A new GitHub token for a session whose token is about to expire, or null if
 * the session has to end. A page load sends several requests at once, and
 * GitHub's refresh tokens work only once: when two requests refresh at the
 * same moment, one of them is refused. That one takes the token the other got
 * (or keeps the current one, still good for a few minutes) instead of ending
 * the session. So does a refresh that fails because GitHub is down.
 */
export async function refreshTokens(env: Env, id: string, sealed: string, expiresAt: number, tokens: StoredTokens, now: number): Promise<StoredTokens | null> {
  if (tokens.refresh_token) {
    try {
      const fresh = await exchange(env, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
      const next = { access_token: fresh.access_token!, refresh_token: fresh.refresh_token ?? tokens.refresh_token };
      await env.DB.prepare(`UPDATE sessions SET token_sealed = ?, token_expires_at = ? WHERE id = ?`)
        .bind(await seal(env.SESSION_SECRET, JSON.stringify(next)), tokenExpiry(fresh, now), id)
        .run();
      return next;
    } catch (e) {
      // Another request may have refreshed it first, and may still be saving the new token: look twice.
      for (const wait of [0, 1500]) {
        if (wait) await new Promise((r) => setTimeout(r, wait));
        const row = await env.DB.prepare(`SELECT token_sealed FROM sessions WHERE id = ?`).bind(id).first<{ token_sealed: string }>();
        if (!row) return null; // signed out meanwhile
        if (row.token_sealed !== sealed) return JSON.parse(await unseal(env.SESSION_SECRET, row.token_sealed)) as StoredTokens;
      }
      console.error('refreshing the GitHub token failed', e instanceof Error ? e.message : e);
    }
  }
  // The current token still works until it expires: the next request tries again.
  if (expiresAt > now) return tokens;
  await endSession(env, id);
  return null;
}

async function exchange(env: Env, params: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': USER_AGENT },
    body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, ...params }),
  });
  const t = (await res.json()) as TokenResponse;
  if (!res.ok || t.error || !t.access_token) throw new HttpError(400, t.error_description ?? t.error ?? 'Token exchange failed');
  return t;
}

function endSession(env: Env, id: string): Promise<unknown> {
  return env.DB.prepare(`DELETE FROM sessions WHERE id = ?`).bind(id).run();
}

function sealTokens(env: Env, t: TokenResponse): Promise<string> {
  const stored: StoredTokens = { access_token: t.access_token!, refresh_token: t.refresh_token ?? null };
  return seal(env.SESSION_SECRET, JSON.stringify(stored));
}

function tokenExpiry(t: TokenResponse, now: number): number {
  // Apps that opted out of expiring tokens get no expires_in: treat as session-long.
  return t.expires_in ? now + t.expires_in * 1000 : now + SESSION_DAYS * 86_400_000;
}
