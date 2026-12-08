// Who can see what is GitHub's call. An "organization" in Exectly is the
// GitHub account the App is installed on; you see its schedules for every repo
// you can read there, and edit them where you can push. The answer is cached
// on the session for a few minutes.

import type { Session } from './auth.ts';
import type { Env } from './env.ts';
import { resumeAccount } from './dispatcher.ts';
import { ghPaged } from './github.ts';
import { HttpError } from './util.ts';

const ACCESS_TTL_MS = 5 * 60_000;

export interface Account {
  /** GitHub's permanent account id: what schedules are attached to. */
  id: number;
  /** How we reach it today; changes if the App is reinstalled. */
  installation_id: number;
  login: string;
  type: string;
  avatar_url: string | null;
}

export interface RepoAccess {
  id: number;
  account_id: number;
  installation_id: number;
  owner: string;
  name: string;
  full_name: string;
  private: boolean;
  default_branch: string;
  can_write: boolean;
}

export interface Access {
  accounts: Account[];
  repos: RepoAccess[];
}

interface GhInstallation {
  id: number;
  suspended_at: string | null;
  account: { id: number; login: string; type: string; avatar_url: string };
}

interface GhRepo {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  default_branch: string;
  owner: { login: string };
  permissions?: { admin?: boolean; maintain?: boolean; push?: boolean; pull?: boolean };
}

export async function getAccess(env: Env, session: Session, force = false): Promise<Access> {
  const now = Date.now();
  if (!force && session.accessJson && session.accessCheckedAt && now - session.accessCheckedAt < ACCESS_TTL_MS) {
    return JSON.parse(session.accessJson) as Access;
  }

  const installations = (await ghPaged<GhInstallation>(session.accessToken, '/user/installations', 'installations', 5)).filter(
    (i) => !i.suspended_at,
  );
  const repoLists = await Promise.all(
    installations.map((i) => ghPaged<GhRepo>(session.accessToken, `/user/installations/${i.id}/repositories`, 'repositories', 5)),
  );

  const access: Access = {
    accounts: installations.map((i) => ({
      id: i.account.id,
      installation_id: i.id,
      login: i.account.login,
      type: i.account.type,
      avatar_url: i.account.avatar_url,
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
          default_branch: r.default_branch,
          can_write: Boolean(r.permissions?.push || r.permissions?.maintain || r.permissions?.admin),
        })),
    ),
  };

  // Keep the accounts table current (webhooks do this too). A row is only
  // written when something changed, e.g. the App was reinstalled and the
  // webhook never reached us; then that account's schedules reconnect.
  const upserts = installations.map((i) =>
    env.DB.prepare(
      `INSERT INTO accounts (id, login, type, avatar_url, installation_id, suspended, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?6)
       ON CONFLICT(id) DO UPDATE SET login = excluded.login, avatar_url = excluded.avatar_url,
         installation_id = excluded.installation_id, suspended = 0, updated_at = excluded.updated_at
       WHERE accounts.login IS NOT excluded.login OR accounts.avatar_url IS NOT excluded.avatar_url
          OR accounts.installation_id IS NOT excluded.installation_id OR accounts.suspended <> 0`,
    ).bind(i.account.id, i.account.login, i.account.type, i.account.avatar_url, i.id, now),
  );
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

export function findRepo(access: Access, repoId: number): RepoAccess {
  const repo = access.repos.find((r) => r.id === repoId);
  if (!repo) throw new HttpError(404, 'Repository not found, or the App is not installed on it');
  return repo;
}

export function requireWrite(repo: RepoAccess): void {
  if (!repo.can_write) throw new HttpError(403, `You need write access to ${repo.full_name} to change its schedules`);
}
