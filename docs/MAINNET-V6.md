# Mainnet set (approved 7 December 2026)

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
3. Confirm the owner wallet (MPCVault `0x6b55…dCCf`) can sign on BNB Chain.

## BNB Chain settings (after the deploy)

Backend and bot (Render, a separate service pair and database for BNB), with `NETWORK=mainnet`:

| Key | Value |
| --- | --- |
| `CUSTOM_CHAIN_ID` | `56` |
| `CUSTOM_CHAIN_NAME` | `BNB Chain` |
| `CUSTOM_CHAIN_RPC_URL` | `https://bsc-dataseed.bnbchain.org` |
| `CUSTOM_CHAIN_EXPLORER_URL` | `https://bscscan.com` |
| `CUSTOM_CHAIN_FEE_TOKEN_ADDRESS` | `0x55d398326f99059fF775485246999027B3197955` (USDT, 18 decimals) |
| `CUSTOM_CHAIN_FEE_TOKEN_SYMBOL` | `USDT` |
| `CUSTOM_CHAIN_NATIVE_SYMBOL` | `BNB` |
| `CUSTOM_CHAIN_SITE_URLS` | the BNB site address |
| `ASSET_ORACLE_MARKET_MANAGER_ADDRESS` | Markets V6 on BNB (from the deploy) |
| `ASSET_ORACLE_INDEXER_START_BLOCK` | its block (from the deploy) |

Site build: the same values as `VITE_CUSTOM_CHAIN_*` (see docs/SECOND_CHAIN_READINESS.md), plus the contract addresses.

Bot service only (both chains, mainnet): the bot nudges parlays on and returns buyers' money from ended exchange orders.

| Key | Value |
| --- | --- |
| `PARLAY_ADDRESS` | AssetOracleParlay (from the deploy) |
| `POSITION_EXCHANGE_ADDRESS` | AssetOraclePositionExchange (from the deploy) |

Site (mainnet build):

| Key | Value |
| --- | --- |
| `VITE_MARKET_MANAGER_ADDRESS` | Markets V6 |
| `VITE_POSITION_EXCHANGE_ADDRESS` | AssetOraclePositionExchange |
| `VITE_PARLAY_ADDRESS` | AssetOracleParlay |
| `VITE_RESULTS_ADDRESS` | AssetOracleResults |

Range markets (five weekly levels for the 11 tokens) come from config/market-generation-templates.mainnet-extra.json
and need no setting.

AfriFlux markets (mainnet Regional, "Stablecoin apps"): set `AFRIFLUX_API_KEY` on both mainnet backend services.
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
3. Confirm the MPCVault owner `0x6b55…dCCf` can sign and accept ownership on Base.
4. Run `npm run preflight:base` from `contracts`; it is read-only and checks the Base chain, token contract, USDT symbol, six decimals, pinned deployer and ETH balance.
5. Only after those checks and wallet readiness, manually run the GitHub Actions workflow with `chain=base`, the five validator addresses, and confirmation phrase `deploy-to-base-mainnet-8453`.

Use a separate Base backend/bot service pair and database. Configure its chain catalogue with chain ID `8453`, the Base RPC/explorer, the exact USDT contract above, `USDT`, and six decimals. Add the deployed V6 contract addresses only after the deployment succeeds and ownership is accepted.
