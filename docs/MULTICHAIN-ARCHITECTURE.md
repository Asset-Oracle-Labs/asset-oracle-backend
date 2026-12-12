# Multi-chain EVM architecture and rollout

## Goal

Run Asset Oracle as one application across any EVM-compatible network that meets the protocol's requirements:

- one frontend deployment and domain;
- one backend API web service;
- one background-worker service (the existing bot service), with independent per-chain jobs;
- one PostgreSQL database, with every chain-owned record keyed by `chain_id`;
- one reviewed registry describing each network, its RPC failover endpoints, deployment addresses, supported tokens, confirmation policy and deployment blocks.

Adding an EVM chain must not require a new Render service, frontend build, or database. It will require an audited contract deployment on that network, RPC/provider configuration, a registry entry, and chain-specific validation.

## What this branch introduces

- `src/config/chainRegistry.ts` in the backend parses and validates `EVM_CHAINS_JSON`.
- Chain IDs and keys must be unique; exactly one enabled chain must be the default.
- RPC and explorer URLs are validated; server-side RPC URLs are never returned by the public catalogue.
- Token and contract addresses, token decimals, confirmation counts and deployment blocks are validated.
- Existing single-network deployments remain backward-compatible when `EVM_CHAINS_JSON` is absent.
- `GET /api/health/chains` publishes safe chain metadata for the future single-site network selector.
- `src/config/evmChainRegistry.ts` adds matching frontend-side schema validation for public chain metadata.

## Important rollout boundary

> **Deployment shape:** mainnet runs every chain on one backend web service and one database. The settings for
> that service are in docs/MAINNET-V6.md ("One backend service for every mainnet chain"). The stages below describe
> the code migration; check each chain's `/api/health/chains/<chainId>/readiness` before opening it to real users.

**This branch is the registry and discovery foundation, not the completed multi-chain migration.** Existing business routes, market stores, wallet transaction flows, indexers and bot workers still contain single-process `NETWORK` assumptions. The frontend also still builds its contract hooks around the existing `NETWORK`. Do not enable a second chain for real users just by setting `EVM_CHAINS_JSON`; that would publish the chain in the catalogue but would not make all market operations chain-aware.

The next implementation stages must migrate all chain-dependent operations before enabling more than one chain:

1. Introduce request-scoped chain context. Read `chainId` from validated route/query/body input, resolve it only against the allowlisted registry, and verify the configured RPC's `eth_chainId`. Never accept an arbitrary RPC URL from a browser.
2. Replace global `NETWORK`, global manager/token addresses and global RPC clients in market, Verify, proposal, payment, validator-evidence, stats and data-source services with a chain-scoped context.
3. Migrate every chain-owned table to composite keys including `chain_id`. This includes markets, proposals, payment intents/quotes, transactions, evidence, resolutions, validator state, indexer cursors, idempotency keys and worker locks. Preserve existing Asset Chain rows with a data migration; do not reinterpret them as another network.
4. Run one indexer and lifecycle/evidence/settlement worker loop per enabled chain inside the existing bot service. Give each chain its own cursor, locks, retries, confirmations and RPC failover. A failure on one chain must not stop work on other chains.
5. Bind wallet signatures, payment quotes, transaction hashes and market IDs to the selected chain. Reject a wallet transaction whose signed chain ID differs from the requested chain.
6. Build one frontend network context using the backend catalogue. Include chain ID in React Query keys, contract clients, fee-token validation, wallet switch handling and every API request. Do not use `VITE_CUSTOM_CHAIN_ID` to add a chain; that legacy variable replaces the build's single network.
7. Add integration tests that run Asset Chain and BNB simultaneously against isolated test deployments, including chain ID mismatch, duplicate market IDs across chains, reorgs, worker isolation and wallet/payment replay protection.

## Registry format

Set `EVM_CHAINS_JSON` on the existing backend API and bot services to the same JSON array. Keep RPC URLs and any provider credentials in server-only environment variables or secret references; never copy authenticated RPC URLs into frontend build variables.

Example shape (replace all example values with real reviewed deployment data):

