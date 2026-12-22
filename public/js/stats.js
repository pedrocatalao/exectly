// The figures over the panes: runs, what's next, and delays.

import { tag } from './activity.js';
import { api, h, state, toast } from './core.js';
import { absTime, delay, lateBy, lateShort, median, shortDate, when } from './format.js';
import { homeHref, navigate } from './router.js';

export function tile(k, v, s, tagEl) {
  // A tagged card says whose figures these are (Exectly's or GitHub's) on the right of its title.
  const title = tagEl ? h('div', { class: 'k tagged' }, h('span', { class: 'win fits' }, h('span', { class: 'ttl' }, k)), tagEl) : h('div', { class: 'k' }, k);
  return h('div', { class: 'tile' }, title, h('div', { class: 'v' }, v), h('div', { class: 's' }, s));
}

/**
 * The figures for what's selected: runs and how many succeeded, what's up next
 * (the home's own card), Exectly.at's delay and dispatch failures taking turns,
 * and GitHub cron's delay and missed runs taking turns with them (githubTurns
 * fills them in once GitHub has answered).
 */
export function statTiles(s, upNext) {
  const finished = (s.succeeded || 0) + (s.failed || 0);
  const ours = tile('Avg. delay', '', '', tag('Exectly', 'exectly'));
  const theirs = tile('Avg. delay', '', '', tag('GitHub', 'github'));
  const tiles = h(
    'div',
    { class: 'tiles' },
    tile('Runs', s.runs || 0, finished ? `${Math.round((100 * s.succeeded) / finished)}% succeeded · last ${s.days} days` : `last ${s.days} days`),
    upNext,
    ours,
    theirs,
  );
  takeTurns(ours, [
    ['Avg. delay', s.avg_delay_ms == null ? delay(null) : h('span', { class: s.avg_delay_ms < 60_000 ? 'good-text' : 'warn-text' }, delay(s.avg_delay_ms)), s.max_delay_ms == null ? 'due → dispatched' : `worst ${delay(s.max_delay_ms)}`],
    ['Dispatch failures', h('span', { class: s.dispatch_failed ? 'bad-text' : 'good-text' }, String(s.dispatch_failed || 0)), 'refused by GitHub'],
  ]);
  takeTurns(theirs, [
    ['Avg. delay', '…', 'asking GitHub'],
    ['Missed runs', '…', 'asking GitHub'],
  ]);
  cardLoop(tiles);
  return tiles;
}

/** How long each face of a card that takes turns stays up, and its fade (see .turns in style.css). */
const TURN_MS = 7000;

const TURN_FADE_MS = 350;

/** A title too long for its card waits this long, slides to its end, and is back by TITLE_BACK_MS. */
const TITLE_WAIT_MS = 1200;

const TITLE_BACK_MS = 4200;

/**
 * Every TURN_MS: cards given faces (takeTurns) show their next one, together,
 * and any tagged title too long for its card slides across to show its end
 * and back. Stops once the cards leave the page.
 */
function cardLoop(tiles) {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let seen = false;
  const scrollTitles = () => {
    for (const win of tiles.querySelectorAll('.win')) {
      const ttl = win.firstElementChild;
      ttl.style.transition = 'none';
      ttl.style.transform = 'none';
      void ttl.offsetWidth;
      ttl.style.transition = '';
      const over = ttl.scrollWidth - win.clientWidth;
      win.classList.toggle('fits', over <= 0);
      if (over <= 0 || still) continue;
      setTimeout(() => (ttl.style.transform = `translateX(${-over}px)`), TITLE_WAIT_MS);
      setTimeout(() => (ttl.style.transform = 'none'), TITLE_BACK_MS);
    }
  };
  requestAnimationFrame(function first() {
    if (!tiles.isConnected) return void requestAnimationFrame(first);
    seen = true;
    scrollTitles();
  });
  const timer = setInterval(() => {
    if (!tiles.isConnected) return seen && clearInterval(timer);
    const turning = [...tiles.children].filter((c) => c._faces);
    if (!turning.length) return scrollTitles();
    for (const c of turning) c.classList.add('fading');
    setTimeout(() => {
      for (const c of turning) showFace(c, (c._face + 1) % c._faces.length);
      scrollTitles();
    }, still ? 0 : TURN_FADE_MS);
  }, TURN_MS);
}

