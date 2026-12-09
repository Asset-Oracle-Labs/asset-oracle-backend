# Custom EVM chain deployment

This runbook describes how to run Asset Oracle against an additional EVM mainnet (for example BNB Smart Chain or Base) without changing the existing Asset Chain Enugu testnet deployment.

## Isolation model

- Keep the testnet deployment on `NETWORK=testnet` with every `CUSTOM_CHAIN_*` variable unset.
- Configure each additional mainnet API/worker deployment with `NETWORK=mainnet` and its own complete `CUSTOM_CHAIN_*` profile.
- Use the mainnet database for mainnet chain records; never point a custom mainnet service at the testnet database.
- Each custom chain gets a distinct worker state key (`chain-<chainId>`) and lifecycle advisory lock. Run one lifecycle worker deployment per chain, with that chain's own RPC, manager, automation wallet and private key.
- Do not turn on the lifecycle bot until the chain's contracts, roles, RPC, fee token and deployment block have passed the read-only preflight.

## Required backend variables

Set these on the custom chain's API service and its dedicated worker service:

| Variable | Required value |
| --- | --- |
| `NETWORK` | `mainnet` |
| `CUSTOM_CHAIN_ID` | Positive integer chain ID (Base Mainnet is 8453; BNB Smart Chain is 56). |
| `CUSTOM_CHAIN_NAME` | Human-readable chain name. |
| `CUSTOM_CHAIN_RPC_URL` | HTTPS RPC endpoint for this chain. |
| `CUSTOM_CHAIN_EXPLORER_URL` | HTTPS explorer base URL. |
| `CUSTOM_CHAIN_FEE_TOKEN_ADDRESS` | Verified fee-token contract address on this chain. |
| `CUSTOM_CHAIN_FEE_TOKEN_SYMBOL` | `USDC` or `USDT`. |
| `CUSTOM_CHAIN_SITE_URLS` | Comma-separated HTTPS frontend origins allowed by CORS. |
| `ASSET_ORACLE_MARKET_MANAGER_ADDRESS` | Verified AssetOracleMarketManager deployment on this chain. |
| `ASSET_CHAIN_ID` | If set, must equal `CUSTOM_CHAIN_ID`. |
| `ASSET_ORACLE_NEW_CONTRACT_VERIFIED` | Set to `true` only after deployment preflight has verified the manager and roles. |

Optional chain-specific settings include `CUSTOM_CHAIN_NATIVE_SYMBOL`, `ASSET_ORACLE_MAINNET_RPC_URL`, and `ASSET_CHAIN_EXPLORER_URL`. The custom chain RPC and explorer values are used when no explicit override is supplied.

## Paid submissions

Paid submissions remain disabled unless explicitly configured and on-chain verified:

- `ASSET_ORACLE_PAID_SUBMISSIONS_MAINNET_ENABLED=true`
- `ASSET_ORACLE_MAINNET_PAID_SUBMISSION_TREASURY_ADDRESS`
- `ASSET_ORACLE_MAINNET_PAID_SUBMISSION_ESCROW_ADDRESS`
- `ASSET_ORACLE_MAINNET_PAYMENT_CONFIRMATIONS`
- `ASSET_ORACLE_MAINNET_RPC_URL` (optional; defaults to the custom chain RPC)

The escrow must use the configured token and Treasury, charge exactly 10 whole tokens, and grant the configured admin/reviewer wallet the required role. Quotes and intents now store their chain ID. A payment mined on a different chain is rejected, and payment/refund transaction hashes are unique per chain.

## Chain registry

For a multi-chain API deployment, set `EVM_CHAINS_JSON` to a JSON array of explicitly configured mainnet chains. Each entry must include:

- unique `key` and `chainId`
- `environment: "mainnet"`
- one or more HTTPS `rpcUrls` and an HTTPS `explorerUrl`
- `nativeCurrency`, `confirmations`, `contracts`, `tokens`, and optional `deploymentBlocks`
- exactly one enabled entry with `default: true`

Only verified, enabled chain entries should be included. The registry is an allowlist, not a source of inferred contract addresses. Do not add Base to the enabled registry until its manager, Verify, fee token, escrow and any V6 contracts required by the frontend have been deployed and verified.

## Frontend build

The matching frontend build uses:

- `VITE_NETWORK=mainnet`
- `VITE_CUSTOM_CHAIN_ID`, `VITE_CUSTOM_CHAIN_NAME`, `VITE_CUSTOM_CHAIN_RPC_URL`, `VITE_CUSTOM_CHAIN_EXPLORER_URL`
- `VITE_CUSTOM_CHAIN_FEE_TOKEN_ADDRESS`, `VITE_CUSTOM_CHAIN_FEE_TOKEN_SYMBOL`, `VITE_CUSTOM_CHAIN_SITE_URL`
- `VITE_API_URL` pointing to this chain's API
- `VITE_MARKET_MANAGER_ADDRESS` and `VITE_PROPOSAL_ESCROW_ADDRESS`
- V6 addresses where those features are deployed: `VITE_POSITION_EXCHANGE_ADDRESS`, `VITE_PARLAY_ADDRESS`, and `VITE_RESULTS_ADDRESS`

Do not copy Asset Chain or BNB contract addresses into a Base build. Missing optional V6 addresses keep those features unavailable on that chain.

## Safe rollout

1. Deploy and verify contracts on the target chain; record all addresses and deployment blocks.
2. Verify the RPC reports the configured chain ID and that token decimals match on-chain.
3. Configure the API and dedicated worker with the chain-specific values and the mainnet database.
4. Run build, typecheck, unit tests, contract verification, publication preflight and read-only lifecycle simulation.
5. Keep `BOT_ENABLED=false` until all checks pass and the owner explicitly approves activation.
6. Verify a paid-submission quote and intent on the target chain; deliberately test that a transaction from another chain is rejected.
7. Only then enable the chain's frontend/API traffic. Testnet variables and deployments remain untouched throughout.
