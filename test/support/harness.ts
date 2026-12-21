// What the tests run the Worker against: D1 as a real SQLite database (node:sqlite) built from the
// migrations, GitHub and the chat webhooks as a fake fetch, and fakes for the Durable Objects.

import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import worker from '../../src/index.ts';
import type { Env } from '../../src/env.ts';
import { hmacSha256, seal, sha256Hex } from '../../src/util.ts';

// ---- D1 ----

type Row = Record<string, unknown>;

/** D1's statement API over node:sqlite: bind, first, all, run, and batch in one transaction. */
class Statement {
  private db: DatabaseSync;
  readonly sql: string;
  private args: SQLInputValue[];
  constructor(db: DatabaseSync, sql: string, args: SQLInputValue[] = []) {
    this.db = db;
    this.sql = sql;
    this.args = args;
  }

  bind(...args: unknown[]): Statement {
    return new Statement(
      this.db,
      this.sql,
      args.map((a) => {
        if (a === undefined) throw new Error(`D1_TYPE_ERROR: undefined bound in: ${this.sql}`);
        return typeof a === 'boolean' ? Number(a) : (a as SQLInputValue);
      }),
    );
  }

  /** Runs it now, as D1 would: the rows it returns (a select, or RETURNING) and how many rows it changed. */
  exec(): { results: Row[]; changes: number; last_row_id: number } {
    const st = this.db.prepare(this.sql);
    if (st.columns().length) {
      const results = st.all(...this.args).map((r) => ({ ...r })); // plain objects, as D1 gives
      return { results, changes: /^\s*select/i.test(this.sql) ? 0 : results.length, last_row_id: 0 };
    }
    const r = st.run(...this.args);
    return { results: [], changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) };
  }

  result() {
    const r = this.exec();
    return { success: true, results: r.results, meta: { changes: r.changes, last_row_id: r.last_row_id, duration: 0 } };
  }

  async first<T = Row>(column?: string): Promise<T | null> {
    const row = this.exec().results[0];
    if (!row) return null;
    return (column ? row[column] : row) as T;
  }

  async all<T = Row>() {
    return this.result() as unknown as { success: true; results: T[]; meta: { changes: number; last_row_id: number } };
  }

  async run() {
    return this.result();
  }
}

export interface TestDb {
  db: DatabaseSync;
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<ReturnType<Statement['result']>[]>;
  exec(sql: string): Promise<void>;
  /** A synchronous read, for checking what the Worker wrote. */
  rows<T = Row>(sql: string, ...args: SQLInputValue[]): T[];
}

/** A fresh database with every migration applied and foreign keys on, as D1 has them. */
export function testDb(): TestDb {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const dir = `${import.meta.dirname}/../../migrations`;
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) db.exec(readFileSync(`${dir}/${f}`, 'utf8'));
  return {
    db,
    prepare: (sql) => new Statement(db, sql),
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const out = statements.map((s) => s.result());
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    async exec(sql) {
      db.exec(sql);
    },
    rows: (sql, ...args) => db.prepare(sql).all(...args).map((r) => ({ ...r })) as never,
  };
}

// ---- GitHub, and everything else fetch reaches ----

export interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
}

type Handler = (call: Call, params: string[]) => Response | object | Promise<Response | object>;

/**
 * A fake for every request the Worker makes. Routes are "METHOD url-pattern", where the pattern is a
 * full URL or a path on api.github.com, and `*` matches one path segment. A request no route takes
 * fails the test.
 */
export class FakeFetch {
  readonly calls: Call[] = [];
  private routes: { method: string; re: RegExp; handler: Handler }[] = [];

  on(route: string, handler: Handler | object): this {
    const [method, pattern] = route.split(' ');
    const full = pattern.startsWith('http') ? pattern : `https://api.github.com${pattern}`;
    const re = new RegExp(`^${full.replace(/[.?+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '([^/?]+)')}(\\?.*)?$`);
    this.routes.unshift({ method, re, handler: typeof handler === 'function' ? (handler as Handler) : () => handler });
    return this;
  }

