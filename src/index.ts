import { handleApi } from './api.ts';
import { callback, login, logout } from './auth.ts';
import { runTick } from './dispatcher.ts';
import type { Env } from './env.ts';
import { GitHubError } from './github.ts';
import { HttpError, json } from './util.ts';
import { handleWebhook } from './webhooks.ts';

export { LiveHub } from './live.ts';

export default {
  async fetch(req, env, _ctx): Promise<Response> {
    const url = new URL(req.url);
    const { pathname } = url;
    try {
      if (pathname.startsWith('/api/')) return await handleApi(req, env, url);
      if (pathname === '/auth/login') return await login(req, env);
      if (pathname === '/auth/callback') return await callback(req, env, url);
      if (pathname === '/auth/logout' && req.method === 'POST') return await logout(req, env);
      if (pathname === '/webhooks/github' && req.method === 'POST') return await handleWebhook(req, env);
      if (pathname.startsWith('/auth/') || pathname.startsWith('/webhooks/')) throw new HttpError(404, 'Not found');
      return env.ASSETS.fetch(req);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      if (e instanceof GitHubError) return json({ error: `GitHub said: ${e.message}` }, 502);
      console.error(e);
      return json({ error: 'Something went wrong' }, 500);
    }
  },

  async scheduled(controller, env, ctx): Promise<void> {
    ctx.waitUntil(runTick(env, controller.scheduledTime));
  },
} satisfies ExportedHandler<Env>;
