// Workflows and runs from GitHub: the cache, polling, and live updates.

import { api, h, state } from './core.js';

const ACTIONS_TTL_MS = 30_000;

// Each repo's workflows and recent runs are kept in memory and in this
// browser's localStorage (per user, cleared on sign-out). Pages draw at once
// from what was seen last, then refresh repos older than half a minute.
const ACTIONS_STORE_MAX_AGE_MS = 7 * 86_400_000;

const LOAD_CONCURRENCY = 8;

function actionsStoreKey() {
  return `exectly.actions.${state.me.user.id}`;
}

function cachedActions(repo) {
  if (!state.actionsRestored) {
    state.actionsRestored = true;
    try {
      const saved = JSON.parse(localStorage.getItem(actionsStoreKey()) || '{}');
      for (const [id, v] of Object.entries(saved)) if (!state.actions.has(Number(id))) state.actions.set(Number(id), v);
    } catch {
      // a broken entry just means a cold load
    }
  }
  return state.actions.get(repo.id) || null;
}

let storeTimer = null;

function saveActionsSoon() {
  clearTimeout(storeTimer);
  storeTimer = setTimeout(() => {
    const cutoff = Date.now() - ACTIONS_STORE_MAX_AGE_MS;
    const out = {};
    for (const [id, v] of state.actions) if (v.at > cutoff) out[id] = v;
    try {
      localStorage.setItem(actionsStoreKey(), JSON.stringify(out));
    } catch {
      try {
        localStorage.removeItem(actionsStoreKey());
      } catch {
        // storage unavailable: memory only
      }
    }
  }, 500);
}

export function forgetActions() {
  state.actions.clear();
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith('exectly.actions.')) localStorage.removeItem(k);
  } catch {
    // nothing stored
  }
}

export async function fetchActions(repo, refresh) {
  const fresh = await api(`/repos/${repo.id}/actions` + (refresh ? '?refresh=1' : ''));
  const data = reconcile(state.actions.get(repo.id)?.data, fresh);
  state.actions.set(repo.id, { data, at: Date.now() });
  saveActionsSoon();
  return data;
}

/**
 * Calls onData(repo, data, err) right away for every repo with saved data,
 * then again as stale (or, with force, all) repos come back from the server.
 */
/** "3/12 repos" with a thin bar that fills as they load; it fades away when they're all in. */
export function progressMeter() {
  const count = h('span', { class: 'count' });
  const fill = h('i');
  // The bar, then the count on its right.
  const el = h('span', { class: 'progress', 'aria-live': 'polite' }, h('span', { class: 'bar', 'aria-hidden': 'true' }, fill), count);
  let hide;
  el.set = (done, total) => {
    clearTimeout(hide);
    el.busy = done < total;
    if (!total) return el.classList.remove('on');
    count.textContent = `${done}/${total} repos`;
    el.title = `Updating ${done} of ${total} repositories`;
    fill.style.width = `${Math.round((done / total) * 100)}%`;
    el.classList.add('on');
    if (!el.busy) hide = setTimeout(() => el.classList.remove('on'), 700);
  };
  return el;
}

export async function loadOverview(repos, { force = false, progress, alive }, onData) {
  const hits = repos.map((r) => [r, cachedActions(r)]);
  const todo = hits.filter(([, hit]) => force || !hit || Date.now() - hit.at >= ACTIONS_TTL_MS).map(([r]) => r);
  let done = 0;
  const show = () => progress.set(done, todo.length);
  show();
  for (const [r, hit] of hits) if (hit) onData(r, hit.data, null);
  await eachLimited(todo, LOAD_CONCURRENCY, (r) => fetchActions(r, force), (repo, data, err) => {
    if (!alive()) return;
    done++;
    show();
    onData(repo, data, err);
  }, alive);
}

// Live updates. While the Workflows or Runs page is open, repos with a queued
// or running run are read again every 10 seconds, and right after a Run click
// every few seconds until GitHub lists the new run. Updates replace what's on
// screen in place; nothing is blanked while it reloads.
const POLL_MS = 10_000;

 // without push
const POLL_FAST_MS = 3_000;

 // without push, while a run is queued or just started
const BACKUP_MS = 60_000;

 // with push: in case a webhook went missing
const EXPECT_MS = 3_000;

const EXPECT_FOR_MS = 45_000;

// A sweep reads every repo on the page again (those read in the last half minute aside), not only
// those with a run under way: a run can start anywhere while push was away (the tab hidden, the
// laptop asleep, the socket dropped) or when a webhook goes missing. It runs every few minutes,
// and right away when the page is seen again or push reconnects.
const SWEEP_MS = 5 * 60_000;

 // with push
const SWEEP_POLL_MS = 60_000;

 // without push
let lastSweep = Date.now();

let liveTimer = null;