```json
[
  {
    "key": "asset-chain-mainnet",
    "chainId": 42420,
    "name": "Asset Chain Mainnet",
    "environment": "mainnet",
    "rpcUrls": ["https://mainnet-rpc.assetchain.org"],
    "explorerUrl": "https://scan.assetchain.org",
    "nativeCurrency": { "name": "RWA", "symbol": "RWA" },
    "confirmations": 3,
    "enabled": true,
    "default": true,
    "contracts": {
      "marketManager": "0x0000000000000000000000000000000000000001",
      "verify": "0x0000000000000000000000000000000000000002"
    },
    "tokens": {
      "USDT": { "address": "0x0000000000000000000000000000000000000003", "decimals": 6 }
    },
    "deploymentBlocks": { "marketManager": 1, "verify": 1 }
  },
  {
    "key": "bnb-smart-chain",
    "chainId": 56,
    "name": "BNB Smart Chain",
    "environment": "mainnet",
    "rpcUrls": ["https://bsc-dataseed.binance.org"],
    "explorerUrl": "https://bscscan.com",
    "nativeCurrency": { "name": "BNB", "symbol": "BNB" },
    "confirmations": 15,
    "enabled": true,
    "default": false,
    "contracts": {
      "marketManager": "0x0000000000000000000000000000000000000004"
    },
    "tokens": {
      "USDT": { "address": "0x0000000000000000000000000000000000000005", "decimals": 18 }
    },
    "deploymentBlocks": { "marketManager": 1 }
  }
]
```

The addresses above are placeholders and must never be deployed or used. The actual BNB V6 and Asset Chain deployment addresses, token addresses and deployment blocks must be entered from the verified deployment register. Do not assume the same token address or decimals across EVM networks.

## Operational safety

- Keep the registry version-controlled and reviewed; production secrets belong in Render environment variables.
- Verify every RPC reports the configured chain ID before reads or writes.
- Verify contract bytecode and expected ABI/version at each configured deployment.
- Require chain-specific contract addresses, token decimals, validator set, owner and role checks before enabling a chain.
- Use independent signer keys/permissions per chain, not one unrestricted automation key for every network.
- Apply chain-specific confirmation and reorg policies.
- Keep chain status visible in health/monitoring; a secondary chain outage must not mark the entire API unavailable.
- Keep all write operations disabled for a chain until its deployment and operational readiness checks pass.

- Give each chain at least one RPC that allows `eth_getLogs` (log queries). BNB's public `bsc-dataseed` nodes refuse
  them, and busy public RPCs rate limit them, which leaves that chain's event indexer (stats and points) behind. The
  indexer tries every URL in `rpcUrls` in turn and shrinks the block range after a refusal; the chain's readiness
  check shows `indexing: "stalled"` and the last problem when it has not moved for 10 minutes.

## Multi-chain indexer implementation

The feature branch now migrates the full transaction indexer to the allowlisted EVM registry:

- `EVM_CHAIN_INDEXER_ENABLED=true` enables the registry-driven indexer. The existing `ASSET_CHAIN_INDEXER_ENABLED=true` flag remains as a backwards-compatible enable switch.
- Each enabled **mainnet** chain gets its own RPC client, confirmation depth, database cursor and polling loop. RPC endpoints are tried through the configured fallback list.
- A chain whose RPC fails or whose start block is missing is skipped independently; it does not prevent another configured chain from starting.
- The indexer never guesses a historical start block from a contract deployment. Set `deploymentBlocks.indexer` on that chain's registry entry, or set `EVM_INDEXER_START_BLOCKS_JSON` to a JSON object keyed by chain ID, for example `{"42420":123456,"56":987654}`.
- The existing `ASSET_CHAIN_INDEXER_START_BLOCK` remains a fallback only for Asset Chain mainnet (chain ID 42420).
- The chain's registry `confirmations` value controls the safe indexing head for secondary chains. Asset Chain mainnet also retains its legacy `ASSET_CHAIN_INDEXER_CONFIRMATIONS` override (or `EVM_INDEXER_CONFIRMATIONS`). Optional shared tuning variables are `EVM_INDEXER_POLL_MS`, `EVM_INDEXER_BLOCKS_PER_POLL` and `EVM_INDEXER_REORG_DEPTH`; the existing `ASSET_CHAIN_INDEXER_*` tuning variables remain fallback values.

Only enable indexing for chains with verified mainnet RPC endpoints and a reviewed historical start block. A chain without that configuration is intentionally skipped rather than indexed from an arbitrary height.
