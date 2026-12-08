# Second-chain readiness (legacy single-chain override)

> **Architecture update — 8 December 2026:** This document describes the original `CUSTOM_CHAIN_*` approach, which swaps the entire deployment from one chain to another. It does **not** provide simultaneous multi-chain support. Do not use `CUSTOM_CHAIN_ID` or `VITE_CUSTOM_CHAIN_ID` to add BNB alongside Asset Chain. The target architecture and rollout gates are now documented in [MULTICHAIN-ARCHITECTURE.md](./MULTICHAIN-ARCHITECTURE.md).

Asset Oracle currently runs its product services as single-chain deployments. The legacy custom-chain override remains for isolated testing or a one-chain deployment, but it is not the architecture to use for the one-site/one-API multi-chain product.

## Legacy behaviour

Each deployment (one backend, one bot, one site) serves one chain. `NETWORK` (`testnet` or `mainnet`) decides behaviour: fees, validator rules and safety checks. The `CUSTOM_CHAIN_*` variables swap the chain underneath: its ID, RPC, explorer, gas token and stablecoin.

If any `CUSTOM_CHAIN_*` variable is set, all the required ones must be set, or the service refuses to start. Asset Chain IDs (42420, 42421) are refused as custom chains.

## Legacy backend and bot variables

| Variable | Example | Required |
| --- | --- | --- |
| `CUSTOM_CHAIN_ID` | `8453` | yes |
| `CUSTOM_CHAIN_NAME` | `Base` | yes |
| `CUSTOM_CHAIN_RPC_URL` | `https://…` | yes |
| `CUSTOM_CHAIN_EXPLORER_URL` | `https://…` | yes |
| `CUSTOM_CHAIN_FEE_TOKEN_ADDRESS` | the chain's USDT or USDC | yes |
| `CUSTOM_CHAIN_FEE_TOKEN_SYMBOL` | `USDT` or `USDC` | yes |
| `CUSTOM_CHAIN_SITE_URLS` | the site address(es), comma-separated | yes |
| `CUSTOM_CHAIN_NATIVE_SYMBOL` | `ETH`, `BNB` … (default `ETH`) | no |
| `ASSET_ORACLE_MARKET_MANAGER_ADDRESS` | the manager deployed on that chain | yes |
| `ASSET_ORACLE_INDEXER_START_BLOCK` | the manager's deployment block | yes (backend) |

`ASSET_CHAIN_RPC_URL` is ignored on a custom chain, so a leftover Asset Chain RPC can never be used by mistake. Remove `ASSET_CHAIN_ID` (or set it to the new chain ID) on a custom mainnet service.

## Legacy site build variables

`VITE_CUSTOM_CHAIN_ID`, `VITE_CUSTOM_CHAIN_NAME`, `VITE_CUSTOM_CHAIN_RPC_URL`, `VITE_CUSTOM_CHAIN_EXPLORER_URL`, `VITE_CUSTOM_CHAIN_FEE_TOKEN_ADDRESS`, `VITE_CUSTOM_CHAIN_FEE_TOKEN_SYMBOL`, `VITE_CUSTOM_CHAIN_SITE_URL` (all required together), plus optional `VITE_CUSTOM_CHAIN_NATIVE_SYMBOL` and `VITE_CUSTOM_CHAIN_LOGO`. The build fails if the set is incomplete. Contract addresses use the usual `VITE_*_ADDRESS` variables.

## Contracts

`contracts/hardhat.config.ts` adds a `custom` network when `CUSTOM_CHAIN_ID` and `CUSTOM_CHAIN_RPC_URL` are set (explorer verification with `CUSTOM_CHAIN_EXPLORER_API_URL` and `CUSTOM_CHAIN_EXPLORER_API_KEY`).

## Legacy limitations

- A custom chain replaces the selected chain; it does not add another chain to the same API or frontend.
- The existing application still contains global `NETWORK` and contract-address assumptions.
- The old recommendation to create separate Render services, databases and sites per chain is superseded by the single-service multi-chain target in [MULTICHAIN-ARCHITECTURE.md](./MULTICHAIN-ARCHITECTURE.md).
- Do not enable real-value operations on a custom chain until its contract deployment, validator set, tokens, permissions, RPC and indexer configuration have been independently checked.
