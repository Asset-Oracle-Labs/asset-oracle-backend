# Asset Oracle Backend

API, background workers and smart contracts for **Asset Oracle**, a prediction-market and real-world-data oracle on Asset Chain.

> **Testnet only.** Everything currently targets the Asset Chain **Enugu testnet** (chain ID `42421`). See [docs/MAINNET-READINESS-GATE.md](docs/MAINNET-READINESS-GATE.md) before any real-value deployment.

- Frontend: [assetoracle/asset-oracle](https://github.com/assetoracle/asset-oracle)
- Contracts: [contracts/README.md](contracts/README.md)

## What's in here

| Path | Contents |
| --- | --- |
| `src/server.ts` | Express API entry point (CORS, rate limits, routes, DB initialisation). |
| `src/routes/` | HTTP routes: markets, paid submissions, evidence, referrals, stats, data sources, health. |
| `src/services/` | Business logic and Postgres stores, data-provider integrations, on-chain verification, indexers. |
| `src/workers/` | Scheduled jobs: market lifecycle automation, evidence collection, resolution verification, proposal generation. |
| `contracts/` | Hardhat workspace: `AssetOracleMarketManager`, `ManualProposalFeeEscrow` and tests. |
| `scripts/` | Operational, audit and dry-run scripts. |
| `docs/` | Runbooks and design notes. |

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
| `DATABASE_URL` | Postgres connection string (required). |
| `FRONTEND_URL` | Comma-separated extra origins allowed by CORS (e.g. preview deployments). |
| `ASSET_CHAIN_RPC_URL`, `ASSET_CHAIN_ID` | Chain connection. |
| `ADMIN_WALLET_ADDRESS`, `MARKET_CREATOR_WALLET_ADDRESSES` | Wallets with admin / market-creator rights. |
| `COINGECKO_API_KEY`, `FRED_API_KEY`, `SPORTMONKS_API_TOKEN`, ... | Market data providers (see [docs/MARKET_DATA_PROVIDERS.md](docs/MARKET_DATA_PROVIDERS.md)). |

See `.env.example` for the full, commented list.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Run the API with live reload. |
| `npm run build` / `npm start` | Compile to `dist/` and run it. |
| `npm run typecheck` | Type-check without emitting. |
| `npm test` | Run the unit tests. |
| `npm run automate:*` | Run a background worker once (after `npm run build`). |

## Security

Never commit `.env` files, private keys or recovery phrases. Signing keys for deployment and automation belong in protected GitHub Environments, never in source.
