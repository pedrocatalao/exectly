import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { appJwt, dispatchWorkflow, pemToPkcs8 } from '../src/github.ts';
import { b64urlDecode } from '../src/util.ts';

for (const type of ['pkcs1', 'pkcs8'] as const) {
  test(`signs an RS256 JWT with a ${type} key`, async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type, format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    assert.equal(privateKey.includes('BEGIN RSA PRIVATE KEY'), type === 'pkcs1');
    assert.ok(pemToPkcs8(privateKey).length > 1000);

    // Keys pasted into .dev.vars arrive with literal \n.
    const env = { GITHUB_CLIENT_ID: 'Iv23test', GITHUB_APP_PRIVATE_KEY: privateKey.replace(/\n/g, '\\n') } as never;
    const jwt = await appJwt(env);
    const [header, payload, sig] = jwt.split('.');
    const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
    assert.equal(claims.iss, 'Iv23test');
    assert.ok(claims.exp - claims.iat <= 600);

    const spki = publicKey.replace(/-----[A-Z ]+-----|\s/g, '');
    const key = await crypto.subtle.importKey(
      'spki',
      Uint8Array.from(atob(spki), (c) => c.charCodeAt(0)),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlDecode(sig), new TextEncoder().encode(`${header}.${payload}`));
    assert.ok(ok);
  });
}

test('dispatch asks for the API version that returns the run id, and reads it', async () => {
  const realFetch = globalThis.fetch;
  let sent: { url: string; headers: Record<string, string>; body: string } | null = null;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent = { url, headers: init.headers as Record<string, string>, body: String(init.body) };
    return new Response(JSON.stringify({ workflow_run_id: 42, run_url: 'https://api.github.com/x', html_url: 'https://github.com/o/r/actions/runs/42' }), { status: 200 });
  }) as typeof fetch;
  try {
    const r = await dispatchWorkflow('t', 'o', 'r', 7, 'main', { a: '1' });
    assert.deepEqual(r, { status: 200, error: null, runId: 42, htmlUrl: 'https://github.com/o/r/actions/runs/42' });
    assert.equal(sent!.url, 'https://api.github.com/repos/o/r/actions/workflows/7/dispatches');
    assert.equal(sent!.headers['x-github-api-version'], '2026-03-10');
    assert.deepEqual(JSON.parse(sent!.body), { ref: 'main', inputs: { a: '1' } });
  } finally {
    globalThis.fetch = realFetch;
  }
});
