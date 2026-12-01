const express = require('express');
const path = require('path');
const fs = require('fs');
const { createStore } = require('./lib/store');
const { PollRepository, seatsCsv, csv } = require('./lib/polls');
const { modelPolls } = require('./lib/model-polls');
const { OAuth, mountOAuth } = require('./lib/oauth');
const { mountMcp } = require('./lib/mcp');
const { version } = require('./package.json');

const app = express();
const PORT = process.env.PORT || 8080;

const ROOT_DIR = __dirname;
const STATIC_DIR = path.join(ROOT_DIR, 'static');
const INDEX_TEMPLATE_PATH = path.join(ROOT_DIR, 'index.html');
const RESULTS_PATH = path.join(ROOT_DIR, 'results.html');
const EXCLUSIONS_PATH = path.join(ROOT_DIR, 'exclusions.html');
const PERCENT_PATH = path.join(ROOT_DIR, 'percent.html');

const DEFAULT_COLOR = '#808080';
const DEFAULT_CREDIT = 'Zdroj neuvedeny';
const MAJORITY_TARGET = 76;

const indexTemplate = fs.readFileSync(INDEX_TEMPLATE_PATH, 'utf8');
const releasePath = path.join(ROOT_DIR, 'release.json');
const release = fs.existsSync(releasePath) ? JSON.parse(fs.readFileSync(releasePath, 'utf8')) : {};
const store = createStore();
const repository = new PollRepository(store);
const oauth = new OAuth(store);

app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(express.json({ limit: '1mb' }));
mountOAuth(app, oauth);
mountMcp(app, repository, oauth);

app.get('/health', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { value } = await repository.read();
    res.json({ status: 'ok', version, commit: release.commit || null, revision: value.revision, mcp_configured: oauth.enabled });
  } catch (error) {
    console.error('Health check failed:', error.code || error.name);
    res.status(503).json({ status: 'storage_unavailable', version });
  }
});

app.use('/static', express.static(STATIC_DIR, { maxAge: '12h' }));

app.get('/', async (req, res) => {
  try {
    const { value } = await repository.read();
    const agencies = fetchAllAgencies(value.rows);
    const html = renderIndexPage(agencies);
    res.send(html);
  } catch (err) {
    console.error('ERROR: Failed to render index.html', err);
    res.status(500).send('Internal Server Error');
  }
});

app.get('/results', (req, res) => {
  res.sendFile(RESULTS_PATH);
});

app.get('/exclusions', (req, res) => {
  res.sendFile(EXCLUSIONS_PATH);
});

app.get('/percent', (req, res) => {
  res.sendFile(PERCENT_PATH);
});

app.get('/api/model-polls', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { value } = await repository.read();
    res.json({ polls: modelPolls(value) });
  } catch {
    res.status(503).json({ error: 'Prieskumy sa nepodarilo načítať. Skúste to znova.' });
  }
});

app.post('/submit', (req, res) => {
  try {
    const parties = parsePartiesPayload(req.body.parties);
    const chartData = buildChartData(parties, []);
    res.json(chartData);
  } catch (err) {
    console.error('ERROR: submit handler', err.message);
    const status = err.isClientError ? 400 : 500;
    res.status(status).json({ error: err.message });
  }
});

app.post('/submit_with_exclusions', (req, res) => {
  try {
    const parties = parsePartiesPayload(req.body.parties);
    const exclusionPairs = parseExclusionsPayload(req.body.exclusions);
    const chartData = buildChartData(parties, exclusionPairs);
    res.json(chartData);
  } catch (err) {
    console.error('ERROR: submit_with_exclusions handler', err.message);
    const status = err.isClientError ? 400 : 500;
    res.status(status).json({ error: err.message });
  }
});

