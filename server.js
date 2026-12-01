const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DefaultAzureCredential } = require('@azure/identity');
const { TableClient } = require('@azure/data-tables');
const { EmailClient } = require('@azure/communication-email');
const { createStore } = require('./lib/store');
const { PollRepository, seatsCsv, csv } = require('./lib/polls');
const { modelPolls } = require('./lib/model-polls');
const { OAuth, mountOAuth } = require('./lib/oauth');
const { mountMcp } = require('./lib/mcp');
const { version } = require('./package.json');

const app = express();
app.set('trust proxy', true);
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
const SUBSCRIBERS_PARTITION_KEY = 'subscribers';
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/i;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const RATE_LIMIT_MAX_REQUESTS = 5;

const newsletterConfig = {
  tableServiceUrl: process.env.TABLE_SERVICE_URL,
  tableName: process.env.TABLE_NAME || 'Subscribers',
  siteBaseUrl: process.env.SITE_BASE_URL,
  acsConnectionString: process.env.ACS_EMAIL_CONNECTION_STRING,
  acsFrom: process.env.ACS_EMAIL_FROM,
  adminApiKey: process.env.ADMIN_API_KEY,
};

let tableCredential;
let tableClientInstance;
let emailClientInstance;
const rateLimitCache = new Map();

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

app.post('/api/subscribe', async (req, res) => {
  const clientIp = getClientIp(req);
  if (isRateLimited(clientIp)) {
    return res.status(429).json({ error: 'Príliš veľa pokusov. Skúste to znova neskôr.' });
  }

  const honeypot = typeof req.body?.website === 'string' ? req.body.website.trim() : '';
  if (honeypot) {
    return res.json({ status: 'ok' });
  }

  const emailValue = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  const consentGiven = req.body?.consent === true;

  const normalizedEmail = normalizeEmail(emailValue);
  if (!normalizedEmail || !EMAIL_REGEX.test(normalizedEmail)) {
    return res.status(400).json({ error: 'Zadajte platný email.' });
  }
  if (!consentGiven) {
    return res.status(400).json({ error: 'S odberom musíte súhlasiť.' });
  }

  try {
    const result = await subscribeEmail(normalizedEmail);
    const status = result.alreadyActive ? 'already_subscribed' : 'subscribed';
    res.json({ status });
  } catch (err) {
    console.error('ERROR: subscribe handler failed', err);
    res.status(500).json({ error: 'Nepodarilo sa uložiť odber.' });
  }
});

app.get('/api/unsubscribe', async (req, res) => {
  const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  if (!token) {
    return res.status(400).send(renderUnsubscribeMessage('Chýba token odhlásenia.'));
  }

  try {
    const subscriber = await findSubscriberByToken(token);
    if (!subscriber) {
      return res
        .status(404)
        .send(renderUnsubscribeMessage('Odber sme nenašli. Možno už bol zrušený.'));
    }
    if ((subscriber.Status || '').toLowerCase() === 'unsubscribed') {
      return res.send(renderUnsubscribeMessage('Odber už bol zrušený.'));
    }

    await markSubscriberAsUnsubscribed(subscriber);
    res.send(renderUnsubscribeMessage('Odber bol úspešne zrušený.'));
  } catch (err) {
    console.error('ERROR: unsubscribe handler failed', err);
    res.status(500).send(renderUnsubscribeMessage('Nepodarilo sa spracovať odhlásenie.'));
  }
});

