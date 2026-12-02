# Asset Oracle Backend

API, background workers and smart contracts for **Asset Oracle**, a prediction-market and real-world-data oracle on Asset Chain.

> **Testnet live, mainnet in preparation.** Everything runs on the Asset Chain **Enugu testnet** (chain ID `42421`).
> See [docs/MAINNET-READINESS-GATE.md](docs/MAINNET-READINESS-GATE.md) before any real-value deployment.

- Public documentation (user guides, contracts, developer API): https://docs.assetoracleapp.xyz
- Frontend: [Asset-Oracle-Labs/asset-oracle](https://github.com/Asset-Oracle-Labs/asset-oracle)
- Contracts: [contracts/README.md](contracts/README.md)
- How the two services and the bot are set up: [docs/BOT_SERVICE.md](docs/BOT_SERVICE.md)

## What is live on testnet (December 2026)

| Product | Contract (Enugu) | Notes |
| --- | --- | --- |
| Asset Oracle Verify | `0x0AA49939B48639A34b78514f330B1CCFb2510290` | Five validator seats, 3 of 5 decide. Holds no funds. |
| Asset Oracle Markets V5 | `0x3636eb0cFB9C5D335A8907F31a7b98E78e25e08d` | YES/NO markets in USDC; results come from Verify. New markets are paused and the generator is off. |
| Quick Rounds v2 | `0x8476E5dE5f083b3547A1F7f5D1a84C348B5984b2` | 5-minute BTC up/down, deployed in block 4596267. The only product open to testers. |

Owner of all three: `0x3d3724d20d9d5db5a40819869057b37465a0c67d`. Older contracts (markets V3, the first Quick Rounds
contract) are retired; their source stays in `contracts/` for the record.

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
| `contracts/` | Hardhat workspace: `AssetOracleVerify`, `AssetOracleMarketManagerV5`, `QuickRounds`, proposal-fee escrows, older versions, tests. |
| `config/` | Market generation templates (`market-generation-templates.json`). |
| `scripts/` | Operational, audit and dry-run scripts. |
| `docs/` | Internal runbooks and design notes (public docs live in the frontend repo's `docs/`). |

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
| `NETWORK` | `testnet` (default) or `mainnet`. Picks chain, fee token, CORS list and DB constraints. See [Networks](#networks). |
| `DATABASE_URL` | Postgres connection string (required). Use a separate database per network. |
| `FRONTEND_URL`, `PUBLIC_SITE_URL` | Extra CORS origins (comma-separated) and the site address used in alert links. |
| `ASSET_ORACLE_MARKET_MANAGER_ADDRESS` + `ASSET_ORACLE_NEW_CONTRACT_VERIFIED=true` | The market contract (Markets V5). Ignored unless both are set. |
| `ADMIN_WALLET_ADDRESS`, `AUTOMATION_WALLET_ADDRESS` | The owner wallet and the bot's public address. |
| `VERIFY_VALIDATOR_ADDRESSES` | The five validators (exactly 5, comma-separated). |
| `BOT_ENABLED` | `false` on the web service, `true` on the bot service. Unset = on for testnet, off for mainnet. |
| `AUTOMATION_PRIVATE_KEY`, `QUICK_ROUNDS_ADDRESS`, `QUICK_ROUNDS_OPERATOR_PRIVATE_KEY` | Bot service only. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_*_CHAT_ID` | Alerts ([docs/TELEGRAM_ALERTS.md](docs/TELEGRAM_ALERTS.md)). |
| `COINGECKO_API_KEY`, `FRED_API_KEY`, `API_FOOTBALL_API_KEY`, ... | Market data providers ([docs/MARKET_DATA_PROVIDERS.md](docs/MARKET_DATA_PROVIDERS.md)). |

See `.env.example` for the full, commented list.

## Networks

The same code runs as two separate deployments, each with its own database and env. All network values live in [`src/config/network.ts`](src/config/network.ts).

| | `NETWORK=testnet` (default) | `NETWORK=mainnet` |
| --- | --- | --- |
| Chain | Asset Chain Enugu testnet, 42421 | Asset Chain mainnet, 42420 |
| RPC | `https://enugu-rpc.assetchain.org` | `https://mainnet-rpc.assetchain.org` |
| Explorer | `https://scan-testnet.assetchain.org` | `https://scan.assetchain.org` |
| Fee token | USDC `0xc33741fddEBeA854d265db6F9707900Efb0211a2` (6 decimals) | USDT `0x26E490d30e73c36800788DC6d6315946C4BbEa24` (decimals read on-chain at startup) |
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

Database tables are created with `CHECK` constraints for the configured network (e.g. `chain_id = 42420`, `token = 'USDT'` on mainnet). On an existing testnet database nothing changes: the tables already exist with the testnet values.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Run the API with live reload. |
| `npm run build` / `npm start` | Compile to `dist/` and run it. |
| `npm run typecheck` | Type-check without emitting. |
| `npm test` | Run the unit tests. |
| `npm run automate:*` | Run a background worker once (after `npm run build`). |
| `node dist/workers/botSupervisor.js` | Run the always-on bot (what the bot service runs). |

## Security

Never commit `.env` files, private keys or recovery phrases. Signing keys for deployment and automation belong in protected GitHub Environments, never in source.
