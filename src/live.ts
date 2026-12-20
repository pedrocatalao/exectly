// Live updates for open Exectly tabs. One Durable Object per GitHub account
// holds the WebSocket connections of people looking at that account. The
// workflow_run webhook hands it each change to a run, and it passes the change
// on only to connections that may see that repo. Connections hibernate while
// idle, so an open tab costs nothing between events.

import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env.ts';

/** A run as the UI shows it (the same shape as /api/repos/:id/actions). */
export interface Run {
  id: number;
  workflow_id: number;
  name: string | null;
  title: string;
  event: string;
  status: string | null;
  conclusion: string | null;
  branch: string | null;
  html_url: string;
  number: number;
  attempt: number;
  created_at: number;
  started_at: number | null;
  updated_at: number;
  actor: string | null;
}

export interface GhRun {
  id: number;
  workflow_id: number;
  name: string | null;
  display_title: string;
  event: string;
  status: string | null;
  conclusion: string | null;
  head_branch: string | null;
  head_sha?: string;
  path?: string;
  html_url: string;
  run_number: number;
  run_attempt?: number;
  created_at: string;
  run_started_at?: string | null;
  updated_at: string;
  actor?: { login: string } | null;
  /** Where the run's code comes from: another repo for a pull request from a fork. */
  head_repository?: { id: number } | null;
}

export function toRun(r: GhRun): Run {
  return {
    id: r.id,
    workflow_id: r.workflow_id,
    name: r.name,
    title: r.display_title,
    event: r.event,
    status: r.status,
    conclusion: r.conclusion,
    branch: r.head_branch,
    html_url: r.html_url,
    number: r.run_number,
    attempt: r.run_attempt ?? 1,
    created_at: Date.parse(r.created_at),
    started_at: r.run_started_at ? Date.parse(r.run_started_at) : null,
    updated_at: Date.parse(r.updated_at),
    actor: r.actor?.login ?? null,
  };
}

/**
 * The repos a connection may see are fixed when it opens. After this long it
 * is closed (code 4001) and the page reconnects, which checks access again.
 */
const RECHECK_MS = 30 * 60_000;
/** WebSocket attachments hold up to 2 KB; longer repo lists go to storage. */
const MAX_INLINE = 1800;

interface Attachment {
  at: number;
  repos?: number[];
  key?: string;
}

export class LiveHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keep-alive pings are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  /** Called by the Worker after it checked the session; the repo list comes from that check. */
  async fetch(req: Request): Promise<Response> {
    const repos = JSON.parse(req.headers.get('x-exectly-repos') || '[]') as number[];
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    const attachment: Attachment = { at: Date.now() };
    if (JSON.stringify(repos).length <= MAX_INLINE) attachment.repos = repos;
    else {
      attachment.key = `repos:${crypto.randomUUID()}`;
      await this.ctx.storage.put(attachment.key, repos);
    }
    server.serializeAttachment(attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Send a message to every connection that may see `repoId`. */
  async publish(repoId: number, message: string): Promise<number> {
    let sent = 0;
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (!a) continue;
      if (now - a.at > RECHECK_MS) {
        await this.forget(a);
        ws.close(4001, 'Reconnect to recheck access');
        continue;
      }
      const repos = a.repos ?? ((await this.ctx.storage.get<number[]>(a.key!)) || []);
      if (!repos.includes(repoId)) continue;
      try {
        ws.send(message);
        sent++;
      } catch {
        // closing; the close handler cleans up
      }
    }
    return sent;
  }

  async webSocketMessage(): Promise<void> {
    // The page only sends pings, which the auto-response answers.
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    await this.forget(ws.deserializeAttachment() as Attachment | null);
    try {
      ws.close(code === 1005 ? 1000 : code, 'Closed');
    } catch {
      // already closed
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.forget(ws.deserializeAttachment() as Attachment | null);
  }

  private async forget(a: Attachment | null): Promise<void> {
    if (a?.key) await this.ctx.storage.delete(a.key);
  }
}

/** Pass a run change to everyone watching that account. Best-effort. */
export async function publishRun(env: Env, accountId: number, repoId: number, run: Run): Promise<void> {
  const hub = env.LIVE.get(env.LIVE.idFromName(String(accountId)));
  await hub.publish(repoId, JSON.stringify({ type: 'run', repo_id: repoId, run }));
}
