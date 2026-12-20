// Five-field cron (minute hour day-of-month month day-of-week) evaluated in an
// IANA time zone. Vixie semantics: when both day fields are restricted, a day
// matches if either does. Supports lists, ranges, steps, JAN–DEC, SUN–SAT and
// @hourly/@daily/@weekly/@monthly/@yearly.

export class CronError extends Error {}

export interface Cron {
  minute: boolean[];
  hour: boolean[];
  dom: boolean[];
  month: boolean[];
  dow: boolean[];
  domStar: boolean;
  dowStar: boolean;
  fields: string[];
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

interface FieldDef {
  name: string;
  min: number;
  max: number;
  names?: string[];
}

const FIELDS: FieldDef[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTHS },
  { name: 'day of week', min: 0, max: 7, names: DAYS },
];

/**
 * The cron as GitHub's `schedule:` reads it: five plain fields, numbers only. Macros like @daily
 * become their fields, and month and weekday names their numbers. Throws CronError if it isn't valid.
 */
export function toGithubCron(expr: string): string {
  parseCron(expr);
  const src = expr.trim().replace(/\s+/g, ' ');
  const parts = (MACROS[src.toLowerCase()] ?? src).split(' ');
  const numbered = (field: string, names: string[], base: number) => field.replace(/[a-z]{3}/gi, (n) => String(names.indexOf(n.toLowerCase()) + base));
  parts[3] = numbered(parts[3], MONTHS, 1);
  parts[4] = numbered(parts[4], DAYS, 0);
  return parts.join(' ');
}

export function parseCron(expr: string): Cron {
  const src = expr.trim().replace(/\s+/g, ' ');
  const expanded = MACROS[src.toLowerCase()] ?? src;
  const parts = expanded.split(' ');
  if (parts.length !== 5) {
    throw new CronError(`Expected 5 fields (minute hour day month weekday), got ${parts.length}`);
  }
  const sets = parts.map((p, i) => parseField(p, FIELDS[i]));
  const dow = sets[4];
  if (dow[7]) dow[0] = true; // 7 is Sunday too
  return {
    minute: sets[0],
    hour: sets[1],
    dom: sets[2],
    month: sets[3],
    dow: dow.slice(0, 7),
    domStar: parts[2].startsWith('*'),
    dowStar: parts[4].startsWith('*'),
    fields: parts,
  };
}

function parseField(text: string, def: FieldDef): boolean[] {
  const out: boolean[] = new Array(def.max + 1).fill(false);
  for (const item of text.split(',')) {
    const m = /^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d+))?$/i.exec(item);
    if (!m) throw new CronError(`Invalid ${def.name}: "${item}"`);
    let lo: number;
    let hi: number;
    if (m[1] === '*') {
      lo = def.min;
      hi = def.names === DAYS ? 6 : def.max;
    } else {
      const [a, b] = m[1].split('-');
      lo = fieldValue(a, def);
      hi = b !== undefined ? fieldValue(b, def) : m[2] ? def.max : lo;
    }
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) throw new CronError(`Step must be at least 1 in ${def.name}: "${item}"`);
    if (lo > hi) throw new CronError(`Range goes backwards in ${def.name}: "${item}"`);
    for (let v = lo; v <= hi; v += step) out[v] = true;
  }
  return out;
}

function fieldValue(token: string, def: FieldDef): number {
  const t = token.toLowerCase();
  if (def.names) {
    const i = def.names.indexOf(t);
    if (i >= 0) return i + (def.min === 1 ? 1 : 0);
  }
  if (!/^\d+$/.test(t)) throw new CronError(`Invalid ${def.name}: "${token}"`);
  const n = Number(t);
  if (n < def.min || n > def.max) throw new CronError(`${cap(def.name)} must be ${def.min}–${def.max}, got ${n}`);
  return n;
}

// ---- time zones ----

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

interface Wall {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
}

function wallAt(t: number, tz: string): Wall & { s: number } {
  const parts = formatter(tz).formatToParts(new Date(t));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { y: get('year'), mo: get('month'), d: get('day'), h: get('hour') % 24, mi: get('minute'), s: get('second') };
}

/** Local minus UTC, in ms, at instant t. */
function offsetAt(t: number, tz: string): number {
  const w = wallAt(t, tz);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(t / 1000) * 1000;
}

const DAY_MS = 86_400_000;

/**
 * Instants that show wall time `w` in `tz`, after `after`. Normally one; two
 * when clocks fall back (the earliest is used); none when clocks spring
 * forward, in which case the time is shifted forward by the gap, as cron does.
 */
