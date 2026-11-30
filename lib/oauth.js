const { randomBytes, createHash, timingSafeEqual } = require('node:crypto');

const SCOPE = 'polls.manage';
const random = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('base64url');
const opaque = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const active = value => value && Number.isFinite(Date.parse(value.expires)) && Date.parse(value.expires) > Date.now();
const expires = seconds => new Date(Date.now() + seconds * 1000).toISOString();
function allowedRedirect(value) {
  return value === 'https://chatgpt.com/connector_platform_oauth_redirect' ||
    /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,200}$/.test(value);
}

class OAuth {
  constructor(store, env = process.env, options = {}) {
    this.store = store;
    this.base = env.PUBLIC_BASE_URL?.replace(/\/$/, '');
    this.tenant = env.AUTH_TENANT_ID;
    this.client = env.AUTH_CLIENT_ID;
    this.secret = env.AUTH_CLIENT_SECRET;
    this.owner = env.AUTH_OWNER_ID;
    this.fetch = options.fetch || fetch;
    this.verifyIdentity = options.verifyIdentity || this.verifyMicrosoft.bind(this);
    this.enabled = Boolean(this.base && this.tenant && this.client && this.secret && this.owner);
    if (this.base && (!/^https:\/\/[^/?#]+$/.test(this.base) || new URL(this.base).username)) throw new Error('PUBLIC_BASE_URL must be an HTTPS origin');
    for (const id of [this.tenant, this.client, this.owner]) {
      if (id && !/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Invalid Microsoft identity configuration');
    }
  }
  metadata() {
    return { issuer: this.base, authorization_endpoint: `${this.base}/oauth/authorize`, token_endpoint: `${this.base}/oauth/token`,
      registration_endpoint: `${this.base}/oauth/register`, response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'], scopes_supported: [SCOPE], authorization_response_iss_parameter_supported: true };
  }
  resourceMetadata() {
    return { resource: `${this.base}/mcp`, authorization_servers: [this.base], scopes_supported: [SCOPE], bearer_methods_supported: ['header'] };
  }
  async register(input) {
    const redirects = input.redirect_uris;
    if (!Array.isArray(redirects) || !redirects.length || redirects.length > 4 || !redirects.every(allowedRedirect)) return this.error('invalid_redirect_uri');
    if (input.token_endpoint_auth_method && input.token_endpoint_auth_method !== 'none') return this.error('invalid_client_metadata');
    const day = new Date().toISOString().slice(0, 10);
    const key = `oauth/limits/${day}`;
    const current = await this.store.read(key);
    const count = current?.value?.count || 0;
    if (count >= 30) return { status: 429, body: { error: 'slow_down' } };
    await this.store.write(key, { count: count + 1, expires: expires(86400 * 2) }, current?.etag || null);
    const registration = { client_id: random(), client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: 'Political Polls ChatGPT', redirect_uris: redirects, token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };
    await this.store.write(`oauth/clients/${registration.client_id}`, registration);
    return { status: 201, body: registration };
  }
  async authorize(q) {
    if (!opaque(q.client_id)) return this.error('invalid_client');
    const registration = (await this.store.read(`oauth/clients/${q.client_id}`))?.value;
    if (!registration?.redirect_uris.includes(q.redirect_uri)) return this.error('invalid_client');
    if (q.response_type !== 'code' || q.code_challenge_method !== 'S256' || !opaque(q.code_challenge) ||
      q.scope !== SCOPE || q.resource !== `${this.base}/mcp`) return this.error('invalid_request');
    const state = random();
    const session = { client_id: q.client_id, redirect_uri: q.redirect_uri, state: q.state || '', challenge: q.code_challenge,
      nonce: random(), microsoft_verifier: random(), expires: expires(600) };
    await this.store.write(`oauth/login/${hash(state)}`, session);
    const url = new URL(`https://login.microsoftonline.com/${this.tenant}/oauth2/v2.0/authorize`);
    url.search = new URLSearchParams({ client_id: this.client, response_type: 'code', redirect_uri: `${this.base}/oauth/microsoft/callback`,
      response_mode: 'query', scope: 'openid profile', state, nonce: session.nonce, code_challenge: hash(session.microsoft_verifier), code_challenge_method: 'S256' });
    return { status: 302, location: url.href };
  }
  async callback(q) {
    if (!opaque(q.state)) return this.error('invalid_request');
    const session = await this.store.take(`oauth/login/${hash(q.state)}`);
    if (!active(session)) return this.error('invalid_request');
    if (q.error) return this.redirect(session, { error: 'access_denied' });
    try {
      if (!q.code) return this.redirect(session, { error: 'access_denied' });
      const response = await this.fetch(`https://login.microsoftonline.com/${this.tenant}/oauth2/v2.0/token`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', client_id: this.client, client_secret: this.secret,
          code: q.code, redirect_uri: `${this.base}/oauth/microsoft/callback`, code_verifier: session.microsoft_verifier }),
      });
      if (!response.ok) return this.redirect(session, { error: 'access_denied' });
      const tokens = await response.json();
      await this.verifyIdentity(tokens.id_token, session.nonce);
      const code = random();
      await this.store.write(`oauth/codes/${hash(code)}`, { client_id: session.client_id, redirect_uri: session.redirect_uri,
        challenge: session.challenge, expires: expires(120) });
      return this.redirect(session, { code });
    } catch { return this.redirect(session, { error: 'access_denied' }); }
  }
  async verifyMicrosoft(token, nonce) {
    const { jwtVerify, createRemoteJWKSet } = await import('jose');
    this.keys ||= createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${this.tenant}/discovery/v2.0/keys`));
    const { payload } = await jwtVerify(token, this.keys, {
      algorithms: ['RS256'], issuer: `https://login.microsoftonline.com/${this.tenant}/v2.0`, audience: this.client,
      requiredClaims: ['exp', 'iat', 'oid', 'tid', 'nonce'],
    });
    if (payload.oid !== this.owner || payload.tid !== this.tenant || payload.nonce !== nonce || payload.iat > Date.now() / 1000 + 60) {
      throw new Error('Microsoft owner verification failed');
    }
  }
  async token(q) {
    if (q.resource !== `${this.base}/mcp`) return this.error('invalid_target');
    if (!opaque(q.client_id)) return this.error('invalid_client');
    if (q.grant_type === 'authorization_code') {
      if (!opaque(q.code)) return this.error('invalid_grant');
      const code = await this.store.take(`oauth/codes/${hash(q.code)}`);
      const verifier = q.code_verifier || '';
      if (!active(code) || code.client_id !== q.client_id || code.redirect_uri !== q.redirect_uri ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !timingSafeEqual(Buffer.from(code.challenge), Buffer.from(hash(verifier)))) return this.error('invalid_grant');
    } else if (q.grant_type === 'refresh_token') {
      if (!opaque(q.refresh_token)) return this.error('invalid_grant');
      const refresh = await this.store.take(`oauth/refresh/${hash(q.refresh_token)}`);
      if (!active(refresh) || refresh.client_id !== q.client_id || (q.scope && q.scope !== SCOPE)) return this.error('invalid_grant');
    } else return this.error('unsupported_grant_type');
    const access = random(); const refresh = random();
    await this.store.write(`oauth/access/${hash(access)}`, { client_id: q.client_id, resource: `${this.base}/mcp`, scope: SCOPE, expires: expires(3600) });
    await this.store.write(`oauth/refresh/${hash(refresh)}`, { client_id: q.client_id, expires: expires(30 * 86400) });
    return { status: 200, body: { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600, scope: SCOPE } };
  }
  async authenticated(header) {
    if (typeof header !== 'string' || !/^Bearer [A-Za-z0-9_-]{43}$/.test(header)) return false;
    const token = (await this.store.read(`oauth/access/${hash(header.slice(7))}`))?.value;
    return Boolean(active(token) && token.resource === `${this.base}/mcp` && token.scope === SCOPE);
  }
  error(error) { return { status: 400, body: { error } }; }
  redirect(session, params) {
    const url = new URL(session.redirect_uri);
    url.search = new URLSearchParams({ ...params, state: session.state, iss: this.base });
    return { status: 302, location: url.href };
  }
}

