# Mainnet set (approved 7 December 2026)

> **Retired on Asset Chain (26 Dec 2026).** Asset Chain mainnet now runs the next set (Markets V7 and the rest, see
> [NEXT-SET-DEPLOY.md](NEXT-SET-DEPLOY.md)). This set still sits on BNB Chain and Base, which show "coming soon" on the
> site until each is released.

Everything here is for mainnet. The live testnet keeps its own contracts and is not touched.

## Contracts

| Contract | What it does |
| --- | --- |
| `AssetOracleVerify` | Five validators, three matching votes (unchanged from V5). |
| `AssetOracleMarketManagerV6` | Markets V5 plus **creator fee sharing** (20% of a market's 1% trading fee to its creator, set with `setFeeCreator` before any stake) and **transferable positions** (`transferPosition`, `setPositionOperator`). Roles are a small built-in map (same `hasRole` as before) so it fits the 24 KB limit. |
| `AssetOraclePositionExchange` | **Cash out early** and **limit orders**: user-to-user sell and buy orders on open positions. 1% of the money traded (paid by the seller) to the treasury. Orders end when the market closes. |
| `AssetOracleParlay` | **Rolling parlays**: 2-5 picks in close-time order; each winning payout rolls into the next pick. No house risk. Anyone (the bot) calls `advance`. |
| `AssetOracleResults` | **Free results for other apps**: `resultOf`, `resultsOf`, `isYes` (PENDING / FINAL / VOID). No owner, holds nothing. |

Multi-outcome markets, range markets and the embeddable widget need no contract change: they group ordinary YES/NO
markets (as the football match card does).

## Deploy (owner runs it)

GitHub → Actions → **Deploy mainnet set (Markets V6, Verify, exchange, parlays, results)**, branch `main`:

- `chain`: `asset-chain`, `bnb` or `base`
- `validators`: the five Verify validator addresses, comma-separated
- `confirm`: `deploy-to-asset-chain-mainnet-42420`, `deploy-to-bnb-mainnet-56` or `deploy-to-base-mainnet-8453`

It runs every contract test first, then deploys with the pinned wallets (`contracts/scripts/mainnet-config.ts`) and
offers ownership of Markets V6, Verify and the exchange to the owner wallet. Then the owner accepts each on the site
(Admin → Accept ownership).

### Before the BNB deploy (owner)

1. GitHub → Settings → Environments: create **`bnb-mainnet-deploy`** and add the secret `MAINNET_DEPLOYER_PRIVATE_KEY`
   (the fresh mainnet deployer's key, the same on Asset Chain mainnet; never the testnet deployer's).
2. Put BNB for gas in: the mainnet deployer `0x0C00…95aD` (about 0.05 BNB for the deploy), the Markets bot
   `0x0d48…1353`, and each of the five validators.
3. Confirm the owner wallet `0x348F…21c6` can sign on BNB Chain.

## One backend service for every mainnet chain

Asset Chain, BNB Chain and Base all run on the **same** Render web service and the same database, with
`NETWORK=mainnet`. That service runs the API and the bot together (`node dist/serverWithBot.js`). There is no
separate service pair or database per chain.

Two settings on that service turn the extra chains on:

| Key | Value |
| --- | --- |
| `EVM_CHAINS_JSON` | A JSON list with one entry per chain (format in docs/MULTICHAIN-ARCHITECTURE.md). Asset Chain is the one entry with `"default": true`. Each entry carries its chain ID, HTTPS RPC, explorer, native currency, confirmations, the V6 contracts (`marketManager`, `verify`, `positionExchange`, `parlay`, `results`), `tokens.USDT` with its decimals, and `deploymentBlocks.marketManager`. |
| `EVM_CHAIN_AUTOMATION_KEYS_JSON` | An object keyed by chain ID with `contractVerified: true` for each chain once its Markets V6 is checked, for example `{"42420": {"contractVerified": true}, "56": {"contractVerified": true}, "8453": {"contractVerified": true}}`. With no key in it, every chain uses the service's own `AUTOMATION_PRIVATE_KEY` and `AUTOMATION_WALLET_ADDRESS`, so one automation wallet serves all three chains and its key is entered once. A chain that needs a different wallet can add its own `privateKey` and `walletAddress`; then the whole setting is a secret. |

**One automation wallet on every chain.** The same address works on Asset Chain, BNB Chain and Base. Each chain's job
is its own process with its own RPC connection and lock, and nonces are counted per chain, so the chains never wait on
or clash with each other. Before a chain is turned on, that wallet needs, on that chain:

- `MARKET_CREATOR_ROLE` and `AUTOMATED_MARKET_CREATOR_ROLE` on its Markets V6. The owner grants them with
  `setMarketCreator(wallet, true)` and `setAutomatedMarketCreator(wallet, true)`; the bot refuses to run without both.
- `REVIEWER_ROLE` on the proposal fee escrow (`setReviewer(wallet, true)`), only once an escrow is deployed on that chain.
- Native gas: RWA on Asset Chain, BNB on BNB Chain, ETH on Base.

Everything else the bot sends (closing, finalising, refunds, payouts, parlay `advance`, exchange `cancelEnded`,
Verify `expireVoting`) can be called by anyone and needs no role.

Contract and USDT addresses must match the site's `src/config/productionChainRegistry.ts`. USDT has 18 decimals on
Asset Chain and BNB Chain and 6 on Base.

`deploymentBlocks.marketManager` is the block in which that chain's Markets V6 was deployed (from the deploy run or
the explorer). Each chain needs its own: without it the indexer falls back to the single
`ASSET_ORACLE_INDEXER_START_BLOCK`, which only fits Asset Chain.