function wallToInstant(w: Wall, tz: string, after: number): number | null {
  const guess = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);
  const candidates = [...new Set([guess - offsetAt(guess - DAY_MS, tz), guess - offsetAt(guess + DAY_MS, tz)])];
  const exact = candidates.filter((t) => {
    const x = wallAt(t, tz);
    return x.y === w.y && x.mo === w.mo && x.d === w.d && x.h === w.h && x.mi === w.mi;
  });
  const pool = (exact.length ? exact : [Math.max(...candidates)]).filter((t) => t > after);
  return pool.length ? Math.min(...pool) : null;
}

function daysInMonth(y: number, mo: number): number {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

function dayMatches(c: Cron, y: number, mo: number, d: number): boolean {
  const dom = c.dom[d];
  const dow = c.dow[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
  if (c.domStar && c.dowStar) return true;
  if (c.domStar) return dow;
  if (c.dowStar) return dom;
  return dom || dow;
}

/** First instant strictly after `after` (ms) that matches, or null if none within 8 years. */
export function nextRun(c: Cron, tz: string, after: number): number | null {
  const start = Math.floor(after / 60_000) * 60_000 + 60_000;
  let { y, mo, d, h, mi } = wallAt(start, tz);
  const lastYear = y + 8;

  const nextMonth = () => {
    mo++;
    d = 1;
    h = 0;
    mi = 0;
    if (mo > 12) {
      mo = 1;
      y++;
    }
  };
  const nextDay = () => {
    d++;
    h = 0;
    mi = 0;
  };
  const nextHour = () => {
    h++;
    mi = 0;
    if (h > 23) nextDay();
  };
  const nextMinute = () => {
    mi++;
    if (mi > 59) nextHour();
  };

  for (let guard = 0; guard < 100_000 && y <= lastYear; guard++) {
    if (!c.month[mo]) nextMonth();
    else if (d > daysInMonth(y, mo)) nextMonth();
    else if (!dayMatches(c, y, mo, d)) nextDay();
    else if (!c.hour[h]) nextHour();
    else if (!c.minute[mi]) nextMinute();
    else {
      const t = wallToInstant({ y, mo, d, h, mi }, tz, after);
      if (t !== null) return t;
      nextMinute();
    }
  }
  return null;
}

/**
 * Last instant at or before `at` that matches, looking back at most `within`
 * ms; null if none. Used to tell when a late run was due. It looks back 2
 * hours first and widens from there, so frequent crons stay cheap.
 */
export function previousRun(c: Cron, tz: string, at: number, within = 8 * 86_400_000): number | null {
  for (let span = 2 * 3_600_000; ; span = Math.min(span * 4, within)) {
    let last: number | null = null;
    let t: number | null = at - span - 60_000;
    for (let guard = 0; guard < 2_000 && (t = nextRun(c, tz, t)) !== null && t <= at; guard++) last = t;
    if (last !== null || span >= within) return last;
  }
}

export function nextRuns(c: Cron, tz: string, after: number, count: number): number[] {
  const out: number[] = [];
  let t: number | null = after;
  while (out.length < count && (t = nextRun(c, tz, t)) !== null) out.push(t);
  return out;
}

// ---- human description ----

const pad = (n: number | string) => String(n).padStart(2, '0');
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
const isNum = (s: string) => /^\d+$/.test(s);

export function describeCron(expr: string): string {
  const c = parseCron(expr);
  const [m, h] = c.fields;
  const time = describeTime(m, h);
  const days = describeDays(c);
  if (!days) return time.startsWith('At') ? `${time}, every day` : time;
  return `${time}, ${days}`;
}

function describeTime(m: string, h: string): string {
  const step = (s: string) => /^\*\/(\d+)$/.exec(s)?.[1];
  if (m === '*' && h === '*') return 'Every minute';
  if (step(m) && h === '*') return `Every ${step(m)} minutes`;
  if (isNum(m) && h === '*') return Number(m) === 0 ? 'Every hour, on the hour' : `Every hour at :${pad(m)}`;
  if (isNum(m) && step(h)) return `Every ${step(h)} hours at :${pad(m)}`;
  if (isNum(m) && /^\d+(,\d+)*$/.test(h)) return `At ${h.split(',').map((x) => `${pad(x)}:${pad(m)}`).join(', ')}`;
  if (isNum(m) && /^\d+-\d+$/.test(h)) {
    const [a, b] = h.split('-');
    return `Every hour at :${pad(m)} from ${pad(a)}:00 to ${pad(b)}:${pad(m)}`;
  }
  if (step(m) && /^\d+(-\d+)?$/.test(h)) {
    const [a, b = a] = h.split('-');
    return `Every ${step(m)} minutes from ${pad(a)}:00 to ${pad(b)}:59`;
  }
  if (m === '*' && /^\d+(-\d+)?$/.test(h)) {
    const [a, b = a] = h.split('-');
    return `Every minute from ${pad(a)}:00 to ${pad(b)}:59`;
  }
  const ms = fieldValues(m, 0, 59);
  const hs = fieldValues(h, 0, 23);
  if (ms && hs) {
    if (hs.length === 24 && ms.length === 1) return ms[0] === 0 ? 'Every hour, on the hour' : `Every hour at :${pad(ms[0])}`;
    const hStep = evenStep(hs);
    const mStep = evenStep(ms);
    // e.g. "19 1/2": every 2 hours at :19, from 01:19 to 23:19
    if (ms.length === 1 && hStep && hs.length > 2) {
      const at = pad(ms[0]);
      return `Every ${hStep} hours at :${at}, from ${pad(hs[0])}:${at} to ${pad(hs[hs.length - 1])}:${at}`;
    }
    // e.g. "5/15 *": every 15 minutes, at :05, :20, :35 and :50
    if (hs.length === 24 && mStep && ms.length > 2) {
      const marks = ms.map((x) => `:${pad(x)}`);
      return ms.length <= 6 ? `Every ${mStep} minutes, at ${listText(marks)}` : `Every ${mStep} minutes from :${pad(ms[0])} to :${pad(ms[ms.length - 1])}`;
    }
    if (ms.length * hs.length <= 12) return `At ${hs.flatMap((hh) => ms.map((mm) => `${pad(hh)}:${pad(mm)}`)).join(', ')}`;
    return `At minute ${listText(ms.map(String))} past hour ${listText(hs.map(String))}`;
  }
  return `At minute ${m} past hour ${h}`;
}

/** The values a numeric minute or hour field matches, or null for anything fancier. */
function fieldValues(field: string, min: number, max: number): number[] | null {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const m = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const [, start, end, step] = m;
    const a = start === '*' ? min : Number(start);
    // "a/n" runs to the end of the range, like cron itself.
    const b = start === '*' ? max : end !== undefined ? Number(end) : step ? max : a;
    const by = step ? Number(step) : 1;
    if (!(by > 0) || a < min || b > max || a > b) return null;
    for (let v = a; v <= b; v += by) out.add(v);
  }
  return [...out].sort((x, y) => x - y);
}

/** The gap between consecutive values when it's always the same (and more than 1). */
function evenStep(vals: number[]): number | null {
  if (vals.length < 2) return null;
  const d = vals[1] - vals[0];
  return d > 1 && vals.every((v, i) => i === 0 || v - vals[i - 1] === d) ? d : null;
}

function listText(items: string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function describeDays(c: Cron): string {
  const [, , dom, mon, dow] = c.fields;
  const out: string[] = [];
  const dowText = c.dowStar ? '' : namedList(dow, (n) => DAY_NAMES[n % 7]);
  const domText = c.domStar ? '' : `on day ${dom.replace(/,/g, ', ')} of the month`;
  if (domText && dowText) out.push(`${domText} or on ${dowText}`);
  else if (domText) out.push(domText);
  else if (dowText) out.push(`on ${dowText}`);
  if (!mon.startsWith('*')) out.push(`in ${namedList(mon, (n) => MONTH_NAMES[n - 1])}`);
  return out.join(' ');
}

function namedList(field: string, name: (n: number) => string): string {
  const val = (tok: string, names: string[]) => {
    const i = names.indexOf(tok.toLowerCase());
    return i >= 0 ? i : Number(tok);
  };
  const isMonth = name(1) === 'January';
  const toNum = (tok: string) => (isMonth ? (MONTHS.includes(tok.toLowerCase()) ? val(tok, MONTHS) + 1 : Number(tok)) : val(tok, DAYS));
  return field
    .split(',')
    .map((part) => {
      const [range, stepBy] = part.split('/');
      if (range === '*') return `every ${stepBy}${isMonth ? ' months' : ' days'}`;
      const [a, b] = range.split('-');
      const text = b !== undefined ? `${name(toNum(a))} through ${name(toNum(b))}` : name(toNum(a));
      return stepBy ? `${text} (every ${stepBy})` : text;
    })
    .join(', ');
}