app.get('/fetch', async (req, res) => {
  const source = (req.query.source || '').trim();
  if (!source) {
    return res.status(400).json({ error: "Missing 'source' query parameter" });
  }

  const parts = source.split(' - ');
  if (parts.length !== 2) {
    return res
      .status(400)
      .json({ error: "Invalid 'source' format. Expected 'Agency Name - DD.MM.YYYY'" });
  }

  const [agency, date] = parts.map((value) => value.trim());
  console.log(`INFO: Fetch request for agency='${agency}', date='${date}'`);

  try {
    const { value } = await repository.read();
    const { parties, actualDate, creditInfoText } = fetchAndFilterParties(agency, date, value);
    res.json({ parties, date: actualDate, creditInfo: creditInfoText });
  } catch (err) {
    console.error('ERROR: fetch handler failed', err);
    res.status(500).json({ error: 'Could not retrieve poll data' });
  }
});

// Export a consistent snapshot, including runtime updates made by the MCP server.
app.get(['/PollsSeats.csv', '/PartyColors.csv', '/creditInfo.csv'], async (req, res) => {
  try {
    const { value } = await repository.read();
    const output = req.path === '/PollsSeats.csv' ? seatsCsv(value) : req.path === '/PartyColors.csv'
      ? csv(Object.entries(value.colors).map(([name, color]) => ({ name, color })), ['name', 'color'])
      : csv(Object.entries(value.credits).map(([id, text]) => ({ id, text })), ['id', 'text']);
    res.set('Cache-Control', 'no-store').type('text/csv').send(output);
  } catch {
    res.status(503).send('Poll data is temporarily unavailable');
  }
});
// Never serve arbitrary repository files: OAuth state and local data are private.
app.get('/index.html', (req, res) => res.redirect('/'));
app.get('/results.html', (req, res) => res.redirect('/results'));
app.get('/exclusions.html', (req, res) => res.redirect('/exclusions'));
app.get('/percent.html', (req, res) => res.redirect('/percent'));

app.use((req, res) => res.status(404).sendFile(path.join(ROOT_DIR, '404.html')));

if (require.main === module) {
  app.listen(PORT, () => console.log(`Server ${version} listening on port ${PORT}`));
}

module.exports = { app, repository, oauth };

function fetchAllAgencies(rows) {
  const agencyMap = new Map();

  rows.forEach((row) => {
    const dateStr = (row.date || '').trim();
    const agencyName = (row.agency || '').trim();
    if (!dateStr || !agencyName) {
      return;
    }
    const label = `${agencyName} - ${dateStr}`;
    if (!agencyMap.has(label)) {
      agencyMap.set(label, parseDate(dateStr));
    }
  });

  return Array.from(agencyMap.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([label]) => label);
}

function parseDate(value) {
  const parts = value.split('.');
  if (parts.length !== 3) {
    return new Date(0);
  }
  const [day, month, year] = parts.map((part) => parseInt(part, 10));
  if ([day, month, year].some((num) => Number.isNaN(num))) {
    return new Date(0);
  }
  return new Date(year, month - 1, day);
}

