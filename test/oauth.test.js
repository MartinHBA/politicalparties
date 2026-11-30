const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FileStore } = require('../lib/store');
const { OAuth, SCOPE, hash } = require('../lib/oauth');
const { randomBytes } = require('node:crypto');

const env = {
  PUBLIC_BASE_URL: 'https://polls.example.com', AUTH_TENANT_ID: '11111111-1111-1111-1111-111111111111',
  AUTH_CLIENT_ID: '22222222-2222-2222-2222-222222222222', AUTH_OWNER_ID: '33333333-3333-3333-3333-333333333333',
  AUTH_CLIENT_SECRET: 'test-only-not-a-real-secret',
};
function fixture(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-oauth-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new FileStore(directory);
  const oauth = new OAuth(store, env, { fetch: async () => ({ ok: true, json: async () => ({ id_token: 'test-id-token' }) }),
    verifyIdentity: async () => {}, ...overrides });
  return { store, oauth };
}
async function login(oauth) {
  const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const registration = await oauth.register({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
  const verifier = randomBytes(32).toString('base64url');
  const q = { client_id: registration.body.client_id, redirect_uri: redirect, response_type: 'code', scope: SCOPE,
    resource: `${env.PUBLIC_BASE_URL}/mcp`, code_challenge_method: 'S256', code_challenge: hash(verifier), state: 'chatgpt-state' };
  const authorize = await oauth.authorize(q);
  const state = new URL(authorize.location).searchParams.get('state');
  const callback = await oauth.callback({ state, code: 'microsoft-test-code' });
  return { q, verifier, state, callback, code: new URL(callback.location).searchParams.get('code') };
}

test('owner login, audience-bound access, refresh rotation and single-use codes', async t => {
  const { oauth } = fixture(t);
  const { q, verifier, state, code, callback } = await login(oauth);
  assert.equal(new URL(callback.location).searchParams.get('iss'), env.PUBLIC_BASE_URL);
  assert.equal(new URL(callback.location).searchParams.get('state'), 'chatgpt-state');
  assert.equal((await oauth.callback({ state, code: 'replay' })).status, 400);
  const request = { grant_type: 'authorization_code', client_id: q.client_id, redirect_uri: q.redirect_uri,
    code, code_verifier: verifier, resource: q.resource };
  assert.equal((await oauth.token({ ...request, resource: 'https://different.example/mcp' })).body.error, 'invalid_target');
  const result = await oauth.token(request);
  assert.equal(result.status, 200);
  assert.equal(await oauth.authenticated(`Bearer ${result.body.access_token}`), true);
  assert.equal((await oauth.token(request)).body.error, 'invalid_grant');
  const refresh = { grant_type: 'refresh_token', client_id: q.client_id, refresh_token: result.body.refresh_token, resource: q.resource };
  assert.equal((await oauth.token(refresh)).status, 200);
  assert.equal((await oauth.token(refresh)).body.error, 'invalid_grant');
  assert.equal(await oauth.authenticated('Bearer invalid'), false);
});

test('PKCE, registered redirects and scopes are mandatory; wrong verifier consumes the code', async t => {
  const { oauth } = fixture(t);
  assert.equal((await oauth.register({ redirect_uris: ['https://attacker.example/callback'] })).status, 400);
  const { q, code } = await login(oauth);
  assert.equal((await oauth.authorize({ ...q, redirect_uri: 'https://attacker.example' })).status, 400);
  assert.equal((await oauth.authorize({ ...q, code_challenge_method: 'plain' })).status, 400);
  assert.equal((await oauth.authorize({ ...q, scope: 'admin' })).status, 400);
  const request = { grant_type: 'authorization_code', client_id: q.client_id, redirect_uri: q.redirect_uri,
    code, code_verifier: randomBytes(32).toString('base64url'), resource: q.resource };
  assert.equal((await oauth.token(request)).body.error, 'invalid_grant');
  assert.equal((await oauth.token(request)).body.error, 'invalid_grant');
});

test('failed Microsoft identity verification never grants downstream access', async t => {
  const { oauth } = fixture(t, { verifyIdentity: async () => { throw new Error('not the owner'); } });
  const { callback, code } = await login(oauth);
  assert.equal(code, null);
  assert.equal(new URL(callback.location).searchParams.get('error'), 'access_denied');
});

test('token expiry and audience are checked at every tool request', async t => {
  const { oauth, store } = fixture(t);
  const access = randomBytes(32).toString('base64url');
  const record = await store.write(`oauth/access/${hash(access)}`, { resource: `${env.PUBLIC_BASE_URL}/mcp`, scope: SCOPE, expires: '2000-01-01T00:00:00Z' });
  assert.equal(await oauth.authenticated(`Bearer ${access}`), false);
  await store.write(`oauth/access/${hash(access)}`, { resource: 'https://another.example/mcp', scope: SCOPE, expires: '2099-01-01T00:00:00Z' }, record.etag);
  assert.equal(await oauth.authenticated(`Bearer ${access}`), false);
});

test('Microsoft JWT verification rejects wrong owners and invalid signatures', async t => {
  const { oauth } = fixture(t);
  // Test the real verifier with a locally controlled JWKS, without Microsoft network calls.
  const { generateKeyPair, SignJWT, createLocalJWKSet, exportJWK } = await import('jose');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  oauth.keys = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'test' }] });
  const sign = (claims = {}) => new SignJWT({ oid: env.AUTH_OWNER_ID, tid: env.AUTH_TENANT_ID, nonce: 'test-nonce', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer(`https://login.microsoftonline.com/${env.AUTH_TENANT_ID}/v2.0`)
    .setAudience(env.AUTH_CLIENT_ID).setIssuedAt().setExpirationTime('1h').sign(privateKey);
  await oauth.verifyMicrosoft(await sign(), 'test-nonce');
  await assert.rejects(oauth.verifyMicrosoft(await sign({ oid: 'somebody-else' }), 'test-nonce'));
  await assert.rejects(oauth.verifyMicrosoft(await sign(), 'wrong-nonce'));
  const valid = await sign();
  const parts = valid.split('.'); parts[2] = `${parts[2][0] === 'A' ? 'B' : 'A'}${parts[2].slice(1)}`;
  await assert.rejects(oauth.verifyMicrosoft(parts.join('.'), 'test-nonce'));
});
