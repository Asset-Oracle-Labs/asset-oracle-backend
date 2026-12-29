# Asset Oracle market data providers

Backend-only provider clients and admin-authenticated routes. Provider credentials are read from backend environment variables and are never sent to the browser. These integrations collect source evidence; they do not select market outcomes or authorize settlement.

## Approved provider coverage

| Segment | Provider | Status / purpose |
|---|---|---|
| Digital Assets | CoinGecko | Active; target-coin market data and token metadata by CoinGecko coin ID |
| Digital Assets | DexScreener | Active; DEX token pairs, prices, liquidity and volume |
| Digital Assets | FireScreener | Reserved; pending official API availability, no scraping or guessed endpoints |
| RWA | DeFiLlama | Implemented; protocol TVL and DEX overview |
| RWA | DexScreener | Implemented; token pair and liquidity discovery |

| Economic & financial | FRED | Implemented; series observations |
| Economic & financial | World Bank | Implemented; country indicator observations |
| Regional & global events | GDELT | Implemented; article discovery with bounded timespan |
| Regional & global events | Open-Meteo | Active (Milestone 3): 28 cities' high temperature, rain and PM2.5 (22 African); sea waves at 12 spots (10 African coasts, Nazaré, Hawaii's North Shore); flow of 13 rivers (11 African, the Amazon, the Mississippi). Lines from recent averages |
| Regional & global events | USGS | Active (Milestone 3): daily earthquake counts for Africa, the East African Rift, North Africa and the Mediterranean, Japan and the world |
| Regional & global events | NASA FIRMS | Removed 29 Dec 2026: NASA's country fire search kept refusing (HTTP 400), so the fire markets were taken out |
| Regional & global events | Wikipedia | Active (Milestone 3): page views per week, single page or head-to-head |
| Economic & financial | Frankfurter (ECB) | Second source for exchange rates it covers; >1% disagreement goes to validators |
| RWA | CoinGecko | Tokenized stocks (xStocks: Tesla, Nvidia, Apple, S&P 500, SpaceX), weekdays only. CoinMarketCap RWA removed |
| Sports | Sportmonks | Implemented; fixtures by date |
| Sports | API-Football | Implemented; fixtures by date, optional league and season |

## FRED observation semantics

The FRED adapter used by market evidence always requests the newest available observation first and limits the response to one record. Optional `units` can request a documented FRED transformation (for example, `pc1` for percent change from a year earlier). A configured metric such as `observations.0.value` therefore resolves to that latest returned value, not the oldest observation in the series. Reviewers must still inspect the observation date and release cadence; a latest observation may remain unchanged until the next scheduled data release.

## Category-scoped provider dispatch

Market processing must select providers from the market's own category before making any external request. The selector in `src/services/marketProviderRouter.ts` enforces this allowlist:

| Market category | Eligible providers |
|---|---|
| Digital Assets | CoinGecko, DexScreener |
| RWA | DeFiLlama, DexScreener |
| Sports | Sportmonks, API-Football |
| Economics | FRED, World Bank |
| Regional | GDELT, Open-Meteo |

A market with a configured `resolutionRule.sourceId` narrows execution to that single provider, and a provider outside the category allowlist is rejected. Proposal validation also requires provider-specific query parameters (for example a CoinGecko coin ID, FRED series ID, or sports fixture date). `collectMarketEvidence(proposalId)` loads one approved proposal, applies the selector, calls only its configured provider and persists the raw response, retrieval timestamp, SHA-256 hash, metric value (when its configured path exists), and `UNREVIEWED` status. Duplicate provider responses are idempotently ignored. No global provider fan-out occurs.

## Admin API routes

All routes require a valid wallet session in the `Authorization: Bearer <session-token>` header and an admin wallet `address` in the JSON body.

| Method and path | Additional body fields |
|---|---|
| POST `/api/data-sources/coingecko/markets` | optional `vsCurrency`, `page`, `perPage` |
| POST `/api/data-sources/dexscreener/search` | `query` |
| POST `/api/data-sources/dexscreener/token-pairs` | `chain`, `tokenAddress` |
| POST `/api/data-sources/defillama/protocols` | none |
| POST `/api/data-sources/defillama/tvl` | `protocol` |
| POST `/api/data-sources/sports/sportmonks/fixtures` | `date` (YYYY-MM-DD) |
| POST `/api/data-sources/sports/api-football/fixtures` | `date` (YYYY-MM-DD), optional `league`, `season` |
| POST `/api/data-sources/economics/fred` | `seriesId`, optional `start`, `end` |
| POST `/api/data-sources/economics/world-bank` | `country`, `indicator`, optional `dateRange` |
| POST `/api/data-sources/regional/gdelt` | `query`, optional `maxRecords` |
| POST `/api/data-sources/regional/open-meteo/historical` | `latitude`, `longitude`, `startDate`, `endDate` |

