# Political Polls MCP

## Prostredia a dáta

Subscription: `Pay-As-You-Go` (`f983f1cf-92b9-42d6-b7a2-0c16231e49ea`), resource group `politicalparties`.

| Vetva | App Service | Privátny kontajner | MCP |
| --- | --- | --- | --- |
| `develop` | `politicalpartiesdev` | `development` | `https://politicalpartiesdev.azurewebsites.net/mcp` |
| `main` | `politicalparties` | `production` | `https://politicalparties.azurewebsites.net/mcp` |

MCP beží v existujúcej Node.js aplikácii. Nie je potrebný nový App Service, Azure OpenAI ani OpenAI API kľúč. Azure Storage má samostatnú spotrebu a uchováva dáta medzi nasadeniami. Každá existujúca managed identity dostane Blob Data Contributor iba na vlastnom kontajneri.

`polls/current.json` je jediný autoritatívny snapshot: riadky CSV, zdroje, farby, texty kreditov a revízia. Zápis sa vykonáva podmienene podľa ETag. Starý snapshot sa najprv uloží do `polls/history/<revision>.json`. Verejný `/PollsSeats.csv` je export aktuálneho snapshotu. Súbory CSV v Git repozitári slúžia iba pri prvej inicializácii prázdneho úložiska; automatický GPT run ich necommituje do GitHubu.

Pri výpadku úložiska web vráti chybu, nesmie potichu zobraziť ani uložiť staré CSV z balíka. Zdroj a mandáty sa vždy čítajú z toho istého snapshotu. Kontroly bez nového prieskumu sa ukladajú osobitne do `checks/<bratislava-date>/<agency>.json`.

## Azure konfigurácia

Pred prvým nasadením porovnaj aktuálny produkčný `/PollsSeats.csv` s verziou v repozitári. Zachovaj novšie produkčné údaje. Nová aplikácia nesmie inicializovať prázdny kontajner starším testovacím CSV.

Najprv skontroluj plán:

```powershell
./scripts/configure-azure.ps1 -Environment development -WhatIf
az deployment group what-if --subscription f983f1cf-92b9-42d6-b7a2-0c16231e49ea --resource-group politicalparties --template-file infrastructure/polls-storage.bicep
```

Po schválení nasadenia priprav prostredie **pred** nasadením kódu:

```powershell
./scripts/configure-azure.ps1 -Environment development
# Po overení development prostredia:
./scripts/configure-azure.ps1 -Environment production
```

Skript vytvorí privátne úložisko s verziovaním, oddelené kontajnery, úzko vymedzené role a vlastnú Microsoft web app registration pre zvolené prostredie. Vlastníka určí cez aktuálne prihlásený Microsoft účet. Existujúce newsletter nastavenia zostanú zachované.

Nastavenia aplikácie:

- `POLLS_BLOB_SERVICE_URL`, `POLLS_BLOB_CONTAINER`: úložisko cez managed identity.
- `PUBLIC_BASE_URL`: presný HTTPS origin zvolenej aplikácie.
- `AUTH_TENANT_ID`, `AUTH_CLIENT_ID`, `AUTH_OWNER_ID`: Microsoft tenant, aplikácia a jediné povolené owner object ID.
- `AUTH_CLIENT_SECRET`: uložené iba v App Service settings; skript ho nevypisuje.

Microsoft callback je `<PUBLIC_BASE_URL>/oauth/microsoft/callback`. Skript vytvorí ročné prihlasovacie tajomstvo. Pred jeho expiráciou použi `-RotateSecret`; po overení nového prihlásenia odstráň staré tajomstvo v Entra. OAuth kódy a login stavy sú jednorazové, downstream tokeny sú viazané na presnú `/mcp` resource a scope `polls.manage`. Podpis Microsoft ID tokenu, issuer, audience, čas, nonce, tenant a owner ID sa overujú na serveri. Obnova tokenov je rotačná.

CI overuje pull requesty a nasadzuje iba push do príslušnej vetvy. Artefakt obsahuje explicitne vymenované runtime súbory; lokálne dáta, poverenia a pomocné priečinky sa nepublikujú. Po deployi over `/health`, načítanie kalkulačky, CSV export, OAuth metadata a ručne jedno Microsoft prihlásenie. Overením nesmieš publikovať vymyslený testovací prieskum do produkcie.

## Pripojenie a ranná úloha

V ChatGPT pridaj vlastný MCP plugin **Political Polls** s produkčnou adresou z tabuľky. Zvoľ OAuth s dynamickou registráciou (DCR) a prihlás sa vlastníckym Microsoft účtom. Netreba zadávať Microsoft client secret do ChatGPT.

Server povoľuje iba oficiálne ChatGPT callback adresy vrátane `https://chatgpt.com/connector_platform_oauth_redirect`; v autorizačných odpovediach vracia presný issuer. Server poskytuje `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp` a `/.well-known/oauth-authorization-server`.

Najprv v bežnom chate over `get_instructions` a `get_current_polls` a potom celý research jednej agentúry. Až s funkčným pripojením vytvor cloudovú naplánovanú úlohu s [pripraveným promptom](chatgpt-scheduled-prompt.txt), pluginom Political Polls a web search. Rozvrh: **každý deň 07:00 Europe/Bratislava**, aj cez víkendy, s automatickým posunom letného času. Nepoužívaj pevný UTC čas. Nasadenie Azure samo nevytvára ani neaktivuje ChatGPT úlohu. Jej prvý beh a oprávnenie publikovať treba overiť v ChatGPT.

Nástroje: `get_instructions`, `get_current_polls`, `validate_poll`, `publish_poll`, `record_check`. GPT získava zverejnené mandáty z dôveryhodných podkladov vrátane výsledkov webového vyhľadávania. Otvorenie stránky nie je povinné, ak získaný obsah explicitne uvádza agentúru, pôvodný dátum zverejnenia a kompletný rozpis 150 mandátov toho istého prieskumu. Cache miss, Timeout, HTTP 403 ani paywall vtedy publikáciu neblokujú. Konkrétne údaje a URL sa ukladajú do `source.evidence`. Server vykonáva štrukturálnu validáciu a bezpečný zápis, sám nepotvrdzuje pravdivosť získaného obsahu.

Po zmene promptu v repozitári nahraď aj celý text už uloženej naplánovanej úlohy v ChatGPT. Nasadenie servera nemení jej uložené zadanie.

PS + Demokrati alebo iná koalícia uvedená v zdroji ako jedna položka sa ukladá ako jedna nová strana so všetkými mandátmi. GPT ju nesmie rozdeliť, pripočítať k samostatným členom ani zmiešať s alternatívnym modelom prieskumu. Ak mandáty chýbajú alebo nie sú overiteľné, zostáva posledný overený prieskum. Denný run neodosiela newsletter.

Oficiálne podklady: [MCP OAuth a pripojenie](https://developers.openai.com/plugins/build/auth), [ChatGPT Scheduled tasks](https://learn.chatgpt.com/docs/automations), [App Service run from package](https://learn.microsoft.com/en-us/azure/app-service/deploy-run-package).