app.post('/api/send-update', async (req, res) => {
  const adminKey = req.get('x-admin-key');
  if (!newsletterConfig.adminApiKey) {
    console.error('ERROR: ADMIN_API_KEY is not configured.');
    return res.status(500).json({ error: 'Server je nesprávne nakonfigurovaný.' });
  }
  if (!adminKey || adminKey !== newsletterConfig.adminApiKey) {
    return res.status(401).json({ error: 'Neoprávnený prístup.' });
  }

  try {
    const activeSubscribers = await listActiveSubscribers();
    if (!activeSubscribers.length) {
      return res.json({ attempted: 0, sent: 0, failed: 0 });
    }

    const emailClient = getEmailClient();
    const siteUrl = getSiteBaseUrl();
    const { updateId } = req.body || {};
    console.log(
      `INFO: send-update triggered (updateId=${updateId || 'n/a'}) for ${activeSubscribers.length} subscribers.`,
    );

    let attempted = 0;
    let sent = 0;
    let failed = 0;

    for (const subscriber of activeSubscribers) {
      attempted += 1;
      try {
        await sendUpdateEmailToSubscriber(subscriber, emailClient, siteUrl);
        sent += 1;
      } catch (err) {
        failed += 1;
        console.error(`ERROR: Failed to send update to ${subscriber.Email}`, err);
      }
    }

    res.json({ updateId: updateId || null, attempted, sent, failed });
  } catch (err) {
    console.error('ERROR: send-update handler failed', err);
    res.status(500).json({ error: 'Nepodarilo sa odoslať emaily.' });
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

function getClientIp(req) {
  return (
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.ip ||
    req.connection?.remoteAddress ||
    'unknown'
  );
}

function isRateLimited(ip) {
  if (!ip) {
    return false;
  }
  const now = Date.now();
  const entry = rateLimitCache.get(ip);
  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitCache.set(ip, { count: 1, windowStart: now });
    return false;
  }
  entry.count += 1;
  if (entry.count > RATE_LIMIT_MAX_REQUESTS) {
    return true;
  }
  if (rateLimitCache.size > 1000) {
    for (const [cachedIp, data] of rateLimitCache.entries()) {
      if (now - data.windowStart > RATE_LIMIT_WINDOW_MS) {
        rateLimitCache.delete(cachedIp);
      }
    }
  }
  return false;
}

function normalizeEmail(value) {
  return (value || '').trim().toLowerCase();
}

function getTableClient() {
  if (!newsletterConfig.tableServiceUrl) {
    throw new Error('TABLE_SERVICE_URL is not configured.');
  }
  if (!newsletterConfig.tableName) {
    throw new Error('TABLE_NAME is not configured.');
  }
  if (!tableCredential) {
    tableCredential = new DefaultAzureCredential();
  }
  if (!tableClientInstance) {
    tableClientInstance = new TableClient(
      newsletterConfig.tableServiceUrl,
      newsletterConfig.tableName,
      tableCredential,
    );
  }
  return tableClientInstance;
}

function getEmailClient() {
  if (!newsletterConfig.acsConnectionString) {
    throw new Error('ACS_EMAIL_CONNECTION_STRING is not configured.');
  }
  if (!newsletterConfig.acsFrom) {
    throw new Error('ACS_EMAIL_FROM is not configured.');
  }
  if (!emailClientInstance) {
    emailClientInstance = new EmailClient(newsletterConfig.acsConnectionString);
  }
  return emailClientInstance;
}

function getSiteBaseUrl() {
  const base = (newsletterConfig.siteBaseUrl || '').trim();
  if (!base) {
    throw new Error('SITE_BASE_URL is not configured.');
  }
  return base.endsWith('/') ? base.slice(0, -1) : base;
}

async function subscribeEmail(normalizedEmail) {
  const existing = await getSubscriberEntity(normalizedEmail);
  if (existing && (existing.Status || '').toLowerCase() === 'active') {
    return { alreadyActive: true };
  }
  const nowIso = new Date().toISOString();
  const entity = buildSubscriberEntity({
    email: normalizedEmail,
    status: 'active',
    consentGiven: true,
    createdAt: existing?.CreatedAtUtc || nowIso,
    unsubscribeToken: existing?.UnsubscribeToken || crypto.randomUUID(),
    unsubscribedAt: '',
  });
  await getTableClient().upsertEntity(entity, 'Replace');
  return { alreadyActive: false };
}

async function getSubscriberEntity(email) {
  if (!email) {
    return null;
  }
  try {
    return await getTableClient().getEntity(SUBSCRIBERS_PARTITION_KEY, email);
  } catch (err) {
    if (isEntityNotFoundError(err)) {
      return null;
    }
    throw err;
  }
}

function isEntityNotFoundError(err) {
  return (
    err?.statusCode === 404 ||
    err?.code === 'ResourceNotFound' ||
    err?.code === 'EntityNotFound'
  );
}

async function findSubscriberByToken(token) {
  const client = getTableClient();
  const filterToken = escapeOdataValue(token);
  const filter = `PartitionKey eq '${SUBSCRIBERS_PARTITION_KEY}' and UnsubscribeToken eq '${filterToken}'`;
  const iterator = client.listEntities({
    queryOptions: { filter },
  });
  for await (const entity of iterator) {
    return entity;
  }
  return null;
}

function escapeOdataValue(value) {
  return (value || '').replace(/'/g, "''");
}

async function markSubscriberAsUnsubscribed(subscriber) {
  const nowIso = new Date().toISOString();
  const rowKey = getSubscriberRowKey(subscriber);
  const normalizedEmail = normalizeEmail(subscriber.Email || rowKey || '');
  const email = normalizedEmail || rowKey;
  if (!email) {
    throw new Error('Subscriber entity is missing an email.');
  }
  const entity = buildSubscriberEntity({
    email,
    status: 'unsubscribed',
    consentGiven: !!subscriber.ConsentGiven,
    createdAt: subscriber.CreatedAtUtc || nowIso,
    unsubscribeToken: subscriber.UnsubscribeToken || crypto.randomUUID(),
    unsubscribedAt: nowIso,
  });
  await getTableClient().upsertEntity(entity, 'Replace');
}

function buildSubscriberEntity({
  email,
  status,
  consentGiven,
  createdAt,
  unsubscribeToken,
  unsubscribedAt,
}) {
  if (!email) {
    throw new Error('Missing subscriber email.');
  }
  return {
    partitionKey: SUBSCRIBERS_PARTITION_KEY,
    rowKey: email,
    Email: email,
    Status: status,
    ConsentGiven: consentGiven,
    CreatedAtUtc: createdAt,
    UnsubscribeToken: unsubscribeToken,
    UnsubscribedAtUtc: unsubscribedAt || '',
  };
}

function getSubscriberRowKey(subscriber) {
  return subscriber?.rowKey || subscriber?.RowKey || normalizeEmail(subscriber?.Email);
}

async function listActiveSubscribers() {
  const client = getTableClient();
  const filter = `PartitionKey eq '${SUBSCRIBERS_PARTITION_KEY}' and Status eq 'active'`;
  const subscribers = [];
  for await (const entity of client.listEntities({ queryOptions: { filter } })) {
    subscribers.push(entity);
  }
  return subscribers;
}

async function sendUpdateEmailToSubscriber(subscriber, emailClient, siteUrl) {
  const recipient = normalizeEmail(subscriber.Email || getSubscriberRowKey(subscriber) || '');
  if (!recipient) {
    throw new Error('Subscriber entity has no email.');
  }
  const token = await ensureSubscriberToken(subscriber);
  const unsubscribeUrl = buildUnsubscribeUrl(siteUrl, token);
  const message = {
    senderAddress: newsletterConfig.acsFrom,
    recipients: { to: [{ address: recipient }] },
    content: {
      subject: 'Aktualizácia stránky',
      plainText: buildUpdateEmailBody(siteUrl, unsubscribeUrl),
    },
  };
  const poller = await emailClient.beginSend(message);
  await poller.pollUntilDone();
}

function buildUpdateEmailBody(siteUrl, unsubscribeUrl) {
  return [
    'Na stránke pribudli nové prieskumy politických strán.',
    '',
    `Pozrieť: ${siteUrl}`,
    '',
    `Odhlásiť odber: ${unsubscribeUrl}`,
  ].join('\n');
}

function buildUnsubscribeUrl(siteUrl, token) {
  return `${siteUrl}/api/unsubscribe?token=${encodeURIComponent(token)}`;
}

async function ensureSubscriberToken(subscriber) {
  if (subscriber.UnsubscribeToken) {
    return subscriber.UnsubscribeToken;
  }
  const newToken = crypto.randomUUID();
  const rowKey = getSubscriberRowKey(subscriber);
  if (!rowKey) {
    throw new Error('Subscriber entity is missing a row key.');
  }
  await getTableClient().updateEntity(
    {
      partitionKey: SUBSCRIBERS_PARTITION_KEY,
      rowKey,
      UnsubscribeToken: newToken,
    },
    'Merge',
  );
  subscriber.UnsubscribeToken = newToken;
  return newToken;
}

function renderUnsubscribeMessage(message) {
  return `<!doctype html>
<html lang="sk">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Odber e-mailov | Politické strany</title>
  <link rel="stylesheet" href="/static/ui.css?v=1.3.0">
  <script src="/static/ui.js?v=1.3.0" defer></script>
</head>
<body data-page="subscription">
  <header id="site-header"></header>
  <main class="page-width">
    <section class="subpage-hero status-page">
      <h1>Odber e-mailov</h1>
      <p class="subpage-copy">${escapeHtml(message)}</p>
      <a class="button secondary" href="/">Otvoriť kalkulačku</a>
    </section>
  </main>
  <footer id="site-footer"></footer>
</body>
</html>`;
}