Provider results include provider, source URL, retrieval timestamp and SHA-256 response hash. API credentials are sent in request headers where supported; FRED's query-string key is redacted from returned source references. This metadata helps trace evidence but does not itself prove an outcome.

## Market evidence API

The following endpoints are admin-wallet/session protected:

- `POST /api/market-evidence/:proposalId/collect` — collect one response from the proposal's configured provider and store it for review.
- `POST /api/market-evidence/:proposalId/list` — retrieve up to 100 stored evidence records for that proposal.

The evidence table is `market_data_evidence`; it is separate from `validator_source_links`, which records on-chain validator vote evidence. GDELT article searches accept a bounded `timespan` (for example `24h` or `7d`) and return the configured article list; evidence rules can count it using `articles.length`. The time window is relative to the evidence request time. Provider observations are always stored as `UNREVIEWED`. The admin-triggered endpoints remain available for manual collection. A standalone category-aware worker is now available as `npm run automate:market-evidence`. It processes only approved proposals whose resolution time is still in the future, uses each proposal's configured provider, skips proposals whose last collection attempt is still within the freshness interval, and uses a PostgreSQL advisory lock to prevent overlapping runs. Collection attempts are tracked separately from evidence records, so unchanged provider responses and failed requests do not trigger an API call on every scheduler tick. It never fans out across all providers. The worker remains disabled unless `MARKET_EVIDENCE_WORKER_ENABLED=true`. The scheduled GitHub Actions workflow `.github/workflows/market-evidence-worker.yml` runs every 15 minutes from `main` only when the repository Actions variable `MARKET_EVIDENCE_WORKER_ENABLED` is exactly `true`. Manual dispatch is subject to the same gate. It uses the `asset-oracle-testnet` GitHub Environment and must be configured with the dedicated Neon staging `DATABASE_URL`; it does not submit blockchain transactions or resolve markets.

Worker configuration:

- `MARKET_EVIDENCE_WORKER_ENABLED=false` by default.
- `MARKET_EVIDENCE_MAX_PER_RUN=10` maximum due proposals processed per run (bounded to 1–50).
- `MARKET_EVIDENCE_INTERVAL_MINUTES=15` default freshness interval.
- Optional category overrides: `MARKET_EVIDENCE_DIGITAL_ASSETS_INTERVAL_MINUTES (legacy CRYPTO variable remains supported)`, `MARKET_EVIDENCE_RWA_INTERVAL_MINUTES`, `MARKET_EVIDENCE_SPORTS_INTERVAL_MINUTES`, `MARKET_EVIDENCE_ECONOMICS_INTERVAL_MINUTES`, and `MARKET_EVIDENCE_REGIONAL_INTERVAL_MINUTES`.

Before enabling the repository variable, confirm the GitHub Environment `asset-oracle-testnet` contains the staging-only `DATABASE_URL` and the required provider secrets (`COINGECKO_API_KEY`, `SPORTMONKS_API_TOKEN`, `API_FOOTBALL_API_KEY`, and `FRED_API_KEY`). Keep the variable unset or `false` until the staging database target, provider credentials, database capacity, request quotas and desired cadence have been reviewed. Each scheduled run is a bounded batch of at most 10 due proposals by default. It stores provider snapshots as `UNREVIEWED`; validators must review them separately. Enabling this worker writes evidence and collection-attempt records to the configured database, but does not submit on-chain transactions, cast validator votes, or settle markets.

## Backend secrets

Set these only in the backend service's secret environment settings. Never commit values or expose them in frontend variables.

- `COINGECKO_API_KEY` — CoinGecko key; sent using the Demo or Pro API header.
- `COINGECKO_API_PLAN` — `demo` (default) or `pro`; selects the matching API host and authentication header.
- `FRED_API_KEY` — FRED observations. The evidence collector requests the newest observation first (`sort_order=desc`, `limit=1`) and supports documented unit transformations such as `pc1` (percent change from a year earlier).
- `SPORTMONKS_API_TOKEN` — Sportmonks Football API.
- `API_FOOTBALL_API_KEY` — API-Football v3.
- `FIRE_SCREENER_API_KEY` — reserve only if/when FireScreener publishes a supported API and authentication method.

