# Request-scoped chain context

This document describes the first backend implementation step toward simultaneous EVM mainnet support.

## Resolver contract

`src/config/requestChain.ts` resolves a chain selection from the optional `chainId` query parameter, JSON body field, or `X-Chain-Id` header. Every supplied value must be a positive safe integer and all supplied values must agree.

The resolver only accepts enabled entries whose registry environment is `mainnet`. It never accepts an RPC URL, contract address, token address, or other chain configuration from the client. The selected chain is resolved against the server-side `EVM_CHAINS_JSON` allowlist.

If the request omits a chain ID, the single enabled default mainnet chain is selected. Unsupported, disabled, testnet, malformed, or conflicting selections fail closed.

## Route adoption

The exported `requestChainContext` Express middleware is intentionally opt-in. Existing routes are not mounted with it in this first step, so current Asset Chain and BNB production behavior remains unchanged while routes are migrated in subsequent pull requests.

When a route adopts the middleware, it can read the resolved context from `res.locals.chain`. Handlers should pass the resolved `chainId` and chain config explicitly to services; they must not fall back to global `NETWORK` after adopting request-scoped selection.

## Safety boundary

This change does not enable Base or alter production environment variables. Do not add a chain to the enabled production registry until its contracts, tokens, roles, deployment blocks, worker flows, payment paths, and frontend wallet integration have been verified. No testnet user rollout is required or introduced by this change.

## Market publication and catalogue migration

The next opt-in step adds chain selection to the existing owner-authenticated market publication recorder and public market catalogue:

- Omitting `chainId` keeps the existing single-network behavior unchanged, including the separately hosted testnet flow.
- Supplying `chainId` resolves only an enabled mainnet entry from the server-side chain registry.
- The market manager address, RPC failover list, and explorer URL come only from that registry (with the existing Asset Chain manager retained as a compatibility fallback for its own chain).
- Verified publications on explicitly selected registry chains are stored in `market_chain_publications`, keyed by proposal, chain, and manager. The public catalogue reads those chain-scoped rows.
- A configured chain without a verified market-manager address is unavailable; the API does not accept client-provided RPC or contract addresses.

This stage covers publication receipt verification and public catalogue reads only. It does not yet migrate trading, staking, liquidity, payment/escrow, Verify, worker settlement, or frontend wallet transaction flows. Do not enable Base or announce a new chain to users based on this stage alone.

## Chain-scoped market verification reads

The public market verification endpoint also accepts an optional `chainId`. With an explicit chain selection it resolves the market through the chain-scoped publication store and filters validator links, lifecycle transactions, and indexed finalization events by that chain and manager. The explorer base URL is taken from the same server-side chain configuration.

When `chainId` is omitted, the existing single-network lookup remains in place. A supplied manager address is only accepted when it matches the configured manager for the selected chain. This is read-path support only; it does not migrate resolution workers, validator signing, or settlement transactions.
