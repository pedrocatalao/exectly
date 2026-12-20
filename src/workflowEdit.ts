// Small, surgical edits to a workflow file's `on:` block. The file is changed
// by splicing text at the positions the YAML parser reports, so comments,
// quoting and layout everywhere else stay exactly as they were. Every result
// is parsed again and checked before it can be saved.

import { isMap, isScalar, isSeq, parseDocument, type Node, type Pair } from 'yaml';
import { dispatchInfo } from './workflows.ts';

export type WorkflowChange = 'add_dispatch' | 'remove_schedule' | 'add_schedule';

/** For add_schedule: the cron to add, in GitHub's form (see toGithubCron), and its time zone. */
export interface CronToAdd {
  cron: string;
  timezone: string;
}

export class EditError extends Error {}

export function applyChange(text: string, change: WorkflowChange, add?: CronToAdd): string {
  if (change === 'add_schedule' && !add) throw new EditError('Which cron to add?');
  const out = change === 'add_dispatch' ? addDispatch(text) : change === 'add_schedule' ? addSchedule(text, add!) : removeSchedule(text);
  verify(text, out, change, add);
  return out;
}

function onPair(text: string): Pair<Node, Node | null> {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new EditError(`The workflow file doesn't parse: ${doc.errors[0].message}`);
  if (!isMap(doc.contents)) throw new EditError('The workflow file is not a YAML mapping');
  const pair = (doc.contents.items as Pair<Node, Node | null>[]).find((p) => isScalar(p.key) && (p.key.value === 'on' || p.key.value === true));
  if (!pair) throw new EditError('The workflow has no `on:` section');
  return pair;
}

const lineStart = (text: string, pos: number) => text.lastIndexOf('\n', pos - 1) + 1;
const indentAt = (text: string, pos: number) => /^[ \t]*/.exec(text.slice(lineStart(text, pos)))![0];

function addDispatch(text: string): string {
  const { value } = onPair(text);
  if (!value?.range) throw new EditError('The workflow has an empty `on:` section');
  const [start, end] = value.range;

  if (isMap(value)) {
    if (value.items.some((p) => isScalar(p.key) && p.key.value === 'workflow_dispatch')) throw new EditError('The workflow already has workflow_dispatch');
    if (value.flow) {
      const open = text.indexOf('{', start);
      const sep = value.items.length ? ' ' : '';
      const after = value.items.length ? ',' : '';
      return text.slice(0, open + 1) + `${sep}workflow_dispatch: {}${after}` + text.slice(open + 1);
    }
    const first = (value.items[0].key as Node).range![0];
    const at = lineStart(text, first);
    return text.slice(0, at) + `${indentAt(text, first)}workflow_dispatch:\n` + text.slice(at);
  }

  if (isSeq(value)) {
    if (value.items.some((i) => isScalar(i) && i.value === 'workflow_dispatch')) throw new EditError('The workflow already has workflow_dispatch');
    if (value.flow) {
      const close = text.lastIndexOf(']', end);
      return text.slice(0, close) + (value.items.length ? ', workflow_dispatch' : 'workflow_dispatch') + text.slice(close);
    }
    const first = (value.items[0] as Node).range![0];
    const at = lineStart(text, first);
    return text.slice(0, at) + `${indentAt(text, first)}- workflow_dispatch\n` + text.slice(at);
  }

  if (isScalar(value) && typeof value.value === 'string') {
    if (value.value === 'workflow_dispatch') throw new EditError('The workflow already has workflow_dispatch');
    return text.slice(0, start) + `[${text.slice(start, end)}, workflow_dispatch]` + text.slice(end);
  }
  throw new EditError("Couldn't read the workflow's `on:` section");
}

