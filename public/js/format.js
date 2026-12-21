// Times, durations and other wording.

import { h } from './core.js';

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

export function rel(t) {
  const s = Math.round((t - Date.now()) / 1000);
  const a = Math.abs(s);
  if (a < 45) return s >= 0 ? 'in a moment' : 'just now';
  if (a < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (a < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  return rtf.format(Math.round(s / 86400), 'day');
}

export function absTime(t, timeZone) {
  return new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone });
}

export function when(t, timeZone) {
  if (!t) return h('span', { class: 'muted' }, '—');
  return h('time', { datetime: new Date(t).toISOString(), title: absTime(t, timeZone) }, rel(t));
}

/** "47 min", "2 h 5 min": how late GitHub started a scheduled run. */
export function lateBy(ms) {
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m} min`;
  const hrs = Math.floor(m / 60);
  return m % 60 ? `${hrs} h ${m % 60} min` : `${hrs} h`;
}

export function delay(ms) {
  if (ms == null) return '—';
  const s = Math.max(0, ms) / 1000;
  if (s < 60) return `+${s < 10 ? s.toFixed(1) : Math.round(s)}s`;
  if (s < 3600) return `+${Math.round(s / 60)}m`;
  return `+${(s / 3600).toFixed(1)}h`;
}

export function timeZones() {
  const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return zones.includes('UTC') ? zones : ['UTC', ...zones];
}

export const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/** "+1h 4m" */
export function lateShort(ms) {
  const m = Math.round(ms / 60_000);
  return m < 60 ? `+${m}m` : `+${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
}

/** A delay, in the warning colour once it's a minute or more. */
export function delayText(ms) {
  if (ms == null) return '—';
  return h('span', { class: ms >= 60_000 ? 'warn-text' : '' }, delay(ms));
}

/** "12 Nov" */
export function shortDate(t) {
  return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

export function median(xs) {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

const EVENT_LABELS = { workflow_dispatch: 'manual', pull_request: 'pull request', pull_request_target: 'PR target', repository_dispatch: 'API', workflow_call: 'reusable', workflow_run: 'after workflow' };

export const eventLabel = (e) => EVENT_LABELS[e] || e.replace(/_/g, ' ');

export function duration(r) {
  if (!r.started_at || r.status !== 'completed') return '—';
  const s = Math.max(0, Math.round((r.updated_at - r.started_at) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${(s / 3600).toFixed(1)}h`;
}
