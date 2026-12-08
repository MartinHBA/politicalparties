const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { hash } = require('../lib/oauth');
const { createStore } = require('../lib/store');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

test('HTTP integration: OAuth discovery, protected MCP, publication and CSV/UI all use the same persisted snapshot', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-http-'));
  const keys = ['POLLS_DATA_DIR', 'PUBLIC_BASE_URL', 'AUTH_TENANT_ID', 'AUTH_CLIENT_ID', 'AUTH_CLIENT_SECRET', 'AUTH_OWNER_ID'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { POLLS_DATA_DIR: directory, PUBLIC_BASE_URL: 'https://polls.example.com',
    AUTH_TENANT_ID: '11111111-1111-1111-1111-111111111111', AUTH_CLIENT_ID: '22222222-2222-2222-2222-222222222222',
    AUTH_OWNER_ID: '33333333-3333-3333-3333-333333333333', AUTH_CLIENT_SECRET: 'test-only' });
  const { app, repository, oauth } = require('../server');
  repository.now = () => new Date('2026-11-30T07:00:00Z');
  const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  });

  await t.test('public health, discovery and existing coalition calculator still work', async () => {
    assert.equal((await (await fetch(`${base}/health`)).json()).status, 'ok');
    const metadata = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.equal(metadata.resource, 'https://polls.example.com/mcp');
    assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
    const response = await fetch(`${base}/submit`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ parties: JSON.stringify([{ name: 'PS', seats: 80 }, { name: 'SMER-SD', seats: 70 }]) }) });
    const combinations = await response.json();
    assert.ok(combinations.some(combo => combo.totalSeats === 80));
  });

  await t.test('private files and credentials are never accessible through the website', async () => {
    for (const file of ['server.js', 'package.json', 'lib/oauth.js', '.local/data/polls/current.json']) {
      assert.equal((await fetch(`${base}/${file}`)).status, 404, file);
    }
  });

  const access = randomBytes(32).toString('base64url');
  await oauth.store.write(`oauth/access/${hash(access)}`, { resource: 'https://polls.example.com/mcp', scope: 'polls.manage', expires: new Date(Date.now() + 3600000).toISOString() });
  const authorization = `Bearer ${access}`;
  const client = new Client({ name: 'integration-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization } } }));
  t.after(() => client.close());

  await t.test('SDK lists real tools and returns current instructions including electoral coalitions', async () => {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 5);
    const result = await client.callTool({ name: 'get_instructions', arguments: {} });
    assert.match(result.structuredContent.instructions, /PS \+ Demokrati/);
  });

  await t.test('an authenticated MCP write immediately updates fetch, page dropdown and downloaded CSV', async () => {
    const poll = { agency: 'NMS', published_on: '2026-11-29', source: { url: 'https://example.com/poll', title: 'Nový prieskum',
      publisher: 'Denná tlač', evidence: 'NMS 29. novembra: PS + Demokrati získava 80 mandátov, SMER-SD získava 70 mandátov.' },
    parties: [{ name: 'PS + Demokrati', seats: 80 }, { name: 'SMER-SD', seats: 70 }],
    percentages: [{ name: 'PS + Demokrati', percent: 40 }, { name: 'SMER-SD', percent: 30 }, { name: 'SNS', percent: 4 }] };
    const preview = await client.callTool({ name: 'validate_poll', arguments: { poll } });
    assert.equal(preview.structuredContent.outcome, 'READY');
    const published = await client.callTool({ name: 'publish_poll', arguments: { poll, expected_revision: preview.structuredContent.revision } });
    assert.equal(published.structuredContent.publication_receipt.state, 'PUBLISHED');
    const current = await (await fetch(`${base}/fetch?source=${encodeURIComponent('NMS - 29.11.2026')}`)).json();
    assert.equal(current.parties[0].name, 'PS + Demokrati');
    assert.equal(current.parties[0].seats, 80);
    assert.match(current.creditInfo, /https:\/\/example.com\/poll/);
    assert.match(await (await fetch(base)).text(), /NMS - 29.11.2026/);
    assert.match(await (await fetch(`${base}/PollsSeats.csv`)).text(), /29.11.2026,NMS,PS \+ Demokrati,80/);
    const modelsResponse = await fetch(`${base}/api/model-polls`);
    assert.equal(modelsResponse.headers.get('cache-control'), 'no-store');
    const models = (await modelsResponse.json()).polls;
    const nmsModel = models.find(p => p.agency === 'NMS');
    assert.equal(nmsModel.published_on, '2026-11-29');
    assert.equal(nmsModel.parties.find(p => p.name === 'PS + Demokrati').percent, 40);
    assert.equal(nmsModel.parties.find(p => p.name === 'PS + Demokrati').coalition, true);
    assert.equal(nmsModel.parties.find(p => p.name === 'SNS').percent, 4);
    assert.ok(!nmsModel.parties.some(p => ['PS', 'Demokrati'].includes(p.name)));
    assert.equal(nmsModel.parties.find(p => p.name === 'KDH').percent, 0);
    const check = await client.callTool({ name: 'record_check', arguments: { agency: 'NMS', outcome: 'UPDATED', urls: ['https://example.com/poll'], notes: 'Novší prieskum bol overený a publikovaný.' } });
    assert.equal(check.structuredContent.check_receipt.outcome, 'UPDATED');
    const status = await client.callTool({ name: 'get_current_polls', arguments: {} });
    assert.equal(status.structuredContent.checks[0].outcome, 'UPDATED');
    const invalid = structuredClone(poll); invalid.parties[0].seats = 79;
    assert.equal((await client.callTool({ name: 'publish_poll', arguments: { poll: invalid, expected_revision: 1 } })).isError, true);
    assert.equal((await repository.status()).revision, 1);
  });

  await t.test('the model exposes the current seat-only poll and becomes editable after percentage enrichment', async () => {
    repository.now = () => new Date('2026-12-08T07:00:00Z');
    const poll = { agency: 'AKO', published_on: '2026-12-02', source: { url: 'https://example.com/ako',
      title: 'Nový prieskum AKO', publisher: 'Testovací zdroj', evidence: 'AKO 2. decembra: PS získava 80 mandátov a SMER-SD získava 70 mandátov.' },
      parties: [{ name: 'PS', seats: 80 }, { name: 'SMER-SD', seats: 70 }] };
    await repository.publish(poll, 1);
    assert.match(await (await fetch(base)).text(), /AKO - 02.12.2026/);
    let ako = (await (await fetch(`${base}/api/model-polls`)).json()).polls.find(p => p.agency === 'AKO');
    assert.equal(ako.id, 'AKO:2026-12-02');
    assert.equal(ako.available, false);
    assert.deepEqual(ako.parties, []);
    poll.percentages = [{ name: 'PS', percent: 40 }, { name: 'SMER-SD', percent: 30 }];
    await repository.publish(poll, 2);
    ako = (await (await fetch(`${base}/api/model-polls`)).json()).polls.find(p => p.agency === 'AKO');
    assert.equal(ako.available, true);
    assert.equal(ako.parties.find(p => p.name === 'PS').percent, 40);
  });

  await t.test('hostile browser origins and unsupported MCP methods are rejected', async () => {
    assert.equal((await fetch(`${base}/mcp`, { headers: { authorization, origin: 'https://attacker.example' } })).status, 403);
    assert.equal((await fetch(`${base}/mcp`, { headers: { authorization } })).status, 405);
  });
});

test('Azure cannot silently fall back to a local seed file when persistent storage is missing', () => {
  assert.throws(() => createStore({ WEBSITE_SITE_NAME: 'politicalparties' }), /persistent/);
});
