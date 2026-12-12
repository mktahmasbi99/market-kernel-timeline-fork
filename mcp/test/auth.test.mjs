import test from 'node:test';
import assert from 'node:assert/strict';
import { createRemoteJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { CloudflareAccessAuthenticator, createAuthenticator } from '../dist/auth.js';

const issuer = 'https://marketkernel.cloudflareaccess.com';
const audience = 'mcp-app-audience';
const email = 'owner@example.test';
const keys = await generateKeyPair('RS256');
const publicJwk = { ...(await exportJWK(keys.publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };

async function signed(claims = {}) {
  return new SignJWT({ email, ...claims }).setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer(issuer).setAudience(audience).setSubject('owner-sub').setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
}

test('Cloudflare Access assertion verifies issuer, audience, identity and expiry', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => String(input).endsWith('/cdn-cgi/access/certs') ? new Response(JSON.stringify({ keys: [publicJwk] }), { headers: { 'content-type': 'application/json' } }) : originalFetch(input);
  try {
    const auth = new CloudflareAccessAuthenticator(issuer, audience, email);
    assert.equal((await auth.authenticate(new Headers({ 'cf-access-jwt-assertion': await signed() })))?.email, email);
    assert.equal(await auth.authenticate(new Headers()), null);
    assert.equal(await auth.authenticate(new Headers({ 'cf-access-jwt-assertion': await signed({ email: 'other@example.test' }) })), null);
    const wrongAudience = await new SignJWT({ email }).setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer(issuer).setAudience('other-app').setSubject('owner-sub').setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
    assert.equal(await auth.authenticate(new Headers({ 'cf-access-jwt-assertion': wrongAudience })), null);
  } finally { globalThis.fetch = originalFetch; }
});

test('Access authentication fails closed when configured incompletely', () => {
  assert.equal(createAuthenticator({}), null);
  assert.throws(() => createAuthenticator({ ACCESS_ISSUER: issuer }), /must be configured together/);
});