function removeSchedule(text: string): string {
  const { value } = onPair(text);
  if (!isMap(value)) throw new EditError('The workflow has no `schedule:` trigger');
  if (value.flow) throw new EditError('`on:` is written in { } style here; remove the schedule by hand');
  const pair = (value.items as Pair<Node, Node | null>[]).find((p) => isScalar(p.key) && p.key.value === 'schedule');
  if (!pair) throw new EditError('The workflow has no `schedule:` trigger');
  if (!value.items.some((p) => isScalar(p.key) && p.key.value === 'workflow_dispatch')) {
    throw new EditError('Add workflow_dispatch first, or nothing could start this workflow on time');
  }

  const keyStart = (pair.key as Node).range![0];
  let from = lineStart(text, keyStart);
  // Comment lines right above, at the same indent, describe the schedule too.
  const indent = indentAt(text, keyStart);
  while (from > 0) {
    const prev = lineStart(text, from - 1);
    const line = text.slice(prev, from - 1);
    if (!line.startsWith(indent + '#') || /^\s/.test(line.slice(indent.length))) break;
    from = prev;
  }
  let to = pair.value?.range ? pair.value.range[2] : (pair.key as Node).range![2];
  if (text[to - 1] !== '\n') {
    const nl = text.indexOf('\n', to);
    to = nl === -1 ? text.length : nl + 1;
  }
  return text.slice(0, from) + text.slice(to);
}

/**
 * GitHub's cron back in the file: a `- cron:` (with its `timezone:` unless UTC) at the end of the
 * `schedule:` list, or a new `schedule:` first under `on:`. Only a block-style `on:` mapping.
 */
function addSchedule(text: string, add: CronToAdd): string {
  const { value } = onPair(text);
  if (!isMap(value) || value.flow || !value.items.length) throw new EditError('`on:` is written in another style here; add the schedule by hand');
  const item = (indent: string) => `${indent}- cron: '${add.cron}'\n` + (add.timezone === 'UTC' ? '' : `${indent}  timezone: ${add.timezone}\n`);
  const lineEnd = (pos: number) => {
    const nl = text.indexOf('\n', pos);
    return nl === -1 ? text.length : nl + 1;
  };
  const pair = (value.items as Pair<Node, Node | null>[]).find((p) => isScalar(p.key) && p.key.value === 'schedule');
  if (pair) {
    const list = pair.value;
    if (!isSeq(list) || list.flow || !list.items.length) throw new EditError('`schedule:` is written in another style here; add the cron by hand');
    const first = list.items[0] as Node;
    const last = list.items[list.items.length - 1] as Node;
    const at = lineEnd(last.range![1] - 1);
    return text.slice(0, at) + (text[at - 1] === '\n' ? '' : '\n') + item(indentAt(text, first.range![0])) + text.slice(at);
  }
  const firstKey = (value.items[0].key as Node).range![0];
  const indent = indentAt(text, firstKey);
  const at = lineStart(text, firstKey);
  return text.slice(0, at) + `${indent}schedule:\n` + item(`${indent}  `) + text.slice(at);
}

/** The edit must do exactly what it says and leave everything outside `on:` alone. */
function verify(before: string, after: string, change: WorkflowChange, add?: CronToAdd): void {
  const a = parseDocument(before).toJS() as Record<string, unknown>;
  const b = parseDocument(after);
  if (b.errors.length) throw new EditError("Couldn't change this file safely; edit it by hand");
  const bj = b.toJS() as Record<string, unknown>;
  const strip = (o: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'on' && k !== 'true')));
  const was = dispatchInfo(before);
  const info = dispatchInfo(after);
  const did =
    change === 'add_dispatch'
      ? info.dispatchable
      : change === 'remove_schedule'
        ? info.dispatchable && !info.events.includes('schedule')
        : info.dispatchable === was.dispatchable &&
          info.crons.length === was.crons.length + 1 &&
          info.crons.some((c) => c.cron === add!.cron && c.timezone === add!.timezone);
  const ok = strip(a) === strip(bj) && did && sameExcept(was.events, info.events, change === 'add_dispatch' ? 'workflow_dispatch' : 'schedule');
  if (!ok) throw new EditError("Couldn't change this file safely; edit it by hand");
}

function sameExcept(before: string[], after: string[], changed: string): boolean {
  const norm = (l: string[]) => l.filter((e) => e !== changed).sort().join();
  return norm(before) === norm(after);
}
