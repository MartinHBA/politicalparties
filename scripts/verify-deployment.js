const assert = require('node:assert/strict');
const { parse } = require('csv-parse/sync');
const { version } = require('../package.json');

async function main() {
  const base = process.argv[2]?.replace(/\/$/, '');
  const expectedCommit = process.argv[3];
  if (!base || new URL(base).protocol !== 'https:') throw new Error('Usage: node scripts/verify-deployment.js https://app.azurewebsites.net [commit]');
  const request = path => fetch(`${base}${path}`, { signal: AbortSignal.timeout(30000), redirect: 'error' });
  const healthResponse = await request('/health');
  assert.equal(healthResponse.status, 200);
  const health = await healthResponse.json();
  assert.equal(health.version, version);
  assert.equal(health.mcp_configured, true);
  if (expectedCommit) assert.equal(health.commit, expectedCommit);
  const metadata = await (await request('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(metadata.resource, `${base}/mcp`);
  const oauth = await (await request('/.well-known/oauth-authorization-server')).json();
  assert.equal(oauth.issuer, base);
  assert.ok(oauth.code_challenge_methods_supported.includes('S256'));
  const unauthorized = await request('/mcp');
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers.get('www-authenticate'), /oauth-protected-resource/);
  for (const file of ['/server.js', '/lib/oauth.js', '/.local/data/polls/current.json']) assert.equal((await request(file)).status, 404);
  const rows = parse(await (await request('/PollsSeats.csv')).text(), { columns: true, skip_empty_lines: true });
  for (const agency of ['NMS', 'IPSOS', 'AKO', 'Focus', 'Voľby NRSR']) {
    const poll = rows.filter(row => row.agency === agency);
    assert.ok(poll.length > 0, agency);
    assert.equal(new Set(poll.map(row => row.date)).size, 1);
    assert.equal(poll.reduce((sum, row) => sum + Number(row.seat), 0), 150);
    const response = await request(`/fetch?source=${encodeURIComponent(`${agency} - ${poll[0].date}`)}`);
    const data = await response.json();
    assert.equal(data.parties.reduce((sum, row) => sum + row.seats, 0), 150);
  }
  assert.equal((await request('/')).status, 200);
  console.log(JSON.stringify({ ...health, base, verified: ['release', 'persistent_snapshot', 'oauth_discovery', 'mcp_auth_required', 'private_files', 'all_five_datasets', 'website'] }));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
