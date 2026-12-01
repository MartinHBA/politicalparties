const fs = require('node:fs');
const path = require('node:path');
const { parse } = require('csv-parse/sync');
const { z } = require('zod');
const { ConflictError } = require('./store');

const AGENCIES = ['NMS', 'IPSOS', 'AKO', 'Focus'];
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isDate, 'Invalid calendar date');
const sourceSchema = z.object({
  url: z.string().url().max(2048).refine(value => {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  }, 'Use a public HTTPS source URL'),
  title: z.string().trim().min(3).max(300),
  publisher: z.string().trim().min(2).max(150),
  // A short factual transcription tying the article to this poll and its seats.
  evidence: z.string().trim().min(30).max(2000),
});
const pollSchema = z.object({
  agency: z.enum(AGENCIES),
  published_on: dateSchema.describe('Publication date of the original poll, not a later article update; YYYY-MM-DD'),
  fieldwork_end: dateSchema.optional(),
  source: sourceSchema,
  parties: z.array(z.object({
    name: z.string().trim().min(1).max(80).regex(/^[^<>\r\n]+$/),
    seats: z.number().int().min(1).max(150),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  })).min(2).max(30),
  percentages: z.array(z.object({
    name: z.string().trim().min(1).max(80).regex(/^[^<>\r\n]+$/),
    percent: z.number().min(0).max(100),
    coalition: z.boolean().optional(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  })).min(2).max(50).optional().describe('Explicitly published percentages from this same poll, including parties below the threshold. Never infer them from seats.'),
}).strict();

function isDate(value) {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function bratislavaDay(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bratislava', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
function isoDate(value) {
  const [day, month, year] = value.split('.');
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}
function displayDate(value) { return value.split('-').reverse().join('.'); }
function csv(rows, columns) {
  const quote = value => /[",\r\n]/.test(String(value ?? '')) ? `"${String(value).replace(/"/g, '""')}"` : String(value ?? '');
  return `${[columns, ...rows.map(row => columns.map(column => row[column]))].map(row => row.map(quote).join(',')).join('\n')}\n`;
}
function seatsCsv(state) { return csv(state.rows, ['date', 'agency', 'name', 'seat', 'creditInfoId']); }
function partyKey(name) { return name.normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
const ALIASES = new Map([
  ['progresivneslovensko', 'PS'], ['smersd', 'SMER-SD'], ['smer', 'SMER-SD'],
  ['hlassd', 'HLAS-SD'], ['hlas', 'HLAS-SD'], ['republika', 'REPUBLIKA'], ['kdh', 'KDH'],
  ['sas', 'SaS'], ['slobodaasolidarita', 'SaS'], ['slovensko', 'Slovensko(OĽANO)'],
  ['olano', 'Slovensko(OĽANO)'], ['slovenskoolano', 'Slovensko(OĽANO)'], ['demokrati', 'Demokrati'],
  ['hnutieslovensko', 'Slovensko(OĽANO)'], ['madarskaaliancia', 'Maďarská aliancia'], ['aliancia', 'Maďarská aliancia'],
  ['smerodina', 'SME RODINA'], ['pravonapravdu', 'Právo na pravdu'], ['zaludi', 'Za ľudí'],
]);
function canonicalName(name) { return ALIASES.get(partyKey(name)) || name; }
function isPsDemokrati(name) {
  const key = partyKey(name);
  return key.includes('demokrati') && (key.includes('progresivneslovensko') || /^(koalicia)?(psdemokrati|demokratips)$/.test(key));
}
function currentPolls(state) {
  return AGENCIES.map(agency => {
    const rows = state.rows.filter(row => row.agency === agency);
    const date = rows.map(row => isoDate(row.date)).sort().at(-1);
    return { agency, published_on: date || null,
      parties: rows.filter(row => isoDate(row.date) === date).map(row => ({ name: row.name, seats: Number(row.seat) })),
      percentages: state.percentages?.[agency]?.published_on === date ? state.percentages[agency].parties : null,
      source: state.sources[agency] || null };
  });
}
function seed(root) {
  const read = file => parse(fs.readFileSync(path.join(root, file), 'utf8'), { columns: true, skip_empty_lines: true, trim: true });
  const rows = read('PollsSeats.csv');
  for (const agency of AGENCIES) {
    const dates = [...new Set(rows.filter(row => row.agency === agency).map(row => row.date))];
    if (dates.length !== 1 || rows.filter(row => row.agency === agency).reduce((n, row) => n + Number(row.seat), 0) !== 150) {
      throw new Error(`Invalid initial poll data: ${agency}`);
    }
  }
  return { revision: 0, rows, credits: Object.fromEntries(read('creditInfo.csv').map(row => [row.id, row.text])),
    colors: Object.fromEntries(read('PartyColors.csv').map(row => [row.name, row.color])), sources: {}, changes: [] };
}

class PollRepository {
  constructor(store, root = path.join(__dirname, '..'), now = () => new Date()) {
    this.store = store; this.root = root; this.now = now;
  }
  async read() {
    const current = await this.store.read('polls/current');
    if (current) return current;
    const initial = seed(this.root);
    try { return await this.store.write('polls/current', initial); }
    catch (error) { if (error.code === 'CONFLICT') return this.store.read('polls/current'); throw error; }
  }
  async status() {
    const { value } = await this.read();
    const day = bratislavaDay(this.now());
    const checks = await Promise.all(AGENCIES.map(async agency => (await this.store.read(`checks/${day}/${agency}`))?.value || null));
    return { revision: value.revision, day, timezone: 'Europe/Bratislava', polls: currentPolls(value), checks,
      recent_changes: value.changes.slice(-12).reverse() };
  }
  validate(input, state) {
    const poll = pollSchema.parse(input);
    if (poll.published_on > bratislavaDay(this.now())) throw new Error('Prieskum má dátum v budúcnosti.');
    if (poll.fieldwork_end && poll.fieldwork_end > poll.published_on) throw new Error('Zber dát končí po zverejnení prieskumu.');
    const seen = new Set();
    poll.parties = poll.parties.map(party => {
      const name = canonicalName(party.name);
      const key = partyKey(name);
      if (!key || seen.has(key)) throw new Error(`Duplicitná alebo neplatná strana: ${name}`);
      seen.add(key);
      return { ...party, name };
    });
    if (poll.parties.reduce((sum, party) => sum + party.seats, 0) !== 150) throw new Error('Súčet mandátov musí byť presne 150.');
    if (poll.percentages) {
      const names = new Set();
      poll.percentages = poll.percentages.map(party => {
        const name = canonicalName(party.name), key = partyKey(name);
        if (!key || names.has(key)) throw new Error(`Duplicitná alebo neplatná strana v percentách: ${name}`);
        names.add(key);
        return { ...party, name, coalition: isPsDemokrati(name) || Boolean(party.coalition) };
      });
      if (poll.percentages.filter(p => isPsDemokrati(p.name)).length > 1 ||
        (poll.percentages.some(p => isPsDemokrati(p.name)) && poll.percentages.some(p => ['PS', 'Demokrati'].includes(p.name)))) {
        throw new Error('Percentá koalície PS + Demokrati nemôžu obsahovať aj samostatné PS alebo Demokratov.');
      }
      if (poll.parties.some(p => !names.has(partyKey(p.name)))) throw new Error('Chýbajú percentá niektorej strany s mandátmi.');
      const total = poll.percentages.reduce((sum, p) => sum + p.percent, 0);
      if (total <= 0 || total > 100.5) throw new Error('Neplatný súčet percent; povolená je len malá odchýlka zaokrúhľovania.');
    }
    const previous = currentPolls(state).find(item => item.agency === poll.agency);
    if (previous.published_on && poll.published_on < previous.published_on) throw new Error('Starší prieskum nemôže nahradiť novší.');
    const signature = parties => JSON.stringify(parties.map(p => [p.name, p.seats]).sort((a, b) => a[0].localeCompare(b[0])));
    const sameMandates = poll.published_on === previous.published_on && signature(poll.parties) === signature(previous.parties);
    if (poll.published_on === previous.published_on && !sameMandates) throw new Error('V rovnaký deň sú uložené odlišné mandáty; vyžaduje sa ručné preverenie.');
    const previousPercentages = state.percentages?.[poll.agency];
    const percentSignature = parties => JSON.stringify(parties.map(p => [p.name, p.percent, Boolean(p.coalition)]).sort((a, b) => a[0].localeCompare(b[0])));
    const samePercentages = previousPercentages?.published_on === poll.published_on &&
      poll.percentages && percentSignature(previousPercentages.parties) === percentSignature(poll.percentages);
    if (poll.percentages && previousPercentages?.published_on === poll.published_on && !samePercentages) {
      throw new Error('V rovnaký deň sú uložené odlišné percentá; vyžaduje sa ručné preverenie.');
    }
    const unchanged = sameMandates && (!poll.percentages || samePercentages);
    return { poll, unchanged };
  }
  async preview(input) {
    const { value } = await this.read();
    const { poll, unchanged } = this.validate(input, value);
    return { valid: true, revision: value.revision, outcome: unchanged ? 'ALREADY_APPLIED' : 'READY', poll };
  }
  async publish(input, expectedRevision) {
    const current = await this.read();
    const { poll, unchanged } = this.validate(input, current.value);
    if (unchanged) return { state: 'ALREADY_APPLIED', revision: current.value.revision, agency: poll.agency, published_on: poll.published_on };
    if (current.value.revision !== expectedRevision) throw new ConflictError();
    const next = structuredClone(current.value);
    const revision = next.revision + 1;
    const id = `${poll.agency.toLowerCase()}_${poll.published_on.replaceAll('-', '')}`;
    const recordedAt = this.now().toISOString();
    next.rows = next.rows.filter(row => row.agency !== poll.agency);
    for (const party of poll.parties) {
      next.rows.push({ date: displayDate(poll.published_on), agency: poll.agency, name: party.name, seat: String(party.seats), creditInfoId: id });
      if (!next.colors[party.name]) next.colors[party.name] = party.color || '#808080';
    }
    next.credits[id] = `${poll.source.publisher}: ${poll.source.title} (${displayDate(poll.published_on)}) — ${poll.source.url}`;
    next.sources[poll.agency] = { ...poll.source, published_on: poll.published_on, fieldwork_end: poll.fieldwork_end || null, recorded_at: recordedAt };
    if (poll.percentages) {
      next.percentages ||= {};
      next.percentages[poll.agency] = { agency: poll.agency, published_on: poll.published_on, source: poll.source, parties: poll.percentages };
    }
    const archiveKey = `polls/history/${current.value.revision}`;
    // Archive the exact predecessor first. A failed CAS never changes the live dataset.
    try { await this.store.write(archiveKey, current.value); }
    catch (error) { if (error.code !== 'CONFLICT') throw error; }
    next.revision = revision;
    next.changes.push({ revision, agency: poll.agency, published_on: poll.published_on, source_url: poll.source.url, recorded_at: recordedAt, previous_snapshot: archiveKey });
    next.changes = next.changes.slice(-200);
    await this.store.write('polls/current', next, current.etag);
    return { state: 'PUBLISHED', revision, agency: poll.agency, published_on: poll.published_on, total_seats: 150, source_url: poll.source.url };
  }
  async recordCheck({ agency, outcome, urls, notes }) {
    const day = bratislavaDay(this.now());
    const key = `checks/${day}/${agency}`;
    const previous = await this.store.read(key);
    const value = { agency, day, outcome, urls, notes, checked_at: this.now().toISOString() };
    await this.store.write(key, value, previous?.etag || null);
    return value;
  }
}

module.exports = { PollRepository, pollSchema, sourceSchema, AGENCIES, seatsCsv, csv, bratislavaDay, currentPolls, canonicalName, isPsDemokrati };