  /** The requests made so far to URLs that match, as `METHOD path`. */
  made(filter = ''): string[] {
    return this.calls.map((c) => `${c.method} ${c.url.host === 'api.github.com' ? c.url.pathname : c.url.origin + c.url.pathname}`).filter((s) => s.includes(filter));
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const text = await req.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // not JSON: keep the text
    }
    const call = { method: req.method, url: new URL(req.url), headers: req.headers, body };
    this.calls.push(call);
    for (const r of this.routes) {
      const m = r.method === req.method && r.re.exec(req.url);
      if (!m) continue;
      const out = await r.handler(call, m.slice(1, -1));
      return out instanceof Response ? out : Response.json(out);
    }
    throw new Error(`Unexpected request: ${req.method} ${req.url}`);
  };
}

// ---- the Worker ----

export const APP_URL = 'https://exectly.test';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });

export interface World {
  env: Env;
  db: TestDb;
  github: FakeFetch;
  /** What the Worker pushed to open tabs: [account id, message]. */
  pushed: [string, unknown][];
  /** Where the Worker pointed the Clock's alarm. */
  alarms: (number | null)[];
  /** A request to the Worker, as a browser on APP_URL would send it. */
  request(path: string, init?: RequestInit & { cookie?: string; json?: unknown }): Promise<Response>;
  /** A GitHub webhook delivery, signed with the App's secret (or `signature`, to send a bad one). */
  webhook(event: string, payload: unknown, signature?: string): Promise<Response>;
}

/**
 * A Worker with an empty database and the given fake GitHub. Each test builds its own; the fake replaces
 * the global fetch until `done` (call it from t.after).
 */
export function world(): World & { done(): void } {
  const db = testDb();
  const github = new FakeFetch();
  const pushed: [string, unknown][] = [];
  const alarms: (number | null)[] = [];
  const env = {
    DB: db,
    ASSETS: { fetch: async () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }) },
    LIVE: {
      idFromName: (name: string) => name,
      get: (id: string) => ({ publish: async (_repo: number, msg: string) => void pushed.push([id, JSON.parse(msg)]) }),
    },
    CLOCK: { idFromName: (name: string) => name, get: () => ({ arm: async (at: number | null) => void alarms.push(at) }) },
    APP_URL,
    GITHUB_APP_SLUG: 'exectly-test',
    GITHUB_CLIENT_ID: 'Iv1.test',
    GITHUB_CLIENT_SECRET: 'client-secret',
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_WEBHOOK_SECRET: 'webhook-secret',
    SESSION_SECRET: 'session-secret',
  } as unknown as Env;
  const realFetch = globalThis.fetch;
  globalThis.fetch = github.fetch;
  const call = (req: Request) => worker.fetch!(req as never, env, {} as never) as Promise<Response>;
  return {
    env,
    db,
    github,
    pushed,
    alarms,
    done: () => void (globalThis.fetch = realFetch),
    request(path, init = {}) {
      const headers = new Headers(init.headers);
      if (init.cookie) headers.set('cookie', init.cookie);
      const method = init.method ?? (init.json !== undefined ? 'POST' : 'GET');
      if (method !== 'GET' && method !== 'HEAD' && !headers.has('origin')) headers.set('origin', APP_URL);
      if (init.json !== undefined) headers.set('content-type', 'application/json');
      return call(new Request(APP_URL + path, { ...init, method, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body, redirect: 'manual' }));
    },
    async webhook(event, payload, signature) {
      const body = JSON.stringify(payload);
      const sig = signature ?? `sha256=${Buffer.from(await hmacSha256('webhook-secret', body)).toString('hex')}`;
      return call(new Request(`${APP_URL}/webhooks/github`, { method: 'POST', body, headers: { 'x-github-event': event, 'x-hub-signature-256': sig } }));
    },
  };
}

