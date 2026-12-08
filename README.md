# Political Parties Coalition Calculator

This repository runs on **Node.js 24 LTS** using Express and the original front-end assets.

## Getting Started

```bash
npm ci
npm start        # or PORT=3000 npm start
npm test
```

On first use, the server imports the CSV files in the project root into a persistent snapshot. Later deployments never replace an existing snapshot. Locally it lives in the ignored `.local/data/` directory; Azure requires private Blob Storage. The server serves:

- `/` – main calculator (renders `index.html` with poll dropdown options)
- `/fetch` – REST endpoint returning poll data for the selected agency/date
- `/submit` and `/submit_with_exclusions` – coalition combination calculators
- `/results`, `/exclusions`, `/percent` – auxiliary pages
- `/api/model-polls` – dated, sourced percentages for the model, plus other known parties at zero
- `/static/*` – static assets (images, CSV with percentages, etc.)
- `/PollsSeats.csv`, `/PartyColors.csv`, `/creditInfo.csv` – consistent CSV exports of current live data
- `/health` – application version and persistent storage readiness
- `/mcp` – authenticated Streamable HTTP MCP server for polling updates

The MCP agent researches the latest NMS, IPSOS, AKO and Focus polls using web search and publishes only explicitly reported seat counts. It never calculates seats from percentages. A published electoral coalition such as **PS + Demokrati** remains one separate party. The elections dataset is preserved.

Each update validates 150 seats, the original publication date and unique parties, archives the previous snapshot and uses an ETag condition to prevent lost concurrent updates. Poll rows, credits, colors, sources and the revision are committed together in one private JSON snapshot; `PollsSeats.csv` is generated from that snapshot. The repository CSV files are bootstrap data, not files rewritten inside the deployment package.

`develop` deploys to `politicalpartiesdev`, `main` to `politicalparties`. Their storage containers and OAuth registrations are separate. See [Azure and ChatGPT setup](docs/azure-mcp.md) and the [daily 07:00 task prompt](docs/chatgpt-scheduled-prompt.txt).

## Interface

The calculator, coalition results, exclusions, percentage model and error page share the same responsive interface and locally hosted Source Sans 3 / Source Serif 4 fonts. The UI uses native JavaScript and SVG, with no external UI libraries or font CDNs. Existing Google Analytics is enabled only on the two deployed Azure domains.

Coalition selection updates the existing chart in place. Returning from results restores the session's source, selection and manual seat edits. The results identify applied exclusions and distinguish an empty calculation from a filter with no matches. SVG, PNG, JPEG, CSV and Excel exports and browser print/PDF remain available.

The percentage model offers a dated dropdown and agency buttons in the same style and agency order as the main calculator. It includes the verified AKO poll published on 1 December 2026. Opening the model selects the main calculator's chosen poll when available, otherwise the newest poll. Switching the source or pressing Reset restores percentages, party names, coalition thresholds and inclusion filters, and removes added parties; parties without a reported percentage stay available at zero and are marked as such. A joint PS + Demokrati poll has one coalition slider (7% threshold), with no separate member sliders. Individual polls restore PS and Demokrati separately. User scenarios remain browser-local.

`lib/model-poll-presets.json` supplies sourced initial percentages for the current polls, including published values below the threshold. MCP publications may provide the optional `percentages` array (`name`, `percent`, optional `coalition` and `color`). These values are validated and archived atomically with the poll. Missing percentages can also be added to the identical existing poll; conflicting same-date values require review. The daily server instructions request this enrichment. A newer seat-only publication appears with its current date and `available: false` in `/api/model-polls`. The model explains that verified percentages are missing and disables editing until another poll is selected or percentages are supplied. Percentages are never inferred from seats or borrowed from an older poll, and the original published-seat calculator remains independent of the illustrative model.

Page assets include the release version in their URLs. Deployment verification waits for the exact source commit and checks all pages, UI assets, font subsets, protected MCP and stored poll datasets.
