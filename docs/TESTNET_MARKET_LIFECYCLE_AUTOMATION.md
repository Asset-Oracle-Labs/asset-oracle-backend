# Testnet market lifecycle automation

The lifecycle worker drives markets on the exact contract configured in `ASSET_ORACLE_MARKET_MANAGER_ADDRESS` (with `ASSET_ORACLE_NEW_CONTRACT_VERIFIED=true`). There is no source-code address fallback: the web service and bot service must each receive the same verified manager address in their environment. It runs every 60 seconds on the **bot service** (see [BOT_SERVICE.md](BOT_SERVICE.md)). While the contract is paused it publishes nothing.

## What it automates

- Publishes only manual proposals approved by an authorized owner/market maker and automated proposals approved through the private market-maker review flow.
- Records publication only after a successful transaction receipt and a matching `MarketCreated` event.
- Closes markets whose on-chain close time has passed.
- Marks unresolved closed markets refundable after the contract timeout.
- Marks unresolved arbitration markets refundable after the existing seven-day dispute timeout.
- Calls `finalizeMarket` only after Asset Oracle Verify has a result (3 of 5 validators) and its challenge window has passed.
- Processes eligible payouts in contract-supported batches of up to 50 participants, with database progress tracking and a per-run batch limit.

It never chooses an outcome, generates validator votes, or bypasses the validator consensus/dispute rules.

## Where it runs

The bot service runs this worker every 60 seconds (`BOT_LIFECYCLE_INTERVAL_SECONDS`). The old GitHub Actions workflow
(`testnet-market-lifecycle.yml`) has no schedule; use its Run workflow button only if the bot service is down, and
never while the bot is running.

- Use a dedicated bot wallet with minimal funds and only `MARKET_CREATOR_ROLE` and `AUTOMATED_MARKET_CREATOR_ROLE`.
- Its key (`AUTOMATION_PRIVATE_KEY`) lives only in the bot service's settings.
- A PostgreSQL advisory lock prevents overlapping runs from sending duplicate transactions.

## Preflight and safety behavior

Before opening the database lock or sending transactions, the worker requires the explicit new-contract verification flag and checks the RPC chain ID, manager bytecode, configured validator roster, USDC address/decimals, and the automation wallet's on-chain `MARKET_CREATOR_ROLE` and `AUTOMATED_MARKET_CREATOR_ROLE`. It aborts if any check fails.

Settlement automation never chooses an outcome. The Verify validators (3 of 5) and the challenge window remain authoritative. The current new-contract testnet build uses USDC only (stablecoin index 0); do not assume cNGN or USDT are enabled on Enugu until a separate verified deployment configuration supports them.

The proposal UUID is included in the on-chain resolution-rules JSON to support recovery after an on-chain creation succeeds but the database update is interrupted. If recovery cannot be verified, the worker stops rather than blindly creating a duplicate.

## Publication-attempt reconciliation

The lifecycle worker applies an additive PostgreSQL migration through `initializeMarketStore()`:

- `market_publish_attempts` stores the proposal, chain, manager, attempt number, status, transaction hash, market ID, and failure reason.
- A `PREPARED` row is committed before the wallet client submits a publication transaction. The row is updated to `SUBMITTED` once the transaction hash is known, and to `PUBLISHED` only after the on-chain publication is verified and proposal metadata is persisted.
- Only proposals with a recorded attempt are scanned across existing on-chain markets. New proposals with no prior attempt skip that historical scan.
- A confirmed reverted transaction is marked `FAILED` and may be retried with a new attempt number. A pending, successful-but-unmatched, or hashless ambiguous attempt remains blocked for manual reconciliation; the worker will not risk a duplicate transaction.
- A one-time migration seeds reconciliation records for already-approved, unpublished proposals on the configured manager. This protects proposals that may have been broadcast by the pre-migration worker. Any such legacy attempt with no matching market is deliberately fail-closed and requires manual review rather than automatic resubmission.

The migration marker is scoped to chain ID and manager address, so it runs once for each manager configuration. Do not delete attempt or migration records to force a retry; resolve the transaction state first.

This is unaudited testnet automation. Do not configure a mainnet private key or use real funds.

## Read-only preflight

To check the live contracts without sending anything, run **Actions → Remote Read-only Verify V5 Enugu Preflight**
with the V5 and Verify addresses. It checks the chain, owner, treasury, validator set, USDC settings, fees and both
bot roles, and prints PASS or FAIL for each.
