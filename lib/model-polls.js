const presets = require('./model-poll-presets.json');
const { canonicalName, isPsDemokrati } = require('./polls');

// Latest verified percentages per agency, independent of published seat counts.
// A newer seat-only publication never acquires invented percentages or a false date.
function modelPolls(state) {
  const latest = new Map();
  for (const poll of [...presets, ...Object.values(state.percentages || {})]) {
    if (!latest.has(poll.agency) || latest.get(poll.agency).published_on <= poll.published_on) latest.set(poll.agency, poll);
  }
  // Keep the choices aligned with the main calculator even when a publication
  // contains only seats. Never silently present an older poll as the current one.
  for (const row of state.rows || []) {
    if (!latest.has(row.agency)) continue;
    const [day, month, year] = row.date.split('.');
    const date = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    if (date > latest.get(row.agency).published_on) {
      latest.set(row.agency, { agency: row.agency, published_on: date, source: state.sources?.[row.agency], parties: null });
    }
  }
  const polls = [...latest.values()].sort((a, b) => b.published_on.localeCompare(a.published_on) || a.agency.localeCompare(b.agency));
  const colors = new Map(Object.entries(state.colors).map(([name, color]) => [canonicalName(name), color]));
  const catalog = new Set([...colors.keys(), ...polls.flatMap(poll => (poll.parties || []).map(p => canonicalName(p.name)))]);
  return polls.map(poll => {
    if (!poll.parties) return { id: `${poll.agency}:${poll.published_on}`, agency: poll.agency,
      published_on: poll.published_on, source: poll.source || null, available: false, parties: [] };
    const measured = new Map(poll.parties.map(p => [canonicalName(p.name), p]));
    const combined = [...measured.keys()].some(isPsDemokrati);
    const names = [...measured.keys(), ...[...catalog].filter(name => !measured.has(name)).sort((a, b) => a.localeCompare(b, 'sk'))];
    const parties = names.filter(name => isPsDemokrati(name) ? measured.has(name) : !combined || !['PS', 'Demokrati'].includes(name)).map(name => {
      const party = measured.get(name);
      return { name, percent: party?.percent ?? 0, measured: Boolean(party),
        coalition: isPsDemokrati(name) || Boolean(party?.coalition),
        color: party?.color || colors.get(name) || (isPsDemokrati(name) ? colors.get('PS') : null) || '#808080' };
    });
    return { id: `${poll.agency}:${poll.published_on}`, agency: poll.agency, published_on: poll.published_on, source: poll.source, available: true, parties };
  });
}

module.exports = { modelPolls };