// ---- data ----

export const NOW = Date.now();

/** A GitHub account with the App installed. */
export function account(w: World, id = 100, login = 'acme', installationId = 900): void {
  w.db.db.prepare(`INSERT INTO accounts (id, login, type, avatar_url, installation_id, created_at, updated_at) VALUES (?, ?, 'Organization', NULL, ?, ?, ?)`).run(id, login, installationId, NOW, NOW);
}

/** A schedule on repo 10 (acme/site) of account 100, due at `nextRunAt`. Returns its id. */
export function schedule(w: World, fields: Partial<Record<string, SQLInputValue>> = {}): number {
  const row = {
    account_id: 100,
    repo_id: 10,
    owner: 'acme',
    repo: 'site',
    workflow_id: 55,
    workflow_path: '.github/workflows/deploy.yml',
    workflow_name: 'Deploy',
    ref: 'main',
    inputs_json: '{}',
    cron: '0 9 * * *',
    timezone: 'UTC',
    enabled: 1,
    next_run_at: NOW - 1000,
    created_by: 1,
    created_at: NOW,
    updated_at: NOW,
    ...fields,
  };
  const cols = Object.keys(row);
  const r = w.db.db.prepare(`INSERT INTO schedules (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING id`).get(...Object.values(row)) as { id: number };
  return r.id;
}

/**
 * Someone signed in, as the callback would leave them: a user, and a session holding their GitHub
 * token. Returns the cookie the browser would send.
 */
export async function signedIn(w: World, user = { id: 1, login: 'pat' }, token = 'user-token'): Promise<string> {
  const raw = `cookie-${user.id}-${Math.random()}`;
  w.db.db.prepare(`INSERT OR IGNORE INTO users (id, login, name, avatar_url, created_at, last_login_at) VALUES (?, ?, NULL, NULL, ?, ?)`).run(user.id, user.login, NOW, NOW);
  const sealed = await seal('session-secret', JSON.stringify({ access_token: token, refresh_token: 'refresh' }));
  w.db.db.prepare(`INSERT INTO sessions (id, user_id, token_sealed, token_expires_at, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`).run(await sha256Hex(raw), user.id, sealed, NOW + 8 * 3_600_000, NOW, NOW + 86_400_000);
  return `ex_session=${raw}`;
}

/** What GitHub tells the signed-in user they can reach: one installation (acme) and its repos. */
export function userCanSee(w: World, repos: { id: number; name: string; push?: boolean; pull?: boolean }[], token = 'user-token'): void {
  const auth = (c: Call) => {
    if (c.headers.get('authorization') !== `Bearer ${token}`) throw new Error(`expected the user's token, got ${c.headers.get('authorization')}`);
  };
  w.github
    .on('GET /user/installations', (c) => (auth(c), {
      total_count: 1,
      installations: [{ id: 900, account: { id: 100, login: 'acme', type: 'Organization', avatar_url: null }, html_url: 'https://github.com/organizations/acme/settings/installations/900', permissions: { actions: 'write', contents: 'write', workflows: 'write', pull_requests: 'write' } }],
    }))
    .on('GET /user/installations/900/repositories', (c) => (auth(c), {
      total_count: repos.length,
      repositories: repos.map((r) => ({ id: r.id, name: r.name, full_name: `acme/${r.name}`, private: true, fork: false, archived: false, default_branch: 'main', owner: { login: 'acme' }, permissions: { pull: r.pull ?? true, push: r.push ?? false } })),
    }))
    .on('GET /app', { slug: 'exectly-test', permissions: { actions: 'write', contents: 'write', workflows: 'write', pull_requests: 'write' }, owner: { login: 'acme', type: 'Organization' } })
    .on('POST /app/installations/*/access_tokens', { token: 'installation-token', expires_at: new Date(NOW + 3_600_000).toISOString() });
}
