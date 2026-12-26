# Asset Oracle Contracts

Hardhat workspace (Solidity `0.8.28`, pinned exactly; OpenZeppelin access control, SafeERC20, reentrancy guards).
It is separate from the API's `package.json`. An independent security reviewer checked the source on 21 Dec 2026 and
found no new critical or high issues; its fixes, and the fix for the known D2 dispute-timeout issue, are in the next
set, which was reviewed again before it was deployed on Asset Chain on 26 Dec 2026 (see
[docs/NEXT-CONTRACT-AUDIT-PACK.md](../docs/NEXT-CONTRACT-AUDIT-PACK.md) and
[docs/NEXT-SET-DEPLOY.md](../docs/NEXT-SET-DEPLOY.md)). The Markets V6 set on BNB Chain and Base (not open yet) doesn't
have those fixes. Do not deploy new contracts with real funds before an independent review of the exact commit.

## Current contracts

| Contract | File | Testnet (Enugu, 42421) | Mainnet (Asset Chain 42420; BNB 56 and Base 8453 not open yet) |
| --- | --- | --- | --- |
| Asset Oracle Verify | `AssetOracleVerify.sol` | Live, linked to Markets V5 | BNB and Base, linked to Markets V6; retired on Asset Chain |
| Asset Oracle Markets V5 | `AssetOracleMarketManagerV5.sol` | Live; address set with `ASSET_ORACLE_MARKET_MANAGER_ADDRESS` | Not used (replaced by V6) |
| Asset Oracle Markets V6 + exchange, parlays, results | `AssetOracleMarketManagerV6.sol`, `AssetOraclePositionExchange.sol`, `AssetOracleParlay.sol`, `AssetOracleResults.sol` | Not deployed (mainnet only) | BNB and Base; retired on Asset Chain. See [docs/MAINNET-V6.md](../docs/MAINNET-V6.md) |
| Quick Rounds | `QuickRounds.sol` | One contract per asset (Bitcoin, Ethereum, Gold, Solana, BNB, Zcash, HYPE, XRP, Pi Network) | Retired on Asset Chain (replaced by Quick Rounds V2) |
| Proposal fee escrow | `ManualProposalFeeEscrow.sol` (testnet), `ProposalFeeEscrow.sol` (first mainnet set) | Deployed; paid proposals are off | Retired on Asset Chain (replaced by escrow V2) |
| Next set: Markets V7, Verify V2, Quick Rounds V2, exchange V2, parlay V2, proposal escrow V2, Agent Allowance, Rewards pot | `AssetOracleMarketManagerV7.sol`, `AssetOracleVerifyV2.sol`, `QuickRoundsV2.sol`, `AssetOraclePositionExchangeV2.sol`, `AssetOracleParlayV2.sol`, `ProposalFeeEscrowV2.sol`, `AssetOracleAgentAllowance.sol`, `AssetOracleRewardsPot.sol` | Not deployed (rehearsed on Enugu) | **Live on Asset Chain** since 26 Dec 2026, owned by the 48-hour `AssetOracleOwnerTimelock`; Quick Rounds paused. See [docs/NEXT-SET-DEPLOY.md](../docs/NEXT-SET-DEPLOY.md) |
| Test USDC | `TestUSDC.sol` | The only testnet token (6 decimals, free daily claim) | Refuses to deploy |
| Test token | `MockStablecoin.sol` | Tests only | Tests only |

The live addresses are listed on the site's [Verified contracts](https://github.com/Asset-Oracle-Labs/asset-oracle/blob/main/docs/verified-contracts.md) page.
Older market contracts (V3 on testnet, V4 on mainnet) are retired and their source has been removed from this
repository; their verified source stays readable on the Asset Chain explorer.

## Markets V7 fees and the rewards pot (Asset Chain mainnet)

Agreed by the founder on 21 Dec 2026 and live on Asset Chain mainnet since 26 Dec 2026. The testnet contracts are unchanged.

- **Trading fee 2%** of each stake (was 1%), held until the market closes with both sides. When released: 20% to the
  market's creator (if set), 40% to the rewards pot, the rest to the treasury.
- **Settlement fee 5%** of the losing side by default (was 10%; cap still 10%). Never shared.
- **Position exchange 1%** and **Quick Rounds 10% of winners' profit**: unchanged, never shared.
- **Rewards pot** (`AssetOracleRewardsPot.sol`): pays ambassadors and affiliates their weekly referral earnings. The
  bot posts one Merkle root per week; it becomes claimable by each earner's own wallet after 24 hours. The owner or
  guardian can cancel a week during those 24 hours or freeze one wallet at any time. What nobody earned can only go
  back to the treasury. Details: [docs/NEXT-CONTRACT-AUDIT-PACK.md](../docs/NEXT-CONTRACT-AUDIT-PACK.md).

## Asset Oracle Verify

Decides the result (YES, NO or INVALID) of questions asked by approved requester contracts, such as Markets V5. It
holds no funds.

- Five validator seats, set once. A seat can be replaced 48 hours after the owner announces it; votes count per
  seat, so a replaced seat never votes twice.
- Three matching votes (same outcome and same evidence fingerprint) propose a result. A validator can never vote on a
  question it holds a position in. If no outcome can reach three votes any more, INVALID is proposed at once.
- No three matching votes within 48 hours: anyone can propose INVALID.
- A proposed result waits out its challenge window (1 hour to 7 days), then anyone can make it final.
- The requester may dispute once inside the window; validators vote again. A dispute not decided within 7 days
  ends as INVALID. A final result never changes.

## Asset Oracle Markets V5

YES/NO markets in an approved stablecoin (USDC on testnet, USDT planned for mainnet; the token list locks when the
first market is created).