/** Gives a stat card faces ([title, value, caption]) to take turns with; the first shows now. */
function takeTurns(card, faces) {
  const sub = card.querySelector('.s');
  const dots = faces.map(() => h('i', {}));
  sub.replaceChildren(h('span', { class: 'turn-text' }), h('span', { class: 'turn-dots', 'aria-hidden': 'true' }, dots));
  card._faces = faces;
  card._dots = dots;
  card.classList.add('turns');
  showFace(card, 0);
}

function showFace(card, i) {
  const [title, value, caption] = card._faces[i];
  card._face = i;
  card.querySelector('.ttl').replaceChildren(title);
  card.querySelector('.v').replaceChildren(value);
  card.querySelector('.turn-text').replaceChildren(caption);
  card._dots.forEach((d, j) => d.classList.toggle('on', j === i));
  card.classList.remove('fading');
}

/**
 * GitHub cron's card, once GitHub has answered (`g`, see cronSummary): how late
 * its own cron started the selection's workflows over the last `days`, and the
 * runs it skipped. It keeps in step with Exectly.at's card next to it.
 */
export function githubTurns(tiles, g, days) {
  const theirs = tiles.children[3];
  const none = `no GitHub cron runs in ${days} days`;
  theirs._faces = g
    ? [
        ['Avg. delay', h('span', { class: 'warn-text' }, lateShort(g.avg_late_ms)), `over ${g.runs} runs · last ${days} days`],
        ['Missed runs', h('span', { class: 'warn-text' }, g.due ? `${Math.round((100 * g.skipped) / g.due)}%` : '—'), `${g.skipped} of ${g.due} skipped`],
      ]
    : [
        ['Avg. delay', '—', none],
        ['Missed runs', '—', none],
      ];
  showFace(theirs, tiles.children[2]._face);
}

/**
 * Side by side: how GitHub's own cron ran this workflow, and how Exectly has.
 * Shown once GitHub has run it from its cron at least once.
 */
export function beforeAfter(gh, runs) {
  if (!gh?.runs?.length) return null;
  const ours = runs.filter((r) => r.kind === 'schedule');
  const sent = ours.filter((r) => !r.error);
  const ourDelay = median(sent.map((r) => r.dispatched_at - r.scheduled_for));
  const ghLate = gh.median_late_ms;
  const ghTile = tile(
    "GitHub's cron",
    ghLate == null ? '—' : h('span', { class: ghLate >= 60_000 ? 'warn-text' : 'good-text' }, ghLate >= 60_000 ? `${lateBy(ghLate)} late` : delay(ghLate)),
    [
      `median of ${gh.runs.length} runs`,
      gh.from && gh.to ? `, ${shortDate(gh.from)} – ${shortDate(gh.to)}` : '',
      gh.due ? ` · ${gh.skipped} of ${gh.due} due times skipped` : '',
    ].join(''),
  );
  const ourTile = tile(
    'Exectly.at',
    ourDelay == null ? '—' : h('span', { class: ourDelay >= 60_000 ? 'warn-text' : 'good-text' }, delay(ourDelay)),
    ours.length
      ? `median of ${ours.length} runs since ${shortDate(ours[ours.length - 1].scheduled_for)}${
          ours.length > sent.length ? ` · ${ours.length - sent.length} refused by GitHub` : ''
        }`
      : 'no scheduled runs yet',
  );
  return h('div', { class: 'compare' }, ghTile, ourTile);
}

/**
 * The figures over the panes, for what's selected (every org, one org, or one repo): runs, what's up next, and
 * the delays. `ctx` is the page: what's selected, its schedules and runs, and whether it's still showing.
 */
