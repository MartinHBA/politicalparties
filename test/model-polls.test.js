const test = require('node:test');
const assert = require('node:assert/strict');
const { modelPolls } = require('../lib/model-polls');
const presets = require('../lib/model-poll-presets.json');

const state = { colors: { PS: '#5db5ba', Demokrati: '#c501ff', 'OĽANO': '#5b8f29', 'Slovensko(OĽANO)': '#5b8f29', 'EXTRA': '#808080' } };

test('all four verified poll presets retain their source percentages, including parties below threshold', () => {
  const polls = modelPolls(state);
  assert.equal(polls.length, 4);
  for (const preset of presets) {
    const poll = polls.find(p => p.agency === preset.agency);
    assert.equal(poll.published_on, preset.published_on);
    assert.ok(poll.source.url.startsWith('https://'));
    for (const party of preset.parties) assert.equal(poll.parties.find(p => p.name === party.name).percent, party.percent);
    assert.equal(poll.parties.find(p => p.name === 'EXTRA').percent, 0);
    assert.equal(poll.parties.find(p => p.name === 'EXTRA').measured, false);
    assert.equal(new Set(poll.parties.map(p => p.name)).size, poll.parties.length);
    assert.ok(poll.parties.reduce((sum, p) => sum + p.percent, 0) <= 100.5);
  }
});

test('a joint poll has a single coalition slider; individual polls restore both member parties', () => {
  const polls = modelPolls(state);
  for (const agency of ['IPSOS', 'AKO', 'Focus']) {
    const parties = polls.find(p => p.agency === agency).parties;
    assert.equal(parties.filter(p => p.name === 'PS + Demokrati').length, 1);
    assert.equal(parties.find(p => p.name === 'PS + Demokrati').coalition, true);
    assert.ok(!parties.some(p => ['PS', 'Demokrati'].includes(p.name)));
  }
  for (const agency of ['NMS']) {
    const parties = polls.find(p => p.agency === agency).parties;
    assert.ok(parties.some(p => p.name === 'PS'));
    assert.ok(parties.some(p => p.name === 'Demokrati'));
    assert.ok(!parties.some(p => p.name === 'PS + Demokrati'));
    assert.equal(parties.filter(p => p.name === 'Slovensko(OĽANO)').length, 1);
  }
});

test('stored percentages immediately replace the matching agency while newer seat-only data cannot invent percentages', () => {
  const poll = { agency: 'NMS', published_on: '2026-11-29', source: { url: 'https://example.com/poll' },
    parties: [{ name: 'Koalícia PS + Demokrati', percent: 30 }, { name: 'SMER-SD', percent: 20 }] };
  const polls = modelPolls({ ...state, percentages: { NMS: poll }, rows: [{ agency: 'AKO', date: '02.12.2026', name: 'PS', seat: '80' }] });
  const nms = polls.find(p => p.agency === 'NMS');
  assert.equal(nms.published_on, '2026-11-29');
  assert.equal(nms.parties.find(p => p.name === 'Koalícia PS + Demokrati').percent, 30);
  assert.ok(!nms.parties.some(p => ['PS', 'Demokrati', 'PS + Demokrati'].includes(p.name)));
  const ako = polls.find(p => p.agency === 'AKO');
  assert.equal(ako.published_on, '2026-12-02');
  assert.equal(ako.available, false);
  assert.deepEqual(ako.parties, []);
});

test('AKO December poll is available from the verified preset when the live snapshot only has its seats', () => {
  const ako = modelPolls({ ...state, rows: [{ agency: 'AKO', date: '01.12.2026', name: 'PS + Demokrati', seat: '46' }] }).find(p => p.agency === 'AKO');
  assert.equal(ako.id, 'AKO:2026-12-01');
  assert.equal(ako.available, true);
  assert.equal(ako.parties.find(p => p.name === 'PS + Demokrati').percent, 24.2);
  assert.equal(ako.parties.find(p => p.name === 'SNS').percent, 4.4);
  assert.equal(ako.parties.find(p => p.name === 'Starostovia a NK').percent, 0.1);
  assert.ok(!ako.parties.some(p => ['PS', 'Demokrati'].includes(p.name)));
});

test('adding verified percentages to a seat-only publication makes the current model available', () => {
  const current = { ...state, rows: [{ agency: 'AKO', date: '05.12.2026', name: 'PS', seat: '80' }],
    percentages: { AKO: { agency: 'AKO', published_on: '2026-12-04', parties: [{ name: 'PS', percent: 30 }] } } };
  assert.equal(modelPolls(current).find(p => p.agency === 'AKO').available, false);
  current.percentages.AKO.published_on = '2026-12-05';
  const ako = modelPolls(current).find(p => p.agency === 'AKO');
  assert.equal(ako.available, true);
  assert.equal(ako.parties.find(p => p.name === 'PS').percent, 30);
});
