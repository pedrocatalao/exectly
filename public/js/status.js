// A GitHub run's state as a tone and a word, and the pills and dots that show it.

import { h, pill } from './core.js';
import { rel } from './format.js';

/**
 * Where a GitHub run, job or step stands: its tone (good, bad, muted, running,
 * queued) and the word for it. Every badge, dot and flow box reads this; each
 * only picks its own classes for the tone (PILL_TONE, FLOW_TONE).
 */
const QUIET_CONCLUSIONS = ['cancelled', 'skipped', 'neutral', 'stale'];

export function ghState({ status, conclusion }) {
  if (conclusion === 'success') return ['good', 'success'];
  if (QUIET_CONCLUSIONS.includes(conclusion)) return ['muted', conclusion];
  if (conclusion) return ['bad', conclusion.replace(/_/g, ' ')];
  if (status === 'in_progress') return ['running', 'running'];
  return ['queued', (status || 'queued').replace(/_/g, ' ')];
}

export const PILL_TONE = { good: 'good', bad: 'bad', muted: 'muted', running: 'warn', queued: 'info' };

export const FLOW_TONE = { good: 'ok', bad: 'bad', muted: 'skip', running: 'run', queued: 'wait' };

/** A run Exectly started: GitHub's result, or why it didn't start. */
export function runPill(r) {
  if (!r) return pill('muted', 'never run');
  let p;
  if (r.error) p = pill('bad', 'dispatch failed', r.error);
  else {
    const [tone, word] = ghState(r);
    p = pill(PILL_TONE[tone], tone === 'queued' ? 'dispatched' : word);
  }
  if (!r.html_url) return p;
  const a = h('a', { href: r.html_url, target: '_blank', rel: 'noopener', title: 'Open on GitHub' });
  a.append(p);
  return a;
}

/** A workflow's last five runs, newest last, from the repo's recent runs (and its latest run, should that be older than them). */
export function lastRuns(w, runs) {
  const mine = runs.filter((r) => r.workflow_id === w.id);
  if (w.last_run && !mine.some((r) => r.id === w.last_run.id)) mine.push(w.last_run);
  return mine.sort((a, b) => b.created_at - a.created_at).slice(0, 5).reverse();
}

/** How a run went, as a word and a kind (good, bad, muted, running, queued). */
/** The last runs as a row of dots, oldest to newest: green, red, grey, and a glowing yellow while one runs. */
export function runDots(list) {
  if (!list.length) return pill('muted', 'never run');
  return h(
    'span',
    { class: 'run-dots', 'aria-label': `Last runs: ${list.map((r) => ghState(r)[1]).join(', ')}` },
    list.map((r) => {
      const [kind, word] = ghState(r);
      return h('a', { class: `run-dot ${kind}`, href: r.html_url, target: '_blank', rel: 'noopener', title: `#${r.number} ${word} · ${r.title} · ${rel(r.created_at)}` });
    }),
  );
}

/**
 * A GitHub run's result, linking to the run. While a chain's step is still going, it opens the chain
 * instead (pass its id), where the run can be followed or cancelled.
 */
export function ghRunPill(r, chainId = null) {
  if (!r) return pill('muted', 'never run');
  const [tone, word] = ghState(r);
  const p = pill(PILL_TONE[tone], word);
  const a =
    chainId && r.status !== 'completed'
      ? h('a', { href: `#/chain/${chainId}`, title: 'Open its chain, to follow or cancel the run' })
      : h('a', { href: r.html_url, target: '_blank', rel: 'noopener', title: `${r.title} · #${r.number}` });
  a.append(p);
  return a;
}