function renderIndexPage(agencies) {
  const placeholderRegex = /{{range \.}}[\s\S]*?{{end}}/;
  const optionsMarkup = agencies
    .map((agency) => {
      const escaped = escapeHtml(agency);
      return `                        <option value="${escaped}">${escaped}</option>`;
    })
    .join('\n');

  if (!placeholderRegex.test(indexTemplate)) {
    return indexTemplate;
  }

  const replacement = agencies.length ? `\n${optionsMarkup}\n                    ` : '\n';
  return indexTemplate.replace(placeholderRegex, replacement);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fetchAndFilterParties(agencyFilter, dateFilter, state) {
  const rows = state.rows;
  const parties = [];
  let actualDate = '';
  let creditInfoId = '';

  rows.forEach((row, index) => {
    const rowDate = (row.date || '').trim();
    const rowAgency = (row.agency || '').trim();
    if (rowAgency !== agencyFilter || rowDate !== dateFilter) {
      return;
    }

    if (!actualDate) {
      actualDate = rowDate;
      creditInfoId = (row.creditInfoId || '').trim();
    }

    const partyName = (row.name || '').trim();
    const seatStr = (row.seat || '').trim();
    const seats = parseInt(seatStr, 10);
    if (!partyName || Number.isNaN(seats) || seats <= 0) {
      console.warn(
        `WARN: Skipping invalid row ${index + 2} for agency='${rowAgency}', date='${rowDate}'.`,
      );
      return;
    }

    parties.push({
      name: partyName,
      seats,
      color: state.colors[partyName] || DEFAULT_COLOR,
    });
  });

  const creditInfoText =
    creditInfoId && state.credits[creditInfoId] ? state.credits[creditInfoId] : DEFAULT_CREDIT;

  return { parties, actualDate, creditInfoText };
}

function parsePartiesPayload(rawValue) {
  if (!rawValue) {
    const error = new Error("Missing 'parties' data");
    error.isClientError = true;
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawValue);
  } catch (err) {
    const error = new Error("Invalid 'parties' JSON payload");
    error.isClientError = true;
    throw error;
  }

  if (!Array.isArray(parsed)) {
    const error = new Error("'parties' JSON must be an array");
    error.isClientError = true;
    throw error;
  }

  const parties = parsed
    .map((entry) => {
      if (!entry) {
        return null;
      }
      const name = (entry.name || '').trim();
      const seats = parseInt(entry.seats, 10);
      const color = (entry.color || DEFAULT_COLOR).trim() || DEFAULT_COLOR;
      if (!name || Number.isNaN(seats) || seats <= 0) {
        return null;
      }
      return { name, seats, color };
    })
    .filter(Boolean);

  return parties;
}

function parseExclusionsPayload(rawValue) {
  if (!rawValue) {
    const error = new Error("Missing 'exclusions' data");
    error.isClientError = true;
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawValue);
  } catch (err) {
    const error = new Error("Invalid 'exclusions' JSON payload");
    error.isClientError = true;
    throw error;
  }

  if (!Array.isArray(parsed)) {
    const error = new Error("'exclusions' JSON must be an array");
    error.isClientError = true;
    throw error;
  }

  return parsed
    .map((entry) => {
      if (!entry) {
        return null;
      }
      const firstParty = (entry.firstParty || entry.FirstParty || '').trim();
      const secondParty = (entry.secondParty || entry.SecondParty || '').trim();
      if (!firstParty || !secondParty || firstParty === secondParty) {
        return null;
      }
      return { firstParty, secondParty };
    })
    .filter(Boolean);
}

function buildChartData(parties, exclusionPairs) {
  if (!parties.length) {
    return [];
  }

  const combinations = findCombinations(parties, MAJORITY_TARGET, exclusionPairs);
  const chartData = combinations.map((combo) => {
    const labels = combo.map((party) => party.name);
    const values = combo.map((party) => party.seats);
    const colors = combo.map((party) => party.color || DEFAULT_COLOR);
    const totalSeats = values.reduce((sum, seatCount) => sum + seatCount, 0);
    return { labels, values, colors, totalSeats };
  });

  chartData.sort((a, b) => {
    if (a.labels.length !== b.labels.length) {
      return a.labels.length - b.labels.length;
    }
    return a.totalSeats - b.totalSeats;
  });

  return chartData;
}

function findCombinations(parties, target, exclusionPairs) {
  const result = [];

  function dfs(index, current, sum) {
    if (sum >= target) {
      if (!containsExcludedPair(current, exclusionPairs)) {
        result.push([...current]);
      }
      return;
    }

    if (index >= parties.length) {
      return;
    }

    current.push(parties[index]);
    dfs(index + 1, current, sum + parties[index].seats);
    current.pop();
    dfs(index + 1, current, sum);
  }

  dfs(0, [], 0);
  return result;
}

function containsExcludedPair(combination, exclusionPairs) {
  if (!exclusionPairs || exclusionPairs.length === 0) {
    return false;
  }
  const names = new Set(combination.map((party) => party.name));
  return exclusionPairs.some(
    (pair) => names.has(pair.firstParty) && names.has(pair.secondParty),
  );
}