export function figures(ctx) {
  const tilesSlot = h('div', { class: 'tiles-slot' });
  const upNext = h('div', { class: 'tile up-next' });
  /** The organization and repo the figures are for (the workflow picked and the ctx.filters don't narrow them). */
  const statsScope = () => {
    const a = ctx.acctOf();
    return { accountId: a ? a.id : null, repoId: ctx.sel.repo };
  };
  const inStatsScope = (accountId, repoId) => {
    const sc = statsScope();
    return (!sc.repoId || repoId === sc.repoId) && (!sc.accountId || accountId === sc.accountId);
  };
  /** The next run due among the selection's ctx.schedules, and how many of its runs are going right now. */
  let refreshedFor = null; // the overdue time a fresh read of the ctx.schedules was asked for
  const drawUpNext = () => {
    const now = Date.now();
    const due = ctx.schedules.filter((x) => x.enabled && x.next_run_at && inStatsScope(x.account_id, x.repo_id)).sort((a, b) => a.next_run_at - b.next_run_at);
    const first = due[0];
    // The ctx.schedules were read when the page loaded. Once the first one's time has passed, the
    // server has moved it on: read them again, once per overdue time, and show "now" meanwhile.
    if (first && first.next_run_at < now - 30_000 && refreshedFor !== first.next_run_at) {
      refreshedFor = first.next_run_at;
      ctx.home.reloadSchedules().catch(() => {});
    }
    let running = 0;
    for (const repo of ctx.filters.shown) if (inStatsScope(repo.account_id, repo.id)) running += (ctx.dataFor.get(repo.id)?.runs || []).filter((r) => r.status !== 'completed').length;
    const badge =
      running > 0 &&
      h(
        'button',
        {
          class: 'running-badge',
          type: 'button',
          title: ctx.sel.repo ? 'Show what’s running in this repo' : ctx.sel.org ? `Show what’s running in ${ctx.sel.org}` : 'Show what’s running, in every repo',
          onclick: () => {
            navigate(homeHref(ctx.norm({ ...ctx.sel, wf: null, status: 'running' })));
          },
        },
        h('i', { 'aria-hidden': 'true' }),
        `${running} running`,
      );
    const repoName = first && state.repos.find((r) => r.id === first.repo_id)?.full_name;
    upNext.replaceChildren(
      h('div', { class: 'k tagged' }, h('span', { class: 'win fits' }, h('span', { class: 'ttl' }, 'Up next')), badge),
      h('div', { class: 'v' }, first ? (first.next_run_at <= now ? 'now' : when(first.next_run_at, first.timezone)) : '—'),
      h(
        'div',
        { class: 's', title: first ? `${ctx.wfName(first.workflow_id) || first.description} · ${repoName || ''} · ${absTime(first.next_run_at, first.timezone)}` : '' },
        first ? [ctx.wfName(first.workflow_id) || first.description, repoName && ` · ${repoName}`] : 'nothing scheduled',
      ),
    );
  };
  let statsSeq = 0;
  let statsKey = null; // the scope the figures shown are for
  let statsTimer = 0;
  const loadStats = async () => {
    const { accountId, repoId } = statsScope();
    const q = repoId ? `?repo_id=${repoId}` : accountId ? `?account_id=${accountId}` : '';
    if (q === statsKey) return;
    statsKey = q;
    const mine = ++statsSeq;
    const current = () => mine === statsSeq && ctx.alive();
    try {
      const stats = await api('/stats' + q);
      if (!current()) return;
      const tiles = statTiles(stats, upNext);
      tilesSlot.replaceChildren(tiles);
      // GitHub's own cron figures need GitHub, so they come after.
      api('/stats/github' + q).then(({ github, days }) => current() && githubTurns(tiles, github, days), () => {});
    } catch (e) {
      if (current() && e.message !== 'Signed out') toast(e.message, 'bad');
    }
  };
  return {
    el: tilesSlot,
    drawUpNext,
    load: loadStats,
    /** The org or repo changed: the arrow keys can step through several, so the figures wait a moment. */
    loadSoon() {
      clearTimeout(statsTimer);
      statsTimer = setTimeout(loadStats, 250);
    },
    /** Read the figures again, for the same scope. */
    reload() {
      statsKey = null;
      return loadStats();
    },
  };
}
