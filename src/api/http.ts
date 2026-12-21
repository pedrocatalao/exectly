// What several API areas share: reading a request body, and finding a repo the person may use.

import { type Access, type RepoAccess } from '../access.ts';
import { HttpError, json } from '../util.ts';

export const MAX_INPUTS = 25;

export interface RunRow {
  id: number;
  schedule_id: number;
  kind: string;
  scheduled_for: number;
  dispatched_at: number;
  dispatch_status: number;
  error: string | null;
  workflow_run_id: number | null;
  html_url: string | null;
  status: string | null;
  conclusion: string | null;
  started_at: number | null;
  completed_at: number | null;
}

export async function readBody(req: Request): Promise<Record<string, unknown>> {
  if (!(req.headers.get('content-type') ?? '').includes('application/json')) throw new HttpError(415, 'Send JSON');
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object');
  return body as Record<string, unknown>;
}

export async function withRepo(data: Record<string, unknown>, repo: RepoAccess): Promise<Response> {
  return json({ repo, ...data });
}

export function accessibleIds(access: Access): string {
  return JSON.stringify(access.repos.map((r) => r.id));
}

/** The person's accounts' ids, as JSON for `json_each(?)`. */
export function accountIds(access: Access): string {
  return JSON.stringify(access.accounts.map((a) => a.id));
}