- **Trading fee:** 1%, charged on top of the stake. Held until the market closes with both sides, then sent to the
  treasury; refunded with the stake otherwise.
- **Settlement fee:** 10% of the winners' **profit** (the losing side's pool), fixed per market when it is created.
  15% of it goes to the validators who decided, 85% to the treasury. A winner always gets the full stake back plus
  90% of their share of the losing pool.
- **Minimums (testnet):** stake 2 USDC, at least 5 USDC on each side by closing time, dispute deposit 5 USDC. A
  market without both sides is refunded in full, trading fee included.
- **Results** come from Verify. A participant may dispute once (with the deposit); it is returned if the result
  changes or the dispute times out, otherwise it goes to the treasury.
- **Safety net:** if Verify has no final result 30 days after closing, anyone can make the market refundable.
- **Roles:** the owner can pause new markets and stakes (claims and refunds never pause), cancel a market that is
  still open, and change fee recipients for future fees. The owner can never withdraw users' funds. Ownership moves
  in two steps and cannot be renounced. Validators cannot stake.
- Payouts and refunds can be pushed in batches by anyone (the bot does it); one failing wallet never blocks the rest.

## Quick Rounds (v2)

5-minute "will the price go up or down?" rounds, separate from Markets and Verify. Each asset (Bitcoin, Ethereum,
Gold, Solana, BNB) has its own copy of the same contract.

- A round is named by its lock time T (a multiple of 300 s). Betting runs from T − 5 min to T; the result compares
  the asset's USD price at T with the price at T + 5 min.
- Stakes 1–100 USDC, one side per wallet per round. The operator (bot wallet) cannot bet.
- Winners get their stake back plus their share of the losing side, less **10% of the profit** (fixed per round when
  its first bet arrives).
- **Full refund, no fee,** when only one side was staked, the price is unchanged, the two prices come from different
  sources (Coinbase vs Binance), or a price was not recorded within 30 minutes.
- **v2 safety limits:** a recorded price more than 5% away from the previous 5-minute mark is refused
  (`PriceJumpTooLarge`), and a new operator can only take over 48 hours after the owner announces it
  (`announceOperator` → `applyOperatorChange`; `cancelOperatorChange` stops it).
- Pausing stops new bets only. Claims, refunds, prices and fee withdrawal (to the treasury, anyone may call) keep
  working.

## Deploying (manual GitHub workflows)

Every deploy is manual, runs only from `main`, runs the contract tests first, and needs a typed confirmation phrase.
The deployer key is a GitHub Environment secret (`enugu-testnet-deploy`), never the owner key.

| Workflow | What it does | Confirmation |
| --- | --- | --- |
| Deploy mainnet set (Markets V6, Verify, exchange, parlays, results) | Deploys the mainnet set on Asset Chain, BNB Chain or Base and offers ownership to the owner wallet. | `deploy-to-asset-chain-mainnet-42420`, `deploy-to-bnb-mainnet-56`, `deploy-to-base-mainnet-8453` |
| Deploy Asset Oracle Verify + Markets V5 | Deploys both, sets the five validators, links them, offers ownership to the owner wallet (which then calls `acceptOwnership` on both from the dashboard). Used for testnet (Enugu); mainnet uses the V6 set above. | `deploy-verify-v5` |
| Deploy Asset Oracle Quick Rounds | Deploys Quick Rounds owned by the owner wallet from the start; checks fee, stakes, 5% limit and 48-hour delay; prints the start block. | `deploy-quick-rounds` |
| Export V5 / Quick Rounds verification JSON | Builds the explorer verification files (one contract per file). | — |
| Refresh lockfile (security update) | Updates a vulnerable dependency in the lockfile on a `chore/lockfile-*` branch. | — |

After a deploy: verify the contract on the explorer with the exported file, then update the addresses in the
hosting settings (see the backend `README.md` and `docs/BOT_SERVICE.md`).

## Mainnet

Asset Chain mainnet runs the next set (Markets V7, Verify V2, exchange V2, parlay V2, results, Quick Rounds V2, proposal
escrow V2, Agent Allowance, rewards pot) with USDT, owned by the 48-hour owner timelock; it is deployed with the "Deploy
the next contract set" workflow (`deploy-next-set.yml`), see [docs/NEXT-SET-DEPLOY.md](../docs/NEXT-SET-DEPLOY.md).

BNB Chain and Base (not open yet) hold Markets V6 with Verify, the position exchange, parlays and results, with USDT. They are deployed with the "Deploy mainnet set" workflow
(`deploy-mainnet-v6.yml`, script `scripts/deploy-mainnet-v6.ts`); see [docs/MAINNET-V6.md](../docs/MAINNET-V6.md).

- Quick Rounds on mainnet: `scripts/deploy-quick-rounds-mainnet.ts`, through the Quick Rounds workflow.
- The mainnet proposal fee escrow: the "Asset Chain Mainnet proposal fee escrow" workflow (`deploy-mainnet.yml`).
- Mainnet deploys run `scripts/audit-gate.mjs` first: any high or critical dependency advisory blocks the deploy
  unless it is listed in `audit-exceptions.json` with a reason and a review date.

The full checklist is [docs/MAINNET-READINESS-GATE.md](../docs/MAINNET-READINESS-GATE.md).

## Security notes

- Never put a private key or recovery phrase in source code, chat, a committed file or CI logs.
- Free automated scans (Slither in `contracts-security-scan.yml`, and SolidityScan on the verified testnet
  contracts) and how each finding was handled: [SECURITY-SCAN-NOTES.md](SECURITY-SCAN-NOTES.md).
- A matching evidence fingerprint proves only that validators submitted the same bytes, not that the source is true.

## Local use

From the `contracts/` directory:

```sh
npm install
npm run compile
npm test
```