function mountOAuth(app, oauth) {
  const rate = new Map();
  const handler = method => async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    if (!oauth.enabled) return res.status(503).json({ error: 'oauth_not_configured' });
    const key = req.ip;
    const now = Date.now();
    if (rate.size > 2000) for (const [ip, bucket] of rate) if (now - bucket.start > 600000) rate.delete(ip);
    let bucket = rate.get(key);
    if (!bucket || now - bucket.start > 600000) { bucket = { start: now, count: 0 }; rate.set(key, bucket); }
    if (++bucket.count > 60) return res.status(429).json({ error: 'slow_down' });
    const params = req.method === 'GET' ? req.query : req.body;
    if (!params || typeof params !== 'object' || (method !== 'register' && Object.values(params).some(value => typeof value !== 'string' || value.length > 4096))) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    try {
      const reply = await oauth[method](params);
      if (reply.location) return res.redirect(reply.status, reply.location);
      return res.status(reply.status).json(reply.body);
    } catch (error) {
      console.error('OAuth request failed:', error.code || error.name);
      return res.status(error.code === 'CONFLICT' ? 429 : 503).json({ error: 'temporarily_unavailable' });
    }
  };
  app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (req, res) => {
    if (!oauth.enabled) return res.status(503).json({ error: 'oauth_not_configured' });
    res.json(oauth.resourceMetadata());
  });
  app.get('/.well-known/oauth-authorization-server', (req, res) => {
    if (!oauth.enabled) return res.status(503).json({ error: 'oauth_not_configured' });
    res.json(oauth.metadata());
  });
  app.post('/oauth/register', handler('register'));
  app.get('/oauth/authorize', handler('authorize'));
  app.get('/oauth/microsoft/callback', handler('callback'));
  app.post('/oauth/token', handler('token'));
}

module.exports = { OAuth, mountOAuth, SCOPE, hash };
