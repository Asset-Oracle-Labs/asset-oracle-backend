# Asset Oracle Contracts

Hardhat workspace (Solidity `0.8.28`, pinned exactly; OpenZeppelin access control, SafeERC20, reentrancy guards).
It is separate from the API's `package.json`. Not externally audited yet: **do not deploy with real funds before an
independent audit of the exact commit.**

## Current contracts

| Contract | File | Testnet (Enugu, 42421) | Mainnet (42420) |
| --- | --- | --- | --- |
| Asset Oracle Verify | `AssetOracleVerify.sol` | Verify address is configured/linked to the active manager deployment | Not deployed |
| Asset Oracle Markets V5 | `AssetOracleMarketManagerV5.sol` | Configured per deployment with `ASSET_ORACLE_MARKET_MANAGER_ADDRESS` | Not deployed |
| Quick Rounds (v2) | `QuickRounds.sol` | `0x8476E5dE5f083b3547A1F7f5D1a84C348B5984b2` | Not deployed |
| Proposal fee escrow | `ManualProposalFeeEscrow.sol` (testnet), `ProposalFeeEscrow.sol` (mainnet) | Deployed; paid proposals are off | Not deployed |
| Test token | `MockStablecoin.sol` | Tests only | — |

Testnet owner of all three: `0x3d3724d20d9d5db5a40819869057b37465a0c67d`. Treasury
`0x650fBE31b1710b27Ea9eBe03862BC93145Fb3d77`, validator reward pool `0xb86e97b85e816ed0fe170a2dc3b5558232792553`,
test USDC `0xc33741fddEBeA854d265db6F9707900Efb0211a2` (6 decimals). All three are verified on the explorer.

**Older versions, kept for the record only:** `AssetOracleMarketManager.sol` (V3, the retired testnet contract
`0x1Cdc…19D3`) and `AssetOracleMarketManagerV4.sol` (deployed on mainnet at
`0xA7a1d6fd9a3A18Dae2bB88A5f5e6fb4Ff55e74e6` but never opened: no market was ever created on it). New work targets V5.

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

5-minute "will Bitcoin go up or down?" rounds, separate from Markets and Verify.

- A round is named by its lock time T (a multiple of 300 s). Betting runs from T − 5 min to T; the result compares
  the BTC/USD price at T with the price at T + 5 min.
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
| Deploy Asset Oracle Verify + Markets V5 | Deploys both, sets the five validators, links them, offers ownership to the owner wallet (which then calls `acceptOwnership` on both from the dashboard). Targets Enugu or mainnet. | `deploy-verify-v5` (Enugu), `deploy-to-asset-chain-mainnet-42420` (mainnet) |
| Deploy Asset Oracle Quick Rounds | Deploys Quick Rounds owned by the owner wallet from the start; checks fee, stakes, 5% limit and 48-hour delay; prints the start block. | `deploy-quick-rounds` |
| Remote Read-only Verify V5 Enugu Preflight | Read-only check of Verify + V5 settings, roles and fees. Sends nothing. | — |
| Export V5 / Quick Rounds verification JSON | Builds the explorer verification files (one contract per file). | — |
| Refresh lockfile (security update) | Updates a vulnerable dependency in the lockfile on a `chore/lockfile-*` branch. | — |

After a deploy: verify the contract on the explorer with the exported file, then update the addresses in the
hosting settings (see the backend `README.md` and `docs/BOT_SERVICE.md`).

## Mainnet

Mainnet will get Verify, Markets V5 and Quick Rounds, deployed fresh, with USDT as the token and an MPCVault owner.

- **Verify + Markets V5:** ready. The same "Deploy Asset Oracle Verify + Markets V5" workflow deploys them to mainnet
  with the wallets pinned in `scripts/mainnet-config.ts` (owner, treasury, validator pool, deployer, bot wallet, USDT)
  and the five validators given at deploy time. Confirm every pinned wallet before launch.
- **Quick Rounds:** a mainnet deploy script (USDT, MPCVault owner, new operator wallet) is still to be written.
- The older mainnet scripts (`deploy-mainnet.ts`, `preflight-mainnet.ts`) deployed the unused V4 contract and are no
  longer the plan. The mainnet site will be pointed at the new V5 address once it is deployed.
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
