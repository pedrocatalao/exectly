import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('the page’s fingerprint changes when, and only when, one of its files does', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'exectly-'));
  t.after(() => rmSync(dir, { recursive: true }));
  cpSync('public', join(dir, 'public'), { recursive: true });
  cpSync('scripts/page-version.mjs', join(dir, 'scripts/page-version.mjs'));
  const version = () => {
    execFileSync(process.execPath, [join(dir, 'scripts/page-version.mjs')]);
    return readFileSync(join(dir, 'public/version.txt'), 'utf8').trim();
  };
  const first = version();
  assert.match(first, /^[0-9a-f]{64}$/); // what public/js/version.js accepts
  assert.equal(version(), first);
  writeFileSync(join(dir, 'public/js/core.js'), '// changed');
  assert.notEqual(version(), first);
});
