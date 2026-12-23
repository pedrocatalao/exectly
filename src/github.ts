import type { Env } from './env.ts';
import { b64url, utf8 } from './util.ts';

const API = 'https://api.github.com';
export const USER_AGENT = 'exectly';

export class GitHubError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The REST API version every call asks for, unless it names another. */
const API_VERSION = '2022-11-28';

export function ghFetch(token: string, method: string, path: string, body?: unknown, apiVersion = API_VERSION, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': apiVersion,
    'user-agent': USER_AGENT,
  };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
}

export async function gh<T>(token: string, method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await ghFetch(token, method, path, body, API_VERSION, signal);
  if (!res.ok) throw new GitHubError(res.status, await errorMessage(res));
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function errorMessage(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const j = JSON.parse(text) as { message?: string; errors?: unknown };
    if (j.message) return j.errors ? `${j.message}: ${JSON.stringify(j.errors)}` : j.message;
  } catch {
    // not JSON
  }
  return text.slice(0, 300) || `HTTP ${res.status}`;
}

/** Fetch every page of a list endpoint that returns `{ [key]: T[] }`. */
export async function ghPaged<T>(token: string, path: string, key: string, maxPages = 10): Promise<T[]> {
  const out: T[] = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let page = 1; page <= maxPages; page++) {
    const r = await gh<Record<string, T[]>>(token, 'GET', `${path}${sep}per_page=100&page=${page}`);
    const items = r[key] ?? [];
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

/**
 * How long GitHub gets to answer when a run is started. A scheduled run without an answer by then is looked
 * for a minute after it was sent (see pendingRuns.ts), so this must end well before that.
 */
export const SEND_TIMEOUT_MS = 20_000;

// ---- App authentication ----

/**
 * WebCrypto only imports PKCS#8. GitHub hands out PKCS#1 ("BEGIN RSA PRIVATE KEY"),
 * so wrap it: PrivateKeyInfo { version 0, rsaEncryption, OCTET STRING(pkcs1) }.
 */
export function pemToPkcs8(pem: string): Uint8Array {
  const body = pem
    .replace(/\\n/g, '\n')
    .replace(/-----(BEGIN|END) [A-Z ]+-----/g, '')
    .replace(/\s+/g, '');
  let der: Uint8Array;
  try {
    der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  } catch {
    throw new Error('GITHUB_APP_PRIVATE_KEY is not a PEM private key');
  }
  if (!pem.includes('BEGIN RSA PRIVATE KEY')) return der;
  const rsaAlgorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const inner = [0x02, 0x01, 0x00, ...rsaAlgorithm, 0x04, ...derLength(der.length), ...der];
  return new Uint8Array([0x30, ...derLength(inner.length), ...inner]);
}

function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  for (; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

let keyMemo: { pem: string; key: Promise<CryptoKey> } | null = null;
function appKey(pem: string): Promise<CryptoKey> {
  if (keyMemo?.pem !== pem) {
    const key = crypto.subtle.importKey('pkcs8', pemToPkcs8(pem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    keyMemo = { pem, key };
  }
  return keyMemo.key;
}

/** RS256 JWT identifying the App, valid ~9 minutes (GitHub allows 10). */
export async function appJwt(env: Env): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(utf8.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const payload = b64url(utf8.encode(JSON.stringify({ iat: now - 60, exp: now + 540, iss: env.GITHUB_CLIENT_ID })));
  const data = `${header}.${payload}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await appKey(env.GITHUB_APP_PRIVATE_KEY), utf8.encode(data));
  return `${data}.${b64url(sig)}`;
}

// What the App itself asks for, and where its owner changes that. Kept a
// minute per isolate, so a change in the App's settings shows up quickly.
export interface AppInfo {
  permissions: Record<string, string>;
  settingsUrl: string;
}
let appInfoMemo: { at: number; info: AppInfo } | null = null;

export async function appInfo(env: Env): Promise<AppInfo> {
  if (appInfoMemo && Date.now() - appInfoMemo.at < 60_000) return appInfoMemo.info;
  const app = await gh<{ slug: string; permissions: Record<string, string>; owner: { login: string; type: string } }>(await appJwt(env), 'GET', '/app');
  const settingsUrl =
    app.owner.type === 'Organization'
      ? `https://github.com/organizations/${app.owner.login}/settings/apps/${app.slug}/permissions`
      : `https://github.com/settings/apps/${app.slug}/permissions`;
  appInfoMemo = { at: Date.now(), info: { permissions: app.permissions, settingsUrl } };
  return appInfoMemo.info;
}

// Installation tokens live an hour. Keep them per isolate; a warm isolate
// saves a subrequest per installation per tick.
const tokenCache = new Map<number, { token: string; expiresAt: number }>();

export async function installationToken(env: Env, installationId: number): Promise<string> {
  const hit = tokenCache.get(installationId);
  if (hit && hit.expiresAt - Date.now() > 5 * 60_000) return hit.token;
  const r = await gh<{ token: string; expires_at: string }>(
    await appJwt(env),
    'POST',
    `/app/installations/${installationId}/access_tokens`,
    undefined,
    AbortSignal.timeout(SEND_TIMEOUT_MS),
  );
  tokenCache.set(installationId, { token: r.token, expiresAt: Date.parse(r.expires_at) });
  return r.token;
}

// ---- dispatch ----

export interface DispatchResult {
  status: number;
  error: string | null;
  runId: number | null;
  htmlUrl: string | null;
}

/**
 * Whether a failed call says GitHub (or the network) is having a moment rather than that something is
 * wrong with the request: no answer (`status` 0), a timeout, a 5xx, or a rate limit. Worth trying again
 * later; not the schedule's fault.
 */
export function isTransient(status: number, error: string | null): boolean {
  if (!error) return false;
  return status === 0 || status === 408 || status === 429 || status >= 500 || (status === 403 && /rate limit/i.test(error));
}

/**
 * The dispatch call asks for this newer API version: under it GitHub answers
 * 200 with { workflow_run_id, run_url, html_url }, and the run id is what lets
 * the workflow_run webhooks update our runs table. Under 2022-11-28 it answers
 * 204 with no body, so runs stayed "queued" with no link.
 */
const DISPATCH_API_VERSION = '2026-03-10';

/**
 * POST /repos/{owner}/{repo}/actions/workflows/{id}/dispatches.
 * A 204 with no body (should GitHub ever answer that) still counts as success.
 */
export async function dispatchWorkflow(
  token: string,
  owner: string,
  repo: string,
  workflowId: number,
  ref: string,
  inputs: Record<string, string>,
): Promise<DispatchResult> {
  try {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${workflowId}/dispatches`;
    const res = await ghFetch(token, 'POST', path, { ref, inputs }, DISPATCH_API_VERSION, AbortSignal.timeout(SEND_TIMEOUT_MS));
    if (!res.ok) return { status: res.status, error: await errorMessage(res), runId: null, htmlUrl: null };
    if (res.status === 204) return { status: 204, error: null, runId: null, htmlUrl: null };
    const j = (await res.json().catch(() => ({}))) as { workflow_run_id?: number; html_url?: string };
    return { status: res.status, error: null, runId: j.workflow_run_id ?? null, htmlUrl: j.html_url ?? null };
  } catch (e) {
    return { status: 0, error: e instanceof Error ? e.message : String(e), runId: null, htmlUrl: null };
  }
}
