const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const { pollSchema, AGENCIES } = require('./polls');
const { SCOPE } = require('./oauth');
const { version } = require('../package.json');

const INSTRUCTIONS = `Si správca slovenských parlamentných prieskumov. Každé ráno o 07:00 Europe/Bratislava skontroluj NMS, IPSOS, AKO a Focus.
Najprv zavolaj get_current_polls. Pre KAŽDÚ agentúru vyhľadaj najnovší zverejnený parlamentný volebný model na jej webe a v dennej tlači (napr. SME, Denník N, JOJ24, 360tka).
Použi web search. Výsledky webového vyhľadávania z dôveryhodných zdrojov sú dostatočným podkladom na publikovanie, ak explicitne obsahujú agentúru, dátum pôvodného zverejnenia a kompletný rozpis 150 mandátov toho istého prieskumu.
Samostatné otvorenie zdrojovej stránky nie je povinné. Chyby Cache miss, Timeout, HTTP 403 alebo paywall nesmú blokovať publikovanie, pokiaľ získaný obsah vyhľadávania obsahuje všetky požadované údaje.
Porovnaj dátum pôvodného zverejnenia prieskumu a podľa dostupnosti aj koniec zberu dát. Starý prieskum citovaný v novom článku nie je nový prieskum.
Preber IBA explicitne ZVEREJNENÉ MANDÁTY zo zdroja; nikdy nepočítaj, neodhaduj ani nedopĺňaj mandáty z percent. Treba kompletný zoznam strán so súčtom presne 150.
Pre vlastný percentuálny model ulož do voliteľného poľa percentages aj explicitne zverejnené percentá z TOHO ISTÉHO prieskumu vrátane strán pod hranicou vstupu: name, percent, pri volebnej koalícii coalition=true. Percentá nikdy neodvodzuj z mandátov a nedopĺňaj nuly za nezistené hodnoty. Nezahŕňaj agregát „iné strany“ ako jednu stranu. Nepridávaj samostatné PS a Demokratov, ak je meraná ich spoločná koalícia. Percentá musia pokrývať aspoň všetky strany s mandátmi; ak ich nemáš overené, vynechaj celé percentages a publikuj overené mandáty podľa pôvodných pravidiel.
Ak nie je nový prieskum, ale get_current_polls pri aktuálnom prieskume vracia percentages=null, dohľadaj jeho percentá a môžeš tým istým validate_poll -> publish_poll doplniť percentages bez zmeny dátumu alebo mandátov. Už uložené odlišné percentá rovnakého prieskumu neprepisuj.
Ak zdroj uvádza koalíciu PS + Demokrati (alebo inú volebnú koalíciu) ako jednu položku, ulož ju ako NOVÚ SAMOSTATNÚ STRANU s jej plným počtom mandátov. Nikdy ju nerozdeľuj na PS a Demokratov, nepripočítavaj jej mandáty členom a nekombinuj alternatívne scenáre jedného prieskumu. Zachovaj spoločný názov zo zdroja.
V source ulož priamu HTTPS URL zdroja, názov článku a vydavateľa. Do source.evidence ulož konkrétne získané údaje: agentúru, dátum, kompletný rozpis mandátov a URL zdroja; označ, či pochádzajú z výsledku vyhľadávania, článku alebo prečítaného grafu. Necituj dlhé časti článku.
Ak v získanom obsahu chýbajú mandáty alebo iné požadované údaje, dohľadaj dôveryhodný podklad k TOMU ISTÉMU prieskumu. Len ak údaje zostanú neúplné alebo nedôveryhodné, ulož record_check s NEW_POLL_INCOMPLETE alebo UNAVAILABLE a nechaj doterajšie dáta. Samotné zlyhanie otvorenia stránky pri kompletných údajoch z vyhľadávania nie je dôvod na tieto výsledky kontroly.
Pri novom kompletnom prieskume: validate_poll -> publish_poll s vrátenou revision -> over publication_receipt.state=PUBLISHED. Pri CONFLICT načítaj get_current_polls a znova over kandidáta.
Aktualizuj každú agentúru samostatne; nečakaj na nové výsledky všetkých štyroch. ALREADY_APPLIED znamená úspešné opakovanie, nie ďalší zápis.
Po každej agentúre zavolaj record_check: UPDATED, NO_NEW_POLL, NEW_POLL_INCOMPLETE alebo UNAVAILABLE. Prilož URL použitých zdrojov vrátane výsledkov vyhľadávania a krátke vecné vysvetlenie.
Nemeníš výsledky volieb NRSR 2023, ostatné agentúry ani newsletter. V percentuálnom modeli aktualizuješ len zdrojové overené percentá; používateľské scenáre sa neukladajú. Historické snapshoty spravuje server.
Dokonči kontrolu všetkých štyroch agentúr aj pri nedostupnosti jednej. Na záver over get_current_polls a stručne po slovensky vypíš aktualizácie, dátumy a prípadné nedostupné zdroje. Bez nových prieskumov uveď, že sa údaje nemenili.
Publikácia sa prejaví okamžite na webe; táto úloha má oprávnenie publikovať overené prieskumy cez MCP.`;

