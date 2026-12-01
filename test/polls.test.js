const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FileStore } = require('../lib/store');
const { PollRepository, seatsCsv, bratislavaDay } = require('../lib/polls');
const { parse } = require('csv-parse/sync');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'political-polls-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new FileStore(directory);
  return { store, repository: new PollRepository(store, undefined, () => new Date('2026-11-30T07:00:00Z')) };
}
function candidate(agency = 'NMS', published_on = '2026-11-29') {
  return { agency, published_on, source: { url: 'https://example.com/poll', title: 'Parlamentné preferencie a mandáty',
    publisher: 'Testovací vydavateľ', evidence: `${agency} zverejnil ${published_on} model: PS 80 mandátov a SMER-SD 70 mandátov.` },
  parties: [{ name: 'PS', seats: 80 }, { name: 'SMER-SD', seats: 70 }] };
}

test('publishes one complete agency, preserves all other rows and archives its exact predecessor', async t => {
  const { repository, store } = fixture(t);
  const before = (await repository.read()).value;
  const original = structuredClone(before);
  const receipt = await repository.publish(candidate(), 0);
  assert.equal(receipt.state, 'PUBLISHED');
  const after = (await repository.read()).value;
  assert.equal(after.revision, 1);
  assert.deepEqual(after.rows.filter(row => row.agency !== 'NMS'), before.rows.filter(row => row.agency !== 'NMS'));
  assert.equal(after.rows.filter(row => row.agency === 'NMS').length, 2);
  assert.deepEqual((await store.read('polls/history/0')).value, original);
  const rows = parse(seatsCsv(after), { columns: true });
  assert.equal(rows.filter(row => row.agency === 'NMS').reduce((sum, row) => sum + Number(row.seat), 0), 150);
  assert.match(after.credits.nms_20261129, /https:\/\/example.com\/poll/);
  assert.equal((await new PollRepository(store).read()).value.revision, 1);
});

test('retries are idempotent even after another agency has advanced the revision', async t => {
  const { repository } = fixture(t);
  await repository.publish(candidate(), 0);
  await repository.publish(candidate('AKO'), 1);
  const receipt = await repository.publish(candidate(), 0);
  assert.equal(receipt.state, 'ALREADY_APPLIED');
  assert.equal(receipt.revision, 2);
  assert.equal((await repository.read()).value.changes.length, 2);
});

