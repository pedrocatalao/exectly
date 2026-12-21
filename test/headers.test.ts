import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SECURITY_HEADERS, withSecurityHeaders } from '../src/headers.ts';

test('static files get the same security headers as the Worker', () => {
  const file = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
  const lines = file.split('\n').filter((l) => /^\s+\S/.test(l));
  const fromFile = Object.fromEntries(lines.map((l) => l.trim().split(/:\s(.*)/s).slice(0, 2)));
  assert.deepEqual(fromFile, SECURITY_HEADERS);
});

test('a redirect gets them, and its own headers stay', () => {
  const res = withSecurityHeaders(Response.redirect('https://exectly.at/', 301));
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), 'https://exectly.at/');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
});
