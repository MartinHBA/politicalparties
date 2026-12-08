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
  const modelResponse = await request('/api/model-polls');
  assert.equal(modelResponse.status, 200);
  assert.equal(modelResponse.headers.get('cache-control'), 'no-store');
  const { polls: models } = await modelResponse.json();
  assert.deepEqual([...new Set(models.map(p => p.agency))].sort(), ['AKO', 'Focus', 'IPSOS', 'NMS']);
  for (const model of models) {
    assert.match(model.published_on, /^\d{4}-\d{2}-\d{2}$/);
    const currentDate = rows.filter(row => row.agency === model.agency).map(row => {
      const [day, month, year] = row.date.split('.');
      return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    }).sort().at(-1);
    assert.ok(model.published_on >= currentDate, `${model.agency}: stale model poll`);
    if (model.available === false) {
      assert.deepEqual(model.parties, []);
      continue;
    }
    assert.ok(model.source.url.startsWith('https://'));
    assert.ok(model.parties.some(p => p.percent >= 7));
    assert.ok(model.parties.every(p => Number.isFinite(p.percent) && p.percent >= 0 && p.percent <= 100));
    if (model.parties.some(p => /Demokrati/.test(p.name) && p.coalition)) {
      assert.ok(!model.parties.some(p => ['PS', 'Demokrati'].includes(p.name)));
    }
  }
  for (const route of ['/', '/results', '/exclusions', '/percent', '/missing-page']) {
    const response = await request(route);
    assert.equal(response.status, route === '/missing-page' ? 404 : 200);
    const html = await response.text();
    assert.ok(html.includes('id="site-header"'), `${route}: shared navigation missing`);
    assert.ok(html.includes('id="site-footer"'), `${route}: shared footer missing`);
    assert.ok(html.includes(`/static/ui.css?v=${version}`), `${route}: wrong interface version`);
  }
  for (const asset of ['ui.css', 'ui.js', 'calculator.js', 'results.js', 'exclusions.js', 'model.js', 'export.js', 'analytics.js', 'newsletter.js', 'fonts/fonts.css']) {
    assert.equal((await request(`/static/${asset}?v=${version}`)).status, 200, asset);
  }
  for (const family of ['source-sans-3', 'source-serif-4']) {
    for (const subset of ['latin', 'latin-ext']) {
      const font = await request(`/static/fonts/${family}-${subset}-wght-normal.woff2`);
      assert.equal(font.status, 200);
      assert.ok((await font.arrayBuffer()).byteLength > 10000, 'Font asset is missing or incomplete');
    }
  }
  console.log(JSON.stringify({ ...health, base, verified: ['release', 'persistent_snapshot', 'oauth_discovery', 'mcp_auth_required', 'private_files', 'all_five_datasets', 'all_pages', 'model_poll_sources', 'ui_assets', 'local_fonts'] }));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
