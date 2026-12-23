// JSON API for the UI: the routes. Everything except the cron preview needs a session.

import { getAccess } from '../access.ts';
import { deleteMe, getSession } from '../auth.ts';
import type { Env } from '../env.ts';
import { HttpError, json } from '../util.ts';
import { cancelChain, createChain, deleteChain, getChain, listChains, startChain, updateChain } from './chains.ts';
import { createDestination, deleteDestination, listDestinations, testDestination, updateDestination } from './destinations.ts';
import { runFlow, workflowFlow } from './flow.ts';
import { dispatchNow, me, olderRuns, openLive, repoActions, repoBranches, repoWorkflows } from './repos.ts';
import { githubStats, listRuns, stats } from './runs.ts';
import { createSchedule, cronPreview, deleteSchedule, getSchedule, listSchedules, runNow, updateSchedule } from './schedules.ts';
import { editWorkflow } from './workflowFiles.ts';

export async function handleApi(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.slice('/api'.length);
  const method = req.method;
  if (method !== 'GET' && method !== 'HEAD') checkOrigin(req, env);

  if (path === '/cron/preview' && method === 'GET') return cronPreview(url);

  const session = await getSession(req, env);
  if (!session) throw new HttpError(401, 'Sign in required');
  const access = await getAccess(env, session, url.searchParams.has('refresh'));

  let m: RegExpExecArray | null;
  if (path === '/me' && method === 'GET') return me(env, session, access);
  if (path === '/me' && method === 'DELETE') return deleteMe(env, session);
  if (path === '/live' && method === 'GET') return openLive(req, env, access, url);
  if (path === '/repos' && method === 'GET') return json({ repos: access.repos });
  if ((m = /^\/repos\/(\d+)\/workflows$/.exec(path)) && method === 'GET') return repoWorkflows(env, access, Number(m[1]));
  if ((m = /^\/repos\/(\d+)\/branches$/.exec(path)) && method === 'GET') return repoBranches(env, access, Number(m[1]));
  if ((m = /^\/repos\/(\d+)\/actions$/.exec(path)) && method === 'GET') return repoActions(env, access, Number(m[1]), url.searchParams.has('refresh'));
  if ((m = /^\/repos\/(\d+)\/runs$/.exec(path)) && method === 'GET') return olderRuns(env, access, Number(m[1]), Number(url.searchParams.get('before')));
  if ((m = /^\/repos\/(\d+)\/runs\/(\d+)\/flow$/.exec(path)) && method === 'GET')
    return runFlow(env, access, Number(m[1]), Number(m[2]), Number(url.searchParams.get('attempt')) || null);
  if ((m = /^\/repos\/(\d+)\/flow$/.exec(path)) && method === 'GET') return workflowFlow(env, access, Number(m[1]), url.searchParams.get('path') ?? '');
  if ((m = /^\/repos\/(\d+)\/workflows\/(\d+)\/dispatch$/.exec(path)) && method === 'POST')
    return dispatchNow(req, env, session, access, Number(m[1]), Number(m[2]));
  if ((m = /^\/repos\/(\d+)\/workflows\/(\d+)\/edit$/.exec(path)) && method === 'POST')
    return editWorkflow(req, env, session, access, Number(m[1]), Number(m[2]));
  if (path === '/schedules' && method === 'GET') return listSchedules(env, access, url);
  if (path === '/schedules' && method === 'POST') return createSchedule(req, env, session, access);
  if ((m = /^\/schedules\/(\d+)$/.exec(path))) {
    const id = Number(m[1]);
    if (method === 'GET') return getSchedule(env, access, id);
    if (method === 'PATCH') return updateSchedule(req, env, access, id);
    if (method === 'DELETE') return deleteSchedule(env, access, id);
  }
  if ((m = /^\/schedules\/(\d+)\/run$/.exec(path)) && method === 'POST') return runNow(env, session, access, Number(m[1]));
  if (path === '/chains' && method === 'GET') return listChains(env, access, url);
  if (path === '/chains' && method === 'POST') return createChain(req, env, session, access);
  if ((m = /^\/chains\/(\d+)$/.exec(path))) {
    const id = Number(m[1]);
    if (method === 'GET') return getChain(env, access, id);
    if (method === 'PATCH') return updateChain(req, env, access, id);
    if (method === 'DELETE') return deleteChain(env, access, id);
  }
  if ((m = /^\/chains\/(\d+)\/run$/.exec(path)) && method === 'POST') return startChain(req, env, session, access, Number(m[1]));
  if ((m = /^\/chains\/(\d+)\/cancel$/.exec(path)) && method === 'POST') return cancelChain(env, session, access, Number(m[1]));
  if (path === '/destinations' && method === 'GET') return listDestinations(env, access);
  if (path === '/destinations' && method === 'POST') return createDestination(req, env, session, access);
  if (path === '/destinations/test' && method === 'POST') return testDestination(req, env, access);
  if ((m = /^\/destinations\/(\d+)$/.exec(path))) {
    const id = Number(m[1]);
    if (method === 'PATCH') return updateDestination(req, env, session, access, id);
    if (method === 'DELETE') return deleteDestination(env, access, id);
  }
  if (path === '/runs' && method === 'GET') return listRuns(env, access, url);
  if (path === '/stats' && method === 'GET') return stats(env, access, url);
  if (path === '/stats/github' && method === 'GET') return githubStats(env, access, url);
  throw new HttpError(404, 'Not found');
}

/** Cookies are SameSite=Lax; also require same-origin for anything that changes state. */
function checkOrigin(req: Request, env: Env): void {
  const origin = req.headers.get('origin');
  if (origin !== new URL(env.APP_URL).origin) throw new HttpError(403, 'Cross-origin request refused');
}
