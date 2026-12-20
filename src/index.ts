import { handleApi } from './api.ts';
import { callback, login, logout } from './auth.ts';
import { runChains } from './clock.ts';
import { armClock, runTick } from './dispatcher.ts';
import { pruneData } from './retention.ts';
import type { Env } from './env.ts';
import { GitHubError } from './github.ts';
import { HttpError, json } from './util.ts';
import { handleWebhook } from './webhooks.ts';

export { Clock } from './clock.ts';
export { LiveHub } from './live.ts';

export default {
  async fetch(req, env, _ctx): Promise<Response> {
    const url = new URL(req.url);
    const { pathname } = url;
    // Other hosts (the old exectly.dev) move to APP_URL. Webhooks are still
    // served wherever they arrive: GitHub doesn't follow redirects.
    const home = new URL(env.APP_URL);
    if (url.host !== home.host && !pathname.startsWith('/webhooks/')) {
      return Response.redirect(new URL(pathname + url.search, home).toString(), 301);
    }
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
    // The Clock's alarm normally dispatches on the minute; this tick catches
    // anything it missed and keeps the alarm pointed at the next due run.
    ctx.waitUntil(
      (async () => {
        try {
          await runTick(env, controller.scheduledTime);
          await runChains(env, controller.scheduledTime);
          if (new Date(controller.scheduledTime).getUTCMinutes() === 0) await pruneData(env, Date.now());
        } finally {
          await armClock(env);
        }
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