With more than one chain enabled, the bot runs one lifecycle job per chain (`lifecycle-asset-chain`,
`lifecycle-bnb-smart-chain`, `lifecycle-base`). Each job gets its own chain's RPC, Markets V6, USDT, automation wallet,
parlay and exchange contracts from these two settings, and these always win over the service's own Asset Chain
values. Each chain has its own lifecycle lock, so a slow chain does not hold up the others. Results, evidence and
the API stay one shared process across chains.

**Same markets on every chain, separate pools.** With more than one chain enabled, every chain's lifecycle job
publishes every approved market on its own Markets V6, so a person on BNB Chain or Base sees the same questions as on
Asset Chain, with that chain's own money. Each chain's publication is recorded in `market_chain_publications`; a
proposal's own `onchain_*` columns keep describing only the default chain's market. Each chain's Verify decides its
own copy, so validators vote on every chain where the market runs; their Telegram reminders name the chain.

Only the default chain's job runs the shared housekeeping (clean-up, ops checks, owner summary, engagement posts,
Regional review, approval alerts, proposal-fee escrow jobs). Alert keys on the other chains carry the chain ID.

**One leaderboard.** Settled markets and validator votes on every enabled chain earn points into the same
leaderboard. Quick Rounds stay on Asset Chain only.

Check after a deploy: `GET /api/health/chains` lists every enabled chain, and
`GET /api/health/chains/<chainId>/readiness` must show the RPC, Markets V6, USDT and the indexer cursor healthy before
the site lets anyone trade on that chain.

The `CUSTOM_CHAIN_*` settings and `VITE_CUSTOM_CHAIN_*` site builds are for a separate single-chain deployment. Do not set them on the shared service: the bot sets them for each chain's own
job.

While only Asset Chain is enabled (no `EVM_CHAINS_JSON`), set `PARLAY_ADDRESS` and `POSITION_EXCHANGE_ADDRESS` on the
service so the bot nudges parlays on and returns buyers' money from ended exchange orders.

Site (mainnet build): the three chains' addresses live in the site's `src/config/productionChainRegistry.ts`.
Trading on BNB Chain and Base from the one site also needs the site's wallet-selected chain change (site PR #646).
The site's Asset Chain build settings are:

| Key | Value |
| --- | --- |
| `VITE_MARKET_MANAGER_ADDRESS` | Markets V6 |
| `VITE_POSITION_EXCHANGE_ADDRESS` | AssetOraclePositionExchange |
| `VITE_PARLAY_ADDRESS` | AssetOracleParlay |
| `VITE_RESULTS_ADDRESS` | AssetOracleResults |

Range markets (five weekly levels for the 11 tokens) come from config/market-generation-templates.mainnet-extra.json
and need no setting.

AfriFlux markets (mainnet Regional, "Stablecoin apps"): set `AFRIFLUX_API_KEY` on the mainnet backend service.
Without it these markets are simply not made. Each of the 10 products gets "money in tomorrow" and "wallets
tomorrow"; the line is the product's own 7-day average (templates' targetOffsetPercent moves it up or down).

## Base Mainnet deployment

Base is an additional, isolated mainnet target. Enugu Testnet settings and deployments are unchanged.

**Base fee token (USDT-only):**

| Field | Value |
| --- | --- |
| Chain ID | `8453` |
| RPC | `https://mainnet.base.org` |
| Explorer | `https://basescan.org` |
| USDT contract | `0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2` |
| Symbol / decimals | `USDT` / `6` |
| Native gas token | `ETH` |
| Confirmation phrase | `deploy-to-base-mainnet-8453` |

**Important token distinction:** the selected Base contract is shown by BaseScan as *Bridged Tether USD*. It is not issued by, redeemable by, or affiliated with Tether. Asset Oracle will label and validate this exact bridged representation as USDT on Base. Do not silently substitute USDC or another token contract.

### Before deploying to Base (owner)

1. In GitHub → Settings → Environments, create `base-mainnet-deploy` and add `MAINNET_DEPLOYER_PRIVATE_KEY` for the already-pinned mainnet deployer.
2. Fund the pinned deployer `0x0C00…95aD` with Base ETH for deployment gas. Fund the automation wallet and five validators with Base ETH if they will submit transactions on Base.
3. Confirm the owner wallet `0x348F…21c6` can sign and accept ownership on Base.
4. Run `npm run preflight:base` from `contracts`; it is read-only and checks the Base chain, token contract, USDT symbol, six decimals, pinned deployer and ETH balance.
5. Only after those checks and wallet readiness, manually run the GitHub Actions workflow with `chain=base`, the five validator addresses, and confirmation phrase `deploy-to-base-mainnet-8453`.

Base runs on the same backend service and database as the other chains (see "One backend service for every mainnet chain" above). Add its entry to `EVM_CHAINS_JSON` with chain ID `8453`, the Base RPC/explorer, the exact USDT contract above, `USDT`, and six decimals, and its automation wallet to `EVM_CHAIN_AUTOMATION_KEYS_JSON`. Add the deployed V6 contract addresses only after the deployment succeeds and ownership is accepted.