test('concurrent publications cannot lose one another; stale writer must reload and retry', async t => {
  const { repository } = fixture(t);
  await repository.read();
  const results = await Promise.allSettled([repository.publish(candidate(), 0), repository.publish(candidate('AKO'), 0)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'CONFLICT');
  const state = await repository.status();
  const remaining = state.polls.find(poll => ['NMS', 'AKO'].includes(poll.agency) && poll.published_on !== '2026-11-29');
  await repository.publish(candidate(remaining.agency), state.revision);
  assert.equal((await repository.status()).revision, 2);
});

test('rejects missing mandates, invalid totals, percentages, duplicates, invalid dates, future and old polls without changing live data', async t => {
  const { repository } = fixture(t);
  const before = (await repository.read()).value;
  const invalid = [];
  let poll = candidate(); poll.parties.pop(); invalid.push(poll);
  poll = candidate(); poll.parties[1].seats = 69; invalid.push(poll);
  poll = candidate(); poll.parties[0].seats = 80.5; invalid.push(poll);
  poll = candidate(); poll.parties[1].name = 'Progresívne Slovensko'; invalid.push(poll);
  poll = candidate(); poll.parties[1].name = '<img src=x>'; invalid.push(poll);
  poll = candidate('NMS', '2026-02-30'); invalid.push(poll);
  poll = candidate('NMS', '2026-12-01'); invalid.push(poll);
  poll = candidate('NMS', '2020-01-01'); invalid.push(poll);
  poll = candidate(); poll.source.url = 'http://example.com'; invalid.push(poll);
  poll = candidate(); poll.fieldwork_end = '2026-11-30'; invalid.push(poll);
  poll = candidate(); poll.agency = 'Voľby NRSR'; invalid.push(poll);
  for (const value of invalid) await assert.rejects(repository.publish(value, 0));
  assert.deepEqual((await repository.read()).value, before);
});

test('same-date conflicting mandates require explicit manual review', async t => {
  const { repository } = fixture(t);
  await repository.publish(candidate(), 0);
  const poll = candidate(); poll.parties[0].seats = 81; poll.parties[1].seats = 69;
  await assert.rejects(repository.publish(poll, 1), /rovnaký deň/);
});

test('preview changes no data; checks persist separately from poll revisions', async t => {
  const { repository } = fixture(t);
  const before = (await repository.read()).value;
  assert.equal((await repository.preview(candidate())).outcome, 'READY');
  await repository.recordCheck({ agency: 'NMS', outcome: 'NO_NEW_POLL', urls: ['https://example.com'], notes: 'Nenašiel sa novší prieskum.' });
  assert.deepEqual((await repository.read()).value, before);
  const status = await repository.status();
  assert.equal(status.checks[0].outcome, 'NO_NEW_POLL');
  assert.equal(status.day, '2026-11-30');
});

test('Bratislava dates follow local midnight including daylight saving time', () => {
  assert.equal(bratislavaDay(new Date('2026-11-29T23:30:00Z')), '2026-11-30');
  assert.equal(bratislavaDay(new Date('2026-07-01T22:30:00Z')), '2026-07-02');
});

test('storage errors never overwrite the persisted state with bundled seed data', async t => {
  const { repository, store } = fixture(t);
  await repository.publish(candidate(), 0);
  const read = store.read.bind(store);
  store.read = async () => { throw new Error('storage outage'); };
  await assert.rejects(repository.read(), /storage outage/);
  store.read = read;
  assert.equal((await repository.read()).value.revision, 1);
});

test('a published PS + Demokrati coalition remains one new party without splitting its mandates', async t => {
  const { repository } = fixture(t);
  const poll = candidate();
  poll.parties[0].name = 'PS + Demokrati';
  await repository.publish(poll, 0);
  const stored = (await repository.status()).polls.find(item => item.agency === 'NMS');
  assert.deepEqual(stored.parties, [{ name: 'PS + Demokrati', seats: 80 }, { name: 'SMER-SD', seats: 70 }]);
  assert.ok(!stored.parties.some(party => ['PS', 'Demokrati'].includes(party.name)));
  const state = (await repository.read()).value;
  assert.equal(state.colors['PS + Demokrati'], '#808080');
  assert.equal(parse(seatsCsv(state), { columns: true }).find(row => row.agency === 'NMS').name, 'PS + Demokrati');
});

test('same-poll percentages can be added atomically without changing any mandates, and retries are idempotent', async t => {
  const { repository, store } = fixture(t);
  const poll = candidate();
  await repository.publish(poll, 0);
  const before = (await repository.read()).value;
  poll.percentages = [{ name: 'Progresívne Slovensko', percent: 30 }, { name: 'SMER-SD', percent: 25 }, { name: 'Demokrati', percent: 4.9 }];
  assert.equal((await repository.preview(poll)).outcome, 'READY');
  assert.equal((await repository.publish(poll, 1)).revision, 2);
  const after = (await repository.read()).value;
  assert.deepEqual(after.rows, before.rows);
  assert.deepEqual((await store.read('polls/history/1')).value, before);
  assert.equal((await repository.status()).polls.find(p => p.agency === 'NMS').percentages[0].name, 'PS');
  assert.equal((await repository.publish(poll, 1)).state, 'ALREADY_APPLIED');
  poll.percentages[0].percent = 31;
  await assert.rejects(repository.publish(poll, 2), /odlišné percentá/);
  assert.deepEqual((await repository.read()).value, after);
});

test('invalid percentages or mixed coalition scenarios never change the stored poll', async t => {
  const { repository } = fixture(t);
  const before = (await repository.read()).value;
  for (const percentages of [
    [{ name: 'PS', percent: -1 }, { name: 'SMER-SD', percent: 30 }],
    [{ name: 'PS', percent: 60 }, { name: 'SMER-SD', percent: 50 }],
    [{ name: 'PS', percent: 30 }, { name: 'Progresívne Slovensko', percent: 20 }],
    [{ name: 'PS', percent: 30 }, { name: 'Demokrati', percent: 4 }],
    [{ name: 'PS + Demokrati', percent: 30 }, { name: 'PS', percent: 20 }, { name: 'SMER-SD', percent: 25 }],
  ]) {
    await assert.rejects(repository.publish({ ...candidate(), percentages }, 0));
  }
  assert.deepEqual((await repository.read()).value, before);
});
