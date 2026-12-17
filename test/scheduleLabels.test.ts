import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatNotice } from '../src/notify.ts';
import { changedInputs, detailLine, inputPairs, parseJson, validTags } from '../src/scheduleLabels.ts';
import type { WorkflowInput } from '../src/workflows.ts';

const input = (type: WorkflowInput['type'], def: string | null, required = false): WorkflowInput => ({ description: '', required, default: def, type, options: [] });

test('tags are trimmed, deduplicated ignoring case and limited', () => {
  assert.deepEqual(validTags([' prod ', 'eu  west', 'Prod', '', 'v2.4/rc-1']), ['prod', 'eu west', 'v2.4/rc-1']);
  assert.deepEqual(validTags(undefined), []);
  assert.throws(() => validTags('prod'), /list/);
  assert.throws(() => validTags([1]), /text/);
  assert.throws(() => validTags(['x'.repeat(25)]), /24/);
  assert.throws(() => validTags(['-lead']), /letters/);
  assert.throws(() => validTags(['a<b']), /letters/);
  assert.throws(() => validTags(['a', 'b', 'c', 'd', 'e', 'f']), /5 tags/);
  assert.deepEqual(validTags(['a', 'b', 'c', 'd', 'e', 'A']), ['a', 'b', 'c', 'd', 'e']);
});

test('only inputs that differ from the workflow’s defaults count as changed', () => {
  const specs = {
    server: input('choice', null, true),
    version: input('string', 'latest'),
    dry_run: input('boolean', null),
    verbose: input('boolean', 'true'),
    notes: input('string', null),
  };
  assert.deepEqual(changedInputs({ server: 'eu-2', version: 'latest', dry_run: 'false', verbose: 'true' }, specs), ['server']);
  assert.deepEqual(changedInputs({ version: '2.4.0', dry_run: 'true', verbose: 'false', notes: '' }, specs), ['version', 'dry_run', 'verbose']);
  // In the workflow's order, then any it doesn't declare.
  assert.deepEqual(changedInputs({ extra: 'x', version: '1', server: 'us-1' }, specs), ['server', 'version', 'extra']);
  // The workflow couldn't be read: everything set counts.
  assert.deepEqual(changedInputs({ a: '1', b: '2' }, null), ['a', 'b']);
});

test('the detail line: tags, then changed inputs, on one line and short', () => {
  const values = { server: 'eu-2', version: 'latest', notes: 'first line\nsecond   line', long: 'x'.repeat(60) };
  assert.deepEqual(inputPairs(values, ['server', 'notes', 'gone']), ['server: eu-2', 'notes: first line second line']);
  assert.equal(inputPairs(values, ['long'])[0], `long: ${'x'.repeat(39)}…`);
  assert.equal(detailLine(['prod', 'eu'], values, ['server']), 'prod · eu · server: eu-2');
  assert.equal(detailLine([], values, ['server']), 'server: eu-2');
  assert.equal(detailLine(['prod'], values, []), 'prod');
  assert.equal(detailLine([], values, []), null);
});

test('notifications end with the detail line, escaped like the rest', () => {
  const n = { event: 'failed' as const, workflow: 'Deploy', repo: 'acme/infra', ref: 'main', number: 412, seconds: 190, url: 'https://github.com/acme/infra/actions/runs/1' };
  assert.equal(
    formatNotice('slack', { ...n, details: 'prod · server: a<b' }),
    '❌ *Deploy* failed\nacme/infra · #412 · main · ran 3m 10s · <https://github.com/acme/infra/actions/runs/1|Open run on GitHub>\nprod · server: a&lt;b',
  );
  assert.ok(formatNotice('gchat', { ...n, details: 'server: a<b' }).endsWith('\nserver: a‹b'));
  assert.ok(!formatNotice('slack', { ...n, details: null }).includes('\n\n'));
  assert.equal(formatNotice('slack', n).split('\n').length, 2);
});

test('stored JSON is read without throwing', () => {
  assert.deepEqual(parseJson('["a"]', []), ['a']);
  assert.deepEqual(parseJson('', []), []);
  assert.deepEqual(parseJson('nope', {}), {});
  assert.deepEqual(parseJson('3', []), []);
});