// repo id → { until, known }: a run was just started there; `known` are the
// run ids already listed then, so the new one is recognised when it appears.
const expecting = new Map();

const isExpecting = (repoId) => (expecting.get(repoId)?.until || 0) > Date.now();

const hasActiveRuns = (repoId) => Boolean(state.actions.get(repoId)?.data.runs.some((r) => r.status !== 'completed'));

function liveInterval() {
  if (pushConnected()) return BACKUP_MS;
  const fresh = (r) => r.status !== 'completed' && (r.status !== 'in_progress' || Date.now() - (r.started_at || r.created_at) < 60_000);
  const quick = state.live?.repos.some((repo) => state.actions.get(repo.id)?.data.runs.some(fresh));
  return quick ? POLL_FAST_MS : POLL_MS;
}

export function goLive(seq, repos, onData) {
  state.live = { seq, repos, onData };
  scheduleLive(liveInterval());
}

function scheduleLive(ms) {
  clearTimeout(liveTimer);
  liveTimer = setTimeout(liveTick, ms);
}

async function liveTick() {
  const live = state.live;
  if (!live || live.seq !== state.renderSeq) return;
  if (document.visibilityState !== 'visible') return scheduleLive(POLL_MS);
  const alive = () => live.seq === state.renderSeq;
  const watched = (r) => isExpecting(r.id) || hasActiveRuns(r.id);
  const sweep = Date.now() - lastSweep >= (pushConnected() ? SWEEP_MS : SWEEP_POLL_MS);
  if (sweep) lastSweep = Date.now();
  const stale = (r) => Date.now() - (state.actions.get(r.id)?.at || 0) >= ACTIONS_TTL_MS;
  const due = live.repos.filter((r) => watched(r) || (sweep && stale(r)));
  const onFresh = (r, data) => {
    if (!data || !alive()) return;
    const e = expecting.get(r.id);
    if (e && data.runs.some((run) => !e.known.has(run.id))) expecting.delete(r.id);
    live.onData(r, data, null);
  };
  // A watched repo is read from GitHub; a swept one may come from the server's half-minute cache.
  await eachLimited(due, LOAD_CONCURRENCY, (r) => fetchActions(r, watched(r)), onFresh, alive).catch(() => {});
  if (!alive()) return;
  scheduleLive(live.repos.some((r) => isExpecting(r.id)) ? EXPECT_MS : liveInterval());
}

/** Sweep every repo on the page soon: it may have missed runs while it wasn't looking. */
function catchUp() {
  lastSweep = 0;
  if (state.live) scheduleLive(EXPECT_MS);
}

/** A run was just started in this repo: watch it closely until it shows up. */
export function expectRun(repo) {
  const known = new Set((state.actions.get(repo.id)?.data.runs || []).map((r) => r.id));
  expecting.set(repo.id, { until: Date.now() + EXPECT_FOR_MS, known });
  scheduleLive(1_500);
}

/** Read one repo again now and update it where it's shown. */
export async function refreshRepo(repo) {
  try {
    const data = await fetchActions(repo, true);
    const live = state.live;
    if (live && live.seq === state.renderSeq && live.repos.some((r) => r.id === repo.id)) live.onData(repo, data, null);
  } catch {
    // the next visit or refresh tries again
  }
}

// Push: one WebSocket per GitHub account. Exectly's server forwards GitHub's
// workflow_run webhooks over it, so a run's tag changes a second or two after
// GitHub reports it, with no GitHub API calls. Polling above stays as a slow
// backup while this is connected, and takes over when it isn't.
const sockets = new Map();

 // account id → { ws, ping }
// Each keep-alive counts as a Durable Object request (free plan: 100,000 a
// day), so it's sent once a minute, and tabs hidden for 5 minutes disconnect.
const PING_MS = 60_000;

const HIDDEN_CLOSE_MS = 5 * 60_000;

let hiddenTimer = null;

document.addEventListener('visibilitychange', () => {
  clearTimeout(hiddenTimer);
  if (document.visibilityState === 'hidden') {
    hiddenTimer = setTimeout(() => {
      for (const [id, s] of sockets) {
        sockets.delete(id);
        s.ws.close(1000);
      }
    }, HIDDEN_CLOSE_MS);
  } else if (state.me) {
    connectLive();
    catchUp();
  }
});

const pushConnected = () => [...sockets.values()].some((s) => s.ws.readyState === WebSocket.OPEN);

export function connectLive() {
  if (!state.me?.push) return;
  for (const a of state.me.accounts) if (!sockets.has(a.id)) openSocket(a.id, 0);
}

export function reconnectLive() {
  for (const [id, s] of sockets) {
    sockets.delete(id);
    s.ws.close(1000);
  }
  connectLive();
}

