# Asset Oracle mainnet readiness gate

This is a pre-deployment checklist, not authorization to deploy or publish markets. It is the one
source of truth for mainnet policy; `contracts/README.md` and the deploy scripts follow it.

## Policy (decided by the project owner, November 2026)

| Topic | Mainnet policy |
|---|---|
| Contract | The mainnet set approved on 7 Dec 2026: `AssetOracleMarketManagerV6`, `AssetOracleVerify`, Position Exchange, Parlay and Results (`docs/MAINNET-V6.md`). An earlier Markets V5 and Verify were deployed on Asset Chain mainnet before the V6 set replaced them (addresses kept in `.github/workflows/export-mainnet-verification.yml` so their source still verifies). The live testnet runs Markets V5 with Verify, on Asset Oracle Test USDC since 7 Dec 2026 |
| Staking token | USDT only (`contracts/scripts/mainnet-config.ts`). USDC/cNGN stay disabled unless the owner decides otherwise before deployment |
| Owner | `0x348F…21c6` for new mainnet deploys (owner's decision, 19 Dec 2026; replaced the MPCVault `0x6b55…dCCf`, which contracts deployed before then were built with), separate from the validators and the treasury. Scheduled gas never goes to the owner wallet |
| Deployer | `0x0C00…95aD`, a fresh wallet used only for mainnet (pinned 7 Dec 2026 as `MAINNET_DEPLOYER`). The testnet deployer `0xa785…9b17` is retired for mainnet because its key is also used on testnet; the deploy scripts refuse it. Don't fund or use it for mainnet |
| Bot wallet | A new, dedicated wallet; the bot is off on mainnet until `BOT_ENABLED=true` |
| Validators | With Verify (V5 and the V6 set), results are decided by **five** validators, **three matching** (`docs/MAINNET-V6.md`). One validator can never decide alone. The V6 deploy takes the five as an input; `MAINNET_VALIDATORS` in `mainnet-config.ts` only lists older validator wallets that deploy scripts keep out of new roles |
| Validator replacement | Announced by the owner, applied after 48 hours; rewards follow the wallet that actually voted |
| Both sides | A market pays out only if YES and NO each have at least **5 USDT** staked (owner-adjustable for new markets). Otherwise it is refunded in full, trading fee included; a market nobody joined just closes |
| Fees | 1% trading fee (held until the market closes with both sides), 10% settlement fee charged on the winners' profit only, that is on the losing side's pool (a winner always gets the full stake back plus 90% of the profit; changed in December 2026 from 10% of the whole pool capped at the losing pool), 15% of it to the deciding validators |
| Staking cutoff | Mainnet markets stop taking stakes 60 minutes before the price or result is read (`MAINNET_STAKING_CUTOFF_MINUTES`), so late stakers cannot see the answer |
| Evidence | Validators using the prepared evidence commit a fingerprint of the data (provider, value, time, raw-response hash); the text is published on the verification page |
| Dependencies | Mainnet deploys run `scripts/audit-gate.mjs`: high and critical advisories block unless accepted in `audit-exceptions.json` with a reason and review date |

## Code (done in the repository)

- [x] Bot master switch (`BOT_ENABLED`), off by default on mainnet; stops every job and transaction.
- [x] Validator rewards and `hasVoted` follow the wallet that actually voted (audit AO-03).
- [x] Both-sides rule with full refunds, refunds sendable by anyone or the bot (AO-04).
- [x] Evidence data fingerprint (AO-05).
- [x] High/critical dependency gate with reviewed exceptions (AO-06).
- [x] Preflight compares the deployed bytecode with the compiled source and prints the source commit.
- [x] Tests for every rule above (`contracts/test/AssetOracleMarketManagerV6.test.ts`, `AssetOracleMainnetExtras.test.ts`).
- [x] Mainnet audit: no single validator decides a market (now Verify's 3 of 5), 5 USDT per side.
- [x] Settlement fee charged on profit only (10% of the losing pool), in Markets V5 and V6 (December 2026).
- [x] Mainnet audit: staking closes before the observation time; the bot alerts when an on-chain result differs from the evidence.

## Before deployment (owner)

- [x] Pin the mainnet wallets in `contracts/scripts/mainnet-config.ts`: owner `0x348F…21c6` (was the MPCVault `0x6b55…dCCf` until 19 Dec 2026), deployer `0x0C00…95aD` (fresh; replaced the testnet deployer `0xa785…9b17` on 7 Dec 2026), bot `0x0d48…1353`, Quick Rounds operator `0x9713…32c4` (changed 2 Dec 2026), validator reward pool `0x327c…4CDD` (new); treasury, validators and market makers reused from testnet.
- [ ] Run the "preflight" choice of the mainnet proposal fee escrow workflow (`deploy-mainnet.yml`) and read the "network gas price" line. If it is above 0, fund the deployer, bot and validators with a little RWA for gas; if it is 0, no RWA is needed. No script requires an RWA balance.
- [ ] Decide the staking token(s): USDT, USDC or both.
- [ ] Paid hosting for the backend and bot, a paid database with backups, Sentry, Cloudflare.
- [ ] A separate Telegram bot and production data-provider keys for mainnet.
  - At launch (decided 4 Dec 2026): pay for CoinGecko and Open-Meteo first. Put `OPEN_METEO_API_KEY` on the mainnet service (the paid "customer-" hosts are used automatically) and confirm on Open-Meteo's pricing page that the Standard plan includes past days for weather, air quality, marine and flood data.
  - Free keys (any time): `NASA_FIRMS_MAP_KEY` (wildfire markets; without it they are not made), `EXCHANGERATE_API_KEY` (already set). USGS, Wikipedia and Frankfurter need no key.
  - Before mainnet, confirm the free sports plans (football-data.org, API-Sports free) allow commercial use; if not, mainnet sports wait for API-Sports.
  - After launch, when funds allow (decided 4 Dec 2026): NGX end-of-day share prices (official NGX Market Data API, N125,000/year, annual billing only; All-Share Index is a separate N450,000/year product) and GlobalPetrolPrices fuel price API (USD 450/year, annual only, 2-week free trial; ask for an Africa-only quote and monthly billing). Power-grid data: no API, skipped. Tennis: Live Tennis API Basic ($9.99/month, includes historical results; confirm commercial-use terms); tennis markets are removed from testnet until then and the Tennis tab shows "Not available yet". Every after-launch source keeps its tab or section with a "Not available yet" message until its key is added.
  - Sports, later when funds allow: drop the separate API-Football, API-NBA and API-NFL plans and take the single API-Sports **PRO Plan** ($83/month: all sports, all endpoints, all competitions, 7,500 requests/day, 1 seat). It works with our existing API-Sports code; no rebuild needed. Tennis is not included, so Live Tennis API stays separate. Sports beyond football, basketball/NBA and NFL (baseball, hockey, F1, rugby, volleyball, handball, MMA) each need market templates built before use.
- [ ] GitHub: branch protection, required checks, approval before deployment workflows. Both repositories are public, so rulesets and required checks are free (the GitHub Team limit applies only to private repositories). A repo admin sets them in Settings → Rules.
- [ ] External smart-contract audit of the exact commit to be deployed (the V6 set: Markets V6, Verify, Position Exchange, Parlay, Results); fix and re-review findings.
  - [x] Independent code review of both repositories (21 Dec 2026): no new critical or high issues. It confirmed D2 (High) is live on the mainnet V6 set until the next contract version ships, so a dispute nearing its 7-day timeout is a funds-at-risk incident until then. Its four Low contract findings (AOA-01 to AOA-04) are fixed and tested in the next contract version, and the site's `npm audit` advisories (AOA-08) are cleared; see `docs/NEXT-CONTRACT-AUDIT-PACK.md`. The report says it is a source review, not a substitute for the audit of the exact deploy commit above, so that item stays open until the owner decides otherwise.
- [x] Site wallet-library advisories cleared (5 Dec 2026): the pinned `ws` override was the single root; updated to 8.23.1, `npm audit` reports 0, and the site's dependency gate is now blocking. Test wallet connections on testnet after deploy.
- [x] `contracts/` has a committed lockfile; contract CI uses `npm ci`.

## Quick Rounds (5-minute BTC up/down) before mainnet

Testnet runs Quick Rounds for five assets in Test USDC (addresses in the README; operator `0x7043…458b`). Mainnet gets both normal markets and Quick Rounds, deployed
fresh with new wallets. Upgrades agreed after the SolidityScan review (1 Dec 2026), for the mainnet version:

- [x] **Price sanity check:** the contract refuses a price more than 5% away from the previous boundary (`PriceJumpTooLarge`); the bot
      skips such a reading first and alerts the admins. Built 2 Dec 2026; redeploy on testnet to try it before mainnet.
- [x] **48-hour delay on changing the operator:** `announceOperator` → wait 48 h → `applyOperatorChange` (owner can
      `cancelOperatorChange`). `setOperator` is gone.
- [x] **Pin the compiler:** `pragma solidity 0.8.28;` (exact).
- [ ] Owner = the mainnet owner wallet (`0x348F…21c6` for new deploys); a new operator wallet used only for Quick Rounds; mainnet deploy script and workflow (USDT).
- [x] Testnet: all bot work runs only on the bot service (`BOT_ENABLED=true`); the backend web service has `BOT_ENABLED=false` and no bot keys.
- [ ] Mainnet bot settings: do **not** set `MARKET_GENERATION_DAILY_PER_GROUP` (testnet keeps it at 4); mainnet runs every template.
- [ ] Terms of Service and Privacy Notice reviewed by a lawyer; drop the "Development phase" label and draft notice.
- [ ] Asset Oracle Data on mainnet: decide whether `DATA_FEEDS_ENABLED=true` from day one (testnet runs it as a pilot).
- [ ] Bot on a paid Render plan (no sleeping or random restarts); check the operator's gas use (about 288 transactions a day).
- [x] Early Testers: copy the wallet list from the testnet API `GET /api/engagement/early-testers` into `src/config/earlyTesters.ts` (lowercase), so those wallets keep the "Early Tester" badge on mainnet.
      Done 19 Dec 2026: 3 wallets. Copy again before switch-on if more wallets qualify on testnet.
- [x] Testnet points (owner's decision, 19 Dec 2026): each wallet's all-time testnet points carry over to mainnet, from
      `src/config/testnetPoints.ts`. They count toward all-time points and the tier, not toward the monthly season board
      (the first mainnet season starts at zero). Nothing else from testnet carries over except the Early Tester badge.
      Mainnet applies the list at every start (services/testnetCarryover.ts). Done 19 Dec 2026: 9 wallets, 2,404 points.
      26 Dec 2026 (owner: "I need the points on mainnet to update automatically"): list copied again (11 wallets,
      4,914 points), and mainnet now reads testnet's points every 10 minutes from the testnet backend's
      `/api/referrals/points-export` and follows them. `TESTNET_POINTS_SYNC=off` on the mainnet web service stops that
      (mainnet then keeps the list in the code); `TESTNET_POINTS_SYNC_URL` and `TESTNET_POINTS_SYNC_MINUTES` change
      where and how often. To copy the list by hand, from the testnet database:
      `SELECT lower(wallet_address) AS wallet, SUM(points) AS points FROM leaderboard_point_events GROUP BY 1 HAVING SUM(points) > 0 ORDER BY 2 DESC, 1;`
- [ ] Before mainnet: one internal end-to-end test of normal markets on V5 (stake, close, 3 of 5 votes, fee on profit, claim).
- [ ] SolidityScan of Verify + Markets V5 (testnet `0x0AA4…0290` / `0x3636…e08d`, 2 Dec 2026): Critical/High items reviewed as
      false positives (open-by-design functions with time/status/self checks; every fund-moving function is `nonReentrant`).
      Optional polish for mainnet: zero-address checks on the remaining setters, events on the remaining state changes.
      A professional audit is still required before real money.

## Post-quantum readiness (owner's request, 5 December 2026)

See docs/POST-QUANTUM-READINESS.md for the full inventory and the migration runbook.

- [x] Owner and treasury held in MPCVault (2-of-3 approvals). On-chain each is one ECDSA address, so the quantum-safe move is a two-step ownership transfer, not a signer swap (runbook step 1).
- [x] Backend requires Node.js 22.20.0+ (OpenSSL 3.5), so its outgoing TLS offers hybrid X25519MLKEM768; the API logs `Post-quantum TLS: ready` at start-up.
- [x] Symmetric secrets at 256 bits: wallet sessions, nonces, partner API keys (raised to 32 bytes), backups (AES-256).
- [ ] Cloudflare: confirm visitors get hybrid X25519MLKEM768, and check the Cloudflare-to-Render connection.
- [ ] `BACKUP_PASSPHRASE` is long and random (32+ characters).
- [ ] Keep bot, operator and validator gas wallets small (top-ups, not reserves).
- [ ] Next contract version (after the audit): accept ERC-1271 signatures wherever a signature is checked.
- [ ] Re-read Asset Chain's and Ethereum's post-quantum plans; run the runbook when quantum-safe accounts exist.

## Deployment and launch

- [x] Deploy the mainnet set (Markets V6, Verify, exchange, parlays, results) with `deploy-mainnet-v6.yml` and the confirmation phrase (done 9 Dec 2026).
- [ ] Approve `acceptOwnership()` from MPCVault; re-run the preflight against the deployed address.
- [ ] Set the mainnet backend/bot settings; keep `BOT_ENABLED` unset until the checks pass, then set it to `true`.
- [ ] One small end-to-end market (stake both sides, vote, finalise, payout) and one one-sided market (refund).
- [ ] Database restore test and an emergency pause drill (`setPaused(true)` from MPCVault, then `false`).

## Explicit approval gates

No mainnet deployment, production environment change, contract transaction, or market publication
is performed merely because this checklist is complete. Each needs the project owner's approval.
