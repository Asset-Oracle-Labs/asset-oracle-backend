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
