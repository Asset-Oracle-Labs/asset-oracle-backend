# Asset Oracle Backend

API, background workers and smart contracts for **Asset Oracle**, a prediction-market and real-world-data oracle on Asset Chain.

> **Mainnet and testnet are both live.** Mainnet is open on Asset Chain (`42420`) with USDT, on the contract set
> deployed on 26 Dec 2026 (Markets V7, Verify V2, exchange V2, parlay V2, ten Quick Rounds V2 contracts, Agent
> Allowance, rewards pot), owned by a 48-hour owner timelock ([docs/NEXT-SET-DEPLOY.md](docs/NEXT-SET-DEPLOY.md)).
> Its Quick Rounds are paused for now. BNB Chain (`56`) and Base (`8453`) still hold the first mainnet set (Markets V6,
> [docs/MAINNET-V6.md](docs/MAINNET-V6.md)) and show "coming soon" on the site. Testnet runs on the Asset Chain
> **Enugu testnet** (`42421`).
> See [docs/MAINNET-READINESS-GATE.md](docs/MAINNET-READINESS-GATE.md) before any real-value deployment.

- Public documentation (user guides, contracts, developer API): https://docs.assetoracleapp.xyz
- Frontend: [Asset-Oracle-Labs/asset-oracle](https://github.com/Asset-Oracle-Labs/asset-oracle)
- Contracts: [contracts/README.md](contracts/README.md)
- How the two services and the bot are set up: [docs/BOT_SERVICE.md](docs/BOT_SERVICE.md)

## What is live on testnet (December 2026)

| Product | Contract (Enugu) | Notes |
| --- | --- | --- |
| Asset Oracle Verify | `0xF5a8498Ff636b01AFff8285777BfFE400fFa3321` | Five validator seats, 3 of 5 decide. Holds no funds. |
| Asset Oracle Markets V5 | Set by `ASSET_ORACLE_MARKET_MANAGER_ADDRESS` on each service | YES/NO markets in USDC; results come from Verify. The configured address is authoritative; do not use a repository fallback. |
| Quick Rounds (Bitcoin) | `0x5e54d2A7954f6C9bcA4cF6a22aEAb765A75b25Ef` | 5-minute up/down rounds in Test USDC. Deployed 7 Dec 2026, block 4609430. |
| Quick Rounds (Ethereum) | `0x3c69A78e214A06c17a7ef8c29edeF07b711C9b8c` | Same contract, ETH prices. Block 4609437. |
| Quick Rounds (Gold) | `0x7d786a9E308012DfFA8500086f8F070170D18B2E` | Same contract, PAX Gold (PAXG) prices. Block 4609439. |
| Quick Rounds (Solana) | `0x3CdDDDeDddAEBd8099838D7335daE66005A7129A` | Same contract, SOL prices. Block 4609441. |
| Quick Rounds (BNB) | `0x8E5D1C8b89f1e9f5eD61c788F1Dce2D4903b4b6f` | Same contract, BNB prices. Deployed 11 Dec 2026, block 4622909. |

Owner on testnet: `0x3d3724d20d9d5db5a40819869057b37465a0c67d`. Testnet also runs Quick Rounds on Zcash, HYPE, XRP
and Pi Network (addresses in each service's `QUICK_ROUNDS_<ASSET>_ADDRESS`). Mainnet addresses for every chain are on
the site's [Verified contracts](https://github.com/Asset-Oracle-Labs/asset-oracle/blob/main/docs/verified-contracts.md)
page; on Asset Chain the first set (Markets V6 and the first Quick Rounds contracts) is retired. Older contracts (markets V3 and V4, the first Quick Rounds contract)
are retired and their source has been removed from this repository.

## How it runs

| Service | What it is | Key settings |
| --- | --- | --- |
| Backend web service | The API (`node dist/server.js`). | `BOT_ENABLED=false`; no private keys. |
| Bot service | All scheduled work: market lifecycle, evidence, results, Telegram, Quick Rounds prices (`Dockerfile`). | `BOT_ENABLED=true`; `AUTOMATION_PRIVATE_KEY`, `QUICK_ROUNDS_*`. |
| Frontend | Testnet on Render (`testnet.assetoracleapp.xyz`); mainnet on Cloudflare (`assetoracleapp.xyz`). | See the frontend repo. |

Both backend services share one Postgres database. Details: [docs/BOT_SERVICE.md](docs/BOT_SERVICE.md).

## What's in here

| Path | Contents |
| --- | --- |
| `src/server.ts` | Express API entry point (CORS, rate limits, routes, DB initialisation). |
| `src/routes/` | HTTP routes: markets, wallet sign-in, paid submissions, evidence, referrals, stats, Telegram, Verify, data sources, health. |
| `src/services/` | Business logic and Postgres stores, data-provider integrations, on-chain verification, indexers. |
| `src/workers/` | The bot: `botSupervisor.ts` runs the jobs in `botSchedule.ts` (lifecycle, resolution, evidence, Telegram, Verify, Data, Quick Rounds, generator). |
| `contracts/` | Hardhat workspace: `AssetOracleVerify`, `AssetOracleMarketManagerV7` (Asset Chain mainnet), `AssetOracleMarketManagerV6` (BNB Chain and Base), `AssetOracleMarketManagerV5` (testnet), position exchange, parlays, results, `QuickRounds`, proposal-fee escrows, tests. |
| `config/` | Market generation templates (`market-generation-templates.json`). |
| `scripts/` | Operational, audit and dry-run scripts. |
| `docs/` | Internal runbooks and design notes (public docs live in the frontend repo's `docs/`). |
| `src/mcp/` | The MCP server for AI agents at `/mcp`: read tools and prepared actions the person signs. See [docs/MCP.md](docs/MCP.md). |

## Tech stack

Node.js 22, TypeScript, Express 5, PostgreSQL (`pg`), viem, zod. Contracts use Solidity 0.8.28 with Hardhat and OpenZeppelin.

## Getting started

```bash
npm install
cp .env.example .env    # fill in DATABASE_URL and the other values
npm run dev             # API on http://localhost:3000
```

Tables are created automatically on startup. Key settings:

| Variable | Purpose |
| --- | --- |
| `NETWORK` | `testnet` (default) or `mainnet`. Picks testnet/mainnet policy. Additional mainnet EVM deployments use the `CUSTOM_CHAIN_*` settings below. See [Networks](#networks). |
| `TESTNET_FEE_TOKEN_ADDRESS` | Testnet only: our Asset Oracle Test USDC (tUSDC). Empty keeps Asset Chain's test USDC. Ignored on mainnet. See [docs/TEST-USDC.md](docs/TEST-USDC.md). |
| `DATABASE_URL` | Postgres connection string (required). Use a separate database per network. On Supabase, use the session pooler (port 5432), not the transaction pooler: the bot's jobs hold advisory locks for a whole run. |
| `DB_POOL_MAX`, `DB_IDLE_TIMEOUT_MS`, `DB_FULL_RETRY_MS` | The API's connection pool (default 5 connections, idle ones closed after 10 s, a full pooler retried for 15 s). The bot's jobs have their own smaller pools: see [docs/BOT_SERVICE.md](docs/BOT_SERVICE.md#database-connections). |
| `FRONTEND_URL`, `PUBLIC_SITE_URL` | Extra CORS origins (comma-separated) and the site address used in alert links. |
| `ASSET_ORACLE_MARKET_MANAGER_ADDRESS` + `ASSET_ORACLE_NEW_CONTRACT_VERIFIED=true` | Required on every deployment; exact active manager address. No source-code fallback. |
| `ADMIN_WALLET_ADDRESS`, `AUTOMATION_WALLET_ADDRESS` | The owner wallet and the bot's public address. |
| `VERIFY_VALIDATOR_ADDRESSES` | The five validators (exactly 5, comma-separated). |

Validator authorization and settlement use only this five-wallet Verify roster. There is no fallback to an older three-wallet roster; missing or invalid configuration fails closed.
| `BOT_ENABLED` | `false` on the web service, `true` on the bot service. Unset = on for testnet, off for mainnet. |
| `AUTOMATION_PRIVATE_KEY`, `QUICK_ROUNDS_OPERATOR_PRIVATE_KEY`, `QUICK_ROUNDS_ADDRESS` (BTC), `QUICK_ROUNDS_ETH_ADDRESS`, `QUICK_ROUNDS_GOLD_ADDRESS`, `QUICK_ROUNDS_SOL_ADDRESS`, `QUICK_ROUNDS_BNB_ADDRESS`, `QUICK_ROUNDS_ZEC_ADDRESS`, `QUICK_ROUNDS_HYPE_ADDRESS`, `QUICK_ROUNDS_XRP_ADDRESS`, `QUICK_ROUNDS_PI_ADDRESS` | Bot service only. New assets are deployed with **Actions → Deploy Asset Oracle Quick Rounds** (choose the asset); the run prints the settings to add. |
| `EVM_CHAINS_JSON` | Optional allowlist of mainnet EVM chains for chain-aware market reads/publication. Exactly one enabled chain must be marked `default`. |\n| `CUSTOM_CHAIN_*` | Runs one deployment against a single other EVM chain. Not used by the shared mainnet service: BNB and Base run through `EVM_CHAINS_JSON` (see [Markets V6 on mainnet](docs/MAINNET-V6.md)). |\n| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_*_CHAT_ID` | Alerts ([docs/TELEGRAM_ALERTS.md](docs/TELEGRAM_ALERTS.md)). |
| `COINGECKO_API_KEY`, `FRED_API_KEY`, `API_FOOTBALL_API_KEY`, ... | Market data providers ([docs/MARKET_DATA_PROVIDERS.md](docs/MARKET_DATA_PROVIDERS.md)). |

See `.env.example` for the full, commented list.

## Networks

The same code runs as two separate deployments, each with its own database and env. All network values live in [`src/config/network.ts`](src/config/network.ts).

| | `NETWORK=testnet` (default) | `NETWORK=mainnet` |
| --- | --- | --- |
| Chain | Asset Chain Enugu testnet, 42421 | Asset Chain mainnet, 42420 |
| RPC | `https://enugu-rpc.assetchain.org` | `https://mainnet-rpc.assetchain.org` |
| Explorer | `https://scan-testnet.assetchain.org` | `https://scan.assetchain.org` |
| Fee token | Test USDC `0x5f7277C83fDbB55D04aa86cef530fF606D8E5dEF` (6 decimals) | USDT `0x26E490d30e73c36800788DC6d6315946C4BbEa24` (decimals read on-chain at startup) |
| Proposal fee | 10 USDC | 10 USDT |
| CORS | `testnet.assetoracleapp.xyz` only | `assetoracleapp.xyz`, `www.assetoracleapp.xyz` |

Network-specific secrets use a `TESTNET` / `MAINNET` prefix, so a mainnet service can never pick up testnet addresses:

| Testnet (unchanged) | Mainnet |
| --- | --- |
| `ASSET_ORACLE_PAID_SUBMISSIONS_TESTNET_ENABLED` | `ASSET_ORACLE_PAID_SUBMISSIONS_MAINNET_ENABLED` |
| `ASSET_ORACLE_TESTNET_PAID_SUBMISSION_TREASURY_ADDRESS` | `ASSET_ORACLE_MAINNET_PAID_SUBMISSION_TREASURY_ADDRESS` |
| `ASSET_ORACLE_TESTNET_PAID_SUBMISSION_ESCROW_ADDRESS` | `ASSET_ORACLE_MAINNET_PAID_SUBMISSION_ESCROW_ADDRESS` |
| `ASSET_ORACLE_TESTNET_PAYMENT_CONFIRMATIONS` | `ASSET_ORACLE_MAINNET_PAYMENT_CONFIRMATIONS` |
| `ASSET_ORACLE_TESTNET_RPC_URL` | `ASSET_ORACLE_MAINNET_RPC_URL` |

A mainnet service additionally needs, after the contracts are deployed:

- `ASSET_ORACLE_MARKET_MANAGER_ADDRESS` (+ `ASSET_ORACLE_NEW_CONTRACT_VERIFIED=true`) — the server refuses to start on mainnet without it.
- `BOT_ENABLED=true` on the bot service (on mainnet the bot stays off until this is set on purpose).
- `ASSET_ORACLE_INDEXER_START_BLOCK` / `ASSET_CHAIN_INDEXER_START_BLOCK` if the indexers are enabled (no default on mainnet).

**Owner's fees page (Admin → Fees).** `POST /api/markets/admin/platform-fees/session` (owner wallet only) lists every fee this network charges, per chain, and the wallets it went to (half hidden): Markets trading fee (treasury and creator parts), settlement fee (treasury and validators parts), lost dispute bonds and rounding, the position exchange fee, each Quick Rounds contract's fee, the proposal fee escrow and paid API plans. Fee events are read from each chain into `platform_fee_events`, in the background every 10 minutes and when the page is opened. It reads the contracts above plus `EVM_CHAINS_JSON` (`contracts.positionExchange`, `quickRounds`, `proposalEscrow`); a contract's first block comes from `deploymentBlocks.<name>`, else the block its code first appears, else the Markets start block. Optional: `PLATFORM_FEES_BLOCKS_PER_CALL` (default 2000) and `PLATFORM_FEES_BACKGROUND=off`.

Paid-submission quotes and intents persist their originating `chain_id`; existing rows are backfilled during startup. Payment verification checks the stored chain against the configured RPC, and transaction-hash uniqueness is scoped by chain. Testnet continues to use its existing Enugu chain ID, USDC token, and fee policy.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Run the API with live reload. |
| `npm run build` / `npm start` | Compile to `dist/` and run it. |
| `npm run typecheck` | Type-check without emitting. |
| `npm test` | Run the unit tests. |
| `npm run automate:*` | Run a background worker once (after `npm run build`). |
| `node dist/workers/botSupervisor.js` | Run the always-on bot (what the bot service runs). |

## Operations (testnet)

**Wallets that pay testnet gas (RWA).** Keep each above 5 RWA, the Quick Rounds bot above 10 (it pays for every asset).
The bot also warns the admin group when one runs low.

| Wallet | Address |
| --- | --- |
| Markets bot | `0xc476bcbbF4ebF0D11AfA513B19b70e1f1A1Af39E` |
| Quick Rounds bot (every asset) | `0x70431659dac1d538ccf8f7402c43e272bd2c458b` |
| Validator V1 | `0xe2d80c543b5f83a1ed75c0e334ae56007cffcf9c` |
| Validator V2 | `0x9b829cedfaded274dbe89e2495f4816e1195a49d` |
| Validator V3 | `0x6253307f3c54076d13e4561f2210728fd6668096` |
| Validator V4 | `0x4f37eaa7a0d1af95502b8abec29ee0ea6cec4470` |
| Validator V5 | `0x8132b65ca15df458f438a889a5274bc41ec885f0` |

The deployer wallet (`ENUGU_DEPLOYER_PRIVATE_KEY` in GitHub) only pays when a contract is deployed. The **Deploy Asset Oracle Test USDC** run prints its
address and balance first, and stops without sending anything when it has less than 0.2 RWA.

**Read-only health check.** Actions → **Testnet diagnostics (read-only)** prints: bot jobs, markets by category,
Regional readings, the last four Quick Rounds prices for each asset, the gas of every wallet above, and the
database counts. No secrets, no writes.

**Regional readings.** `GET /api/markets/public/regional-readings?ids=…` (up to 40 Regional markets) returns the latest
reading for each card (rain and its chance, heat, PM2.5, waves, river flow, quake and fire counts so far, Wikipedia
views). Display only, cached 20 minutes per market; markets still settle from evidence collected after they close.

## Security

Never commit `.env` files, private keys or recovery phrases. Signing keys for deployment and automation belong in protected GitHub Environments, never in source.
