// Who can see what is GitHub's call. An "organization" in Exectly is the
// GitHub account the App is installed on; you see its schedules for every repo
// you can read there, and edit them where you can push. The answer is cached
// on the session for a minute; open pages ask again every minute.

import type { Session } from './auth.ts';
import type { Env } from './env.ts';
import { resumeAccount } from './dispatcher.ts';
import { type AppInfo, appInfo, ghPaged } from './github.ts';
import { HttpError } from './util.ts';

const ACCESS_TTL_MS = 60_000;
/** Bumped when Access gains fields, so sessions cached before re-ask GitHub. */
const ACCESS_VERSION = 3;

/**
 * Short fingerprint of which repos this person sees and where they can push,
 * so an open page can tell its list is out of date without downloading it.
 */
export function reposKey(access: Access): string {
  const text = access.repos
    .map((r) => `${r.id}${r.can_write ? 'w' : 'r'}`)
    .sort()
    .join(',');
  let hash = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return `${access.repos.length}-${(hash >>> 0).toString(36)}`;
}

/** What changing workflow files needs, on top of reading them. */
export const EDIT_PERMISSIONS = ['contents', 'workflows', 'pull_requests'] as const;

export interface Account {
  /** GitHub's permanent account id: what schedules are attached to. */
  id: number;
  /** How we reach it today; changes if the App is reinstalled. */
  installation_id: number;
  login: string;
  type: string;
  avatar_url: string | null;
  /** Permissions this installation lacks for changing workflow files. */
  missing_permissions: string[];
  /**
   * Where to fix that: "accept" when the App already asks for them and the
   * installation just has to accept, "app" when the App's owner must ask first.
   */
  fix: { kind: 'accept' | 'app'; url: string } | null;
}

export interface RepoAccess {
  id: number;
  account_id: number;
  installation_id: number;
  owner: string;
  name: string;
  full_name: string;
  private: boolean;
  fork: boolean;
  archived: boolean;
  default_branch: string;
  can_write: boolean;
}

export interface Access {
  v?: number;
  accounts: Account[];
  repos: RepoAccess[];
}

interface GhInstallation {
  id: number;
  html_url: string;
  permissions: Record<string, string>;
  suspended_at: string | null;
  account: { id: number; login: string; type: string; avatar_url: string };
}

interface GhRepo {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  fork: boolean;
  archived: boolean;
  default_branch: string;
  owner: { login: string };
  permissions?: { admin?: boolean; maintain?: boolean; push?: boolean; pull?: boolean };
}

export async function getAccess(env: Env, session: Session, force = false): Promise<Access> {
  const now = Date.now();
  if (!force && session.accessJson && session.accessCheckedAt && now - session.accessCheckedAt < ACCESS_TTL_MS) {
    const cached = JSON.parse(session.accessJson) as Access;
    if (cached.v === ACCESS_VERSION) return cached;
  }

  const installations = (await ghPaged<GhInstallation>(session.accessToken, '/user/installations', 'installations', 5)).filter(
    (i) => !i.suspended_at,
  );
  const [app, ...repoLists] = await Promise.all([
    appInfo(env).catch(() => null),
    ...installations.map((i) => ghPaged<GhRepo>(session.accessToken, `/user/installations/${i.id}/repositories`, 'repositories', 5)),
  ]);

  const access: Access = {
    v: ACCESS_VERSION,
    accounts: installations.map((i) => ({
      id: i.account.id,
      installation_id: i.id,
      login: i.account.login,
      type: i.account.type,
      avatar_url: i.account.avatar_url,
      ...editPermissions(i, app),
    })),
    repos: installations.flatMap((inst, n) =>
      repoLists[n]
        .filter((r) => r.permissions?.pull !== false)
        .map((r) => ({
          id: r.id,
          account_id: inst.account.id,
          installation_id: inst.id,
          owner: r.owner.login,
          name: r.name,
          full_name: r.full_name,
          private: r.private,
          fork: Boolean(r.fork),
          archived: Boolean(r.archived),
          default_branch: r.default_branch,
          can_write: Boolean(r.permissions?.push || r.permissions?.maintain || r.permissions?.admin),
        })),
    ),
  };

  // Keep the accounts table current (webhooks do this too), e.g. when the App
  // was reinstalled and the webhook never reached us; then that account's
  // schedules reconnect.
  const upserts = installations.map((i) => saveAccount(env, i, now));
  const results = await env.DB.batch([
    ...upserts,
    env.DB.prepare(`UPDATE sessions SET access_json = ?, access_checked_at = ? WHERE id = ?`).bind(JSON.stringify(access), now, session.id),
  ]);
  for (const [n, i] of installations.entries()) {
    if (results[n].meta.changes) await resumeAccount(env, i.account.id, ['uninstalled', 'suspended']);
  }

  session.accessJson = JSON.stringify(access);
  session.accessCheckedAt = now;
  return access;
}

/**
 * Attach an installation to its account: a new account, or one whose App was reinstalled (a new
 * installation id), unsuspended or renamed. The account and its schedules stay; an uninstalled one is no
 * longer due for deletion. Writes only when something changed, so `meta.changes` says whether it did.
 */
export function saveAccount(
  env: Env,
  installation: { id: number; account: { id: number; login: string; type: string; avatar_url: string } },
  now: number,
): D1PreparedStatement {
  const { id, account } = installation;
  return env.DB.prepare(
    `INSERT INTO accounts (id, login, type, avatar_url, installation_id, suspended, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?6)
     ON CONFLICT(id) DO UPDATE SET login = excluded.login, avatar_url = excluded.avatar_url,
       installation_id = excluded.installation_id, suspended = 0, uninstalled_at = NULL, updated_at = excluded.updated_at
     WHERE accounts.login IS NOT excluded.login OR accounts.avatar_url IS NOT excluded.avatar_url
        OR accounts.installation_id IS NOT excluded.installation_id OR accounts.suspended <> 0
        OR accounts.uninstalled_at IS NOT NULL`,
  ).bind(account.id, account.login, account.type, account.avatar_url, id, now);
}

function editPermissions(i: GhInstallation, app: AppInfo | null): Pick<Account, 'missing_permissions' | 'fix'> {
  const missing = EDIT_PERMISSIONS.filter((p) => i.permissions?.[p] !== 'write');
  if (!missing.length) return { missing_permissions: [], fix: null };
  const appAsks = !app || missing.every((p) => app.permissions[p] === 'write');
  return {
    missing_permissions: missing,
    fix: appAsks ? { kind: 'accept', url: i.html_url } : { kind: 'app', url: app.settingsUrl },
  };
}

export function findRepo(access: Access, repoId: number): RepoAccess {
  const repo = access.repos.find((r) => r.id === repoId);
  if (!repo) throw new HttpError(404, 'Repository not found, or the App is not installed on it');
  return repo;
}

export function requireWrite(repo: RepoAccess): void {
  if (!repo.can_write) throw new HttpError(403, `You need write access to ${repo.full_name} to change its schedules`);
}