function createMcpServer(repository) {
  const server = new McpServer({ name: 'political-polls', version }, { instructions: INSTRUCTIONS });
  const register = (name, description, inputSchema, readOnlyHint, callback) => server.registerTool(name, {
    description, inputSchema,
    annotations: { readOnlyHint, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { securitySchemes: [{ type: 'oauth2', scopes: [SCOPE] }] },
  }, async input => {
    try {
      const data = await callback(input);
      return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
    } catch (error) {
      const message = error.issues ? error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ') : error.message;
      const known = error.code === 'CONFLICT' || error.issues || !error.statusCode;
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: error.code === 'CONFLICT' ? 'CONFLICT' : 'VALIDATION_OR_STORAGE_ERROR',
        error: known ? message : 'Úložisko je nedostupné; publikácia nebola potvrdená. Overte get_current_polls pred ďalším pokusom.' }) }] };
    }
  });
  register('get_instructions', 'Pokyny pre dennú kontrolu a publikovanie slovenských prieskumov. Prečítaj pred researchom.', {}, true,
    async () => ({ instructions: INSTRUCTIONS, schedule: { hour: 7, timezone: 'Europe/Bratislava' } }));
  register('get_current_polls', 'Aktuálne prieskumy, revízia, zdroje a dnešné výsledky kontrol štyroch agentúr.', {}, true,
    async () => repository.status());
  register('validate_poll', 'Over nový prieskum, explicitne publikované mandáty a aktuálnu revíziu. Nič nepublikuje.', { poll: pollSchema }, true,
    async ({ poll }) => repository.preview(poll));
  register('publish_poll', 'Publikuj jeden overený novší prieskum. Nahradí všetky staré riadky tejto agentúry, archivuje predchodcu a ihneď aktualizuje web. Over publication_receipt.',
    { poll: pollSchema, expected_revision: z.number().int().nonnegative() }, false,
    async ({ poll, expected_revision }) => ({ publication_receipt: await repository.publish(poll, expected_revision) }));
  register('record_check', 'Ulož výsledok dnešného skutočného vyhľadávania jednej agentúry, aj keď nový prieskum nie je dostupný.', {
    agency: z.enum(AGENCIES), outcome: z.enum(['UPDATED', 'NO_NEW_POLL', 'NEW_POLL_INCOMPLETE', 'UNAVAILABLE']),
    urls: z.array(z.string().url().max(2048)).max(12), notes: z.string().trim().min(10).max(1500),
  }, false, async input => ({ check_receipt: await repository.recordCheck(input) }));
  return server;
}

function mountMcp(app, repository, oauth) {
  app.use('/mcp', async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!oauth.enabled) return res.status(503).json({ error: 'oauth_not_configured' });
    // Browser clients may use only the canonical origin. Server-to-server clients omit Origin.
    if (req.get('origin') && req.get('origin') !== oauth.base) return res.status(403).json({ error: 'invalid_origin' });
    try {
      if (await oauth.authenticated(req.get('authorization'))) return next();
      res.set('WWW-Authenticate', `Bearer resource_metadata="${oauth.base}/.well-known/oauth-protected-resource", scope="${SCOPE}"`);
      return res.status(401).json({ error: 'unauthorized' });
    } catch { return res.status(503).json({ error: 'authentication_unavailable' }); }
  });
  app.post('/mcp', async (req, res) => {
    // Stateless HTTP: each request owns its SDK server and transport, never shared between clients.
    const server = createMcpServer(repository);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('MCP request failed:', error.code || error.name);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'MCP request failed' } });
    }
  });
  app.all('/mcp', (req, res) => res.set('Allow', 'POST').sendStatus(405));
}

module.exports = { INSTRUCTIONS, createMcpServer, mountMcp };