function openSocket(accountId, attempt) {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/live?account=${accountId}`);
  const entry = { ws, ping: null };
  sockets.set(accountId, entry);
  ws.onopen = () => {
    attempt = 0;
    entry.ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('ping'), PING_MS);
    catchUp(); // anything missed while disconnected
  };
  ws.onmessage = (ev) => {
    if (ev.data === 'pong') return;
    try {
      applyPush(JSON.parse(ev.data));
    } catch {
      // ignore anything unreadable
    }
  };
  ws.onclose = (ev) => {
    clearInterval(entry.ping);
    if (sockets.get(accountId) !== entry) return; // replaced on purpose
    sockets.delete(accountId);
    if (!state.me?.accounts.some((a) => a.id === accountId)) return;
    // 4001: the server wants a fresh access check; reconnect right away.
    const wait = ev.code === 4001 ? 0 : Math.min(60_000, 2_000 * 2 ** attempt);
    setTimeout(() => state.me && !sockets.has(accountId) && openSocket(accountId, attempt + 1), wait);
    if (state.live) scheduleLive(liveInterval());
  };
}

/** A run changed on GitHub: update it wherever it's shown. */
function applyPush(msg) {
  if (msg.type !== 'run') return;
  const hit = state.actions.get(msg.repo_id);
  if (!hit) return; // not loaded here; it'll be fetched when shown
  const data = mergeRun(hit.data, msg.run);
  if (data === hit.data) return;
  state.actions.set(msg.repo_id, { data, at: hit.at });
  saveActionsSoon();
  const e = expecting.get(msg.repo_id);
  if (e && !e.known.has(msg.run.id)) expecting.delete(msg.repo_id);
  const live = state.live;
  const repo = live && live.seq === state.renderSeq && live.repos.find((r) => r.id === msg.repo_id);
  if (repo) live.onData(repo, data, null);
}

/** `data` with `run` added or updated, unless what's there is newer. */
function mergeRun(data, run) {
  const old = data.runs.find((r) => r.id === run.id);
  if (old && old.updated_at > run.updated_at) return data;
  if (old?.late_ms != null && run.late_ms == null) run = { ...run, late_ms: old.late_ms };
  const runs = [run, ...data.runs.filter((r) => r.id !== run.id)].sort((a, b) => b.created_at - a.created_at).slice(0, 30);
  const workflows = data.workflows.map((w) =>
    w.id === run.workflow_id && (!w.last_run || w.last_run.id === run.id || w.last_run.created_at <= run.created_at) ? { ...w, last_run: run } : w,
  );
  return { ...data, runs, workflows };
}

/** What a click in a pane picks: an org or repo, a workflow, a run. */
export const ENTRY = '.nav-item, .wf-item, tbody tr[data-key]';

/**
 * `el` shown whole in the list it scrolls in: cut off at the top, the list scrolls up just enough;
 * at the bottom, down just enough (a tall one shows its top). Only that list moves, never the page.
 */
export function showWhole(el) {
  let box = el.parentElement;
  while (box && box !== document.body && !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
  // No list of its own (a narrow screen, where the page scrolls): the page, the same way.
  if (!box || box === document.body) return el.scrollIntoView({ block: 'nearest' });
  const r = el.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  // A table's column headers stick over its top rows: a row stops below them.
  const head = el.matches('tr') ? el.closest('table')?.tHead?.offsetHeight || 0 : 0;
  const top = b.top + box.clientTop + head;
  const bottom = b.top + box.clientTop + box.clientHeight;
  if (r.top < top) box.scrollTop -= top - r.top;
  else if (r.bottom > bottom) box.scrollTop += Math.min(r.bottom - bottom, r.top - top);
}

/** Two reads of a repo's workflows and runs that say the same (when they were read aside). */
export function sameActions(a, b) {
  return a.workflows.length === b.workflows.length && a.runs.length === b.runs.length && JSON.stringify([a.workflows, a.runs]) === JSON.stringify([b.workflows, b.runs]);
}

/** Fetched data can be older than a pushed change (the server caches it briefly): keep the newer. */
function reconcile(prev, next) {
  if (!prev) return next;
  const newest = Math.max(0, ...next.runs.map((r) => r.created_at));
  let data = next;
  for (const r of prev.runs) {
    const n = next.runs.find((x) => x.id === r.id);
    if (n ? r.updated_at > n.updated_at : r.created_at > newest) data = mergeRun(data, r);
  }
  return data;
}

/** Run `fn` over `items`, at most `limit` at a time, calling `onEach` as each finishes. */
async function eachLimited(items, limit, fn, onEach, alive = () => true) {
  let i = 0;
  const worker = async () => {
    while (i < items.length && alive()) {
      const item = items[i++];
      try {
        onEach(item, await fn(item), null);
      } catch (e) {
        if (e.message === 'Signed out') throw e;
        onEach(item, null, e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
