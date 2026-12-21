// What tells apart schedules of one workflow: their tags, and the inputs they
// set to something other than the workflow's defaults. Shown on each schedule's
// line in the list and in its notifications.

import { MAX_TAGS, MAX_TAG_LENGTH } from '../public/shared/rules.js';
import { HttpError } from './util.ts';
import type { WorkflowInput } from './workflows.ts';

const TAG = /^[\p{L}\p{N}][\p{L}\p{N} ._:/+#@-]*$/u;

/** A schedule's tags from the request body: trimmed, deduplicated ignoring case, in the order given. */
export function validTags(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, 'tags must be a list');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== 'string') throw new HttpError(400, 'Each tag must be text');
    const tag = item.trim().replace(/\s+/g, ' ');
    if (!tag) continue;
    if (tag.length > MAX_TAG_LENGTH) throw new HttpError(400, `A tag can be at most ${MAX_TAG_LENGTH} characters`);
    if (!TAG.test(tag)) throw new HttpError(400, 'Tags use letters, numbers, spaces and - _ . / : + # @');
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  if (out.length > MAX_TAGS) throw new HttpError(400, `A schedule can have at most ${MAX_TAGS} tags`);
  return out;
}

/**
 * The inputs whose value isn't what the workflow would use without it, in the
 * workflow's order. An input with no default counts as changed once it has a
 * value (a boolean's default is false). Inputs the workflow doesn't declare,
 * or all of them when its file couldn't be read (`specs` null), count too.
 */
export function changedInputs(values: Record<string, string>, specs: Record<string, WorkflowInput> | null): string[] {
  if (!specs) return Object.keys(values);
  const out: string[] = [];
  for (const [name, spec] of Object.entries(specs)) {
    const v = values[name];
    if (v === undefined) continue;
    const def = spec.default ?? (spec.type === 'boolean' ? 'false' : null);
    if (def === null ? v !== '' : v !== def) out.push(name);
  }
  for (const name of Object.keys(values)) if (!(name in specs)) out.push(name);
  return out;
}

const MAX_VALUE = 40;

/** `name: value` for each changed input, the value on one line and cut short. */
export function inputPairs(values: Record<string, string>, changed: string[]): string[] {
  return changed
    .filter((k) => k in values)
    .map((k) => {
      const v = values[k].replace(/\s+/g, ' ').trim();
      return `${k}: ${v.length > MAX_VALUE ? `${v.slice(0, MAX_VALUE - 1)}…` : v}`;
    });
}

/** A notification's last line: the tags, then the changed inputs. Null when there's neither. */
export function detailLine(tags: string[], values: Record<string, string>, changed: string[]): string | null {
  const parts = [...tags, ...inputPairs(values, changed)];
  return parts.length ? parts.join(' · ') : null;
}

/** JSON from a column that should hold an array or object, without throwing on a bad value. */
export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  try {
    const v = JSON.parse(text || '');
    return v && typeof v === 'object' ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}
