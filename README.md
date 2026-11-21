# Asset Oracle Backend

API, background workers and smart contracts for **Asset Oracle**, a prediction-market and real-world-data oracle on Asset Chain.

> **Testnet only.** Everything currently targets the Asset Chain **Enugu testnet** (chain ID `42421`). See [docs/MAINNET-READINESS-GATE.md](docs/MAINNET-READINESS-GATE.md) before any real-value deployment.

- Public documentation (user guides, contracts, developer API): https://docs.assetoracleapp.xyz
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
| `FRONTEND_URL` | Comma-separated extra origins allowed by CORS (e.g. preview deployments). |
| `ASSET_CHAIN_RPC_URL`, `ASSET_CHAIN_ID` | Optional overrides; defaults come from `NETWORK`. |
| `ADMIN_WALLET_ADDRESS`, `MARKET_CREATOR_WALLET_ADDRESSES` | Wallets with admin / market-creator rights. |
| `COINGECKO_API_KEY`, `FRED_API_KEY`, `SPORTMONKS_API_TOKEN`, ... | Market data providers (see [docs/MARKET_DATA_PROVIDERS.md](docs/MARKET_DATA_PROVIDERS.md)). |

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

## Security

Never commit `.env` files, private keys or recovery phrases. Signing keys for deployment and automation belong in protected GitHub Environments, never in source.