DeFiLlama, DexScreener, World Bank, GDELT and Open-Meteo currently use public endpoints without a key in these adapters.

## Evidence and resolution safeguards

- Store source, retrieval timestamp, raw provider response, normalized value, verification status and final resolution record as distinct fields in the market evidence pipeline.
- Preserve original provider response and source hash; do not overwrite it with normalized data.
- Apply provider-specific freshness, rate-limit and response validation before evidence can be considered.
- Where available, corroborate critical facts with an independent provider.
- External providers never decide YES/NO, bypass human-validator consensus or independently trigger settlement.
- FireScreener remains unimplemented until official API documentation and access details are available.

## Deployment boundary

This change does not configure secrets, enable scheduled automation, change contract addresses, submit transactions or deploy services. Contract-specific automation and the Asset Chain indexer must be decoupled from abandoned deployments and prepared for the new contract manifest planned after development.

## Asset Chain full indexer

The backend includes a separate contract-independent Asset Chain indexer for Enugu testnet (chain ID 42421). It reads confirmed blocks through the official RPC and persists:

- Block number, hash, parent hash, timestamp and transaction count.
- Full transaction metadata and transaction receipts.
- Raw contract logs (address, topics, data and log index).
- Native value transfers and standard ERC-20 `Transfer` events, retaining integer token units.
- Wallet first-seen and last-seen block records.
- A durable block cursor and bounded reorg rewind.

This is distinct from the previous manager-event-only statistics indexer and does not require a manager contract address or ABI. It does not decode every custom contract event into business meaning; raw logs are retained so each future contract ABI can be applied after the new contract is deployed.

### Configuration

Keep disabled until the Enugu RPC and intended starting block have been reviewed:

- `ASSET_CHAIN_INDEXER_ENABLED=false`
- `ASSET_CHAIN_INDEXER_START_BLOCK=0` (genesis; set a later known block only when intentionally limiting historical coverage)
- `ASSET_CHAIN_INDEXER_POLL_MS=15000`
- `ASSET_CHAIN_INDEXER_BLOCKS_PER_POLL=3`
- `ASSET_CHAIN_INDEXER_CONFIRMATIONS=3`
- `ASSET_CHAIN_INDEXER_REORG_DEPTH=12`

The first full historical scan can be resource-intensive because each transaction receipt is fetched. Use bounded batches and monitor RPC rate limits and database growth. No on-chain transactions are sent.

### Admin endpoints

These endpoints require the same wallet session and admin authorization as other data-source routes:

- `POST /api/data-sources/asset-chain/indexer/status` — cursor and indexed block/transaction/log/transfer/wallet totals.
- `POST /api/data-sources/asset-chain/wallet` — indexed transactions and transfers for a wallet.
- `POST /api/data-sources/asset-chain/contract-events` — raw logs emitted by a contract.

The SubQuery starter template `asset-chain-testnet-starter` is a separate local-development route. No hosted SubQuery GraphQL endpoint has been verified, so this implementation uses the official RPC directly and leaves hosted SubQuery connectivity for when a real endpoint and schema are supplied.

## AssetClaw Markets (partner)

`ASSETCLAW_API_KEY` (header `x-api-key`; free plan: 20 requests a minute, 2,000 a day). Asset Chain tokens from
Asset Chain Swap. Source id `assetclaw`.

- **One AssetClaw market at a time (owner, 11 Dec 2026):** every `assetclaw` template (SHALOM and WNT price, volume
  and trades, the Genesis 625 sales markets and discovered tokens) shares one slot. While an AssetClaw market is still
  open for stakes (a waiting or published candidate, or a waiting or approved proposal, with `closesAt` in the future),
  no other AssetClaw market is generated. When it closes, the template that has waited longest opens next; a token the
  thin-pool guard skips hands the turn to the next template.
- **Markets:** SHALOM and WNT (`*-median-price-up-5`, `*-median-price-down-5`), outside the daily group quota and
  taking their turn in the AssetClaw slot above. Metric `median_price_change_24h_pct`: the median of the token's 24 hourly closes in its
  main pool (pinned when the market opens) over the last 24 hours, against the 24 hours before. Read from hourly candles,
  which AssetClaw keeps for the life of the pool, so evidence can be collected and checked at any time after close.
- **Data feeds:** price, 24-hour volume, pool liquidity and holders for each token, read hourly (one request per token).
- Credit "Data: AssetClaw Markets" (assetclaw.xyz/markets). Using it in our data feeds is agreed with AssetClaw as a
  partner.
