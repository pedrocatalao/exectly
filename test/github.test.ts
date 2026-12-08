import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { appJwt, pemToPkcs8 } from '../src/github.ts';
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
