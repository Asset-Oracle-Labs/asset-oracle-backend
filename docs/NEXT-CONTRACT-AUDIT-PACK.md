# Next contract version: audit pack

What an independent auditor needs to review the next contract version before it goes to mainnet. **Nothing here is
deployed.** Do not deploy any of these contracts with real funds before an independent audit of the exact commit.

Owner's decisions behind it (20 December 2026): agents act through an allowance the person signs once, held by
Asset Oracle's own contract on Asset Chain, BNB Chain and Base (not wallet upgrades, which Asset Chain may not
support); the agent's key stays with the person's agent, never on Asset Oracle's servers; every agent action needs
Asset Oracle's rules check; a launch ceiling of 10,000 USDT a day per allowance on each chain; phone and web AI apps
supported in the first version; Quick Rounds on all three chains with the same settings; the five waiting audit fixes
in the same release.

## Scope

| Contract | File | Replaces | Size (limit 24,576) |
| --- | --- | --- | --- |
| Agent Allowance (new) | `contracts/contracts/AssetOracleAgentAllowance.sol` | - | 12,648 |
| Rewards pot (new) | `contracts/contracts/AssetOracleRewardsPot.sol` | - | 4,803 |
| Markets V7 | `contracts/contracts/AssetOracleMarketManagerV7.sol` | Markets V6 | 24,521 |
| Verify V2 | `contracts/contracts/AssetOracleVerifyV2.sol` | Verify | 9,754 |
| Quick Rounds V2 | `contracts/contracts/QuickRoundsV2.sol` | Quick Rounds | 9,050 |
| Position exchange V2 | `contracts/contracts/AssetOraclePositionExchangeV2.sol` | Position exchange | 6,835 |
| Parlay V2 | `contracts/contracts/AssetOracleParlayV2.sol` | Parlay | 10,224 |
| Proposal fee escrow V2 | `contracts/contracts/ProposalFeeEscrowV2.sol` | Proposal fee escrow | 5,226 |

Each V2/V7 file is a copy of the live contract with only the changes below, so a diff against the live file shows
exactly what is new (`git diff --no-index AssetOracleMarketManagerV6.sol AssetOracleMarketManagerV7.sol`). The live
files are unchanged, because they must keep matching the verified source of deployed contracts.

Compiler: Solidity 0.8.28, `viaIR`, EVM target `paris` (Asset Chain does not run Cancun), optimizer 200 runs.
OpenZeppelin 5.x (lockfile: 5.6.1). The 1-run `overrides` in `hardhat.config.ts` are written inside the single-compiler
form of the `solidity` setting, which Hardhat ignores, so every contract, Markets V6 and V7 included, is in fact built
at 200 runs; the sizes above are at 200 runs and match CI byte for byte. Decide before deployment whether to keep it
that way or move the setting to the `compilers` form (which would also change how Markets V5/V6 and Verify are built,
so their verified source would no longer match). OpenZeppelin's `EIP712` and `SignatureChecker`
need Cancun's `mcopy`, so the Agent Allowance writes out the EIP-712 domain and the ECDSA / ERC-1271 check itself.

Tests: `cd contracts && npx hardhat test` (141 passing: 90 existing, 35 in `test/NextContractVersion.test.ts`, 16 in
`test/RewardsPot.test.ts`).

## What changed

### Rewards update (founder's decision, 21 December 2026; not covered by the 21 December review)

- **Markets V7 fees:** trading fee 2% of each stake (was 1%; still charged on top, held until the market closes with
  both sides, refunded otherwise). Default settlement fee 5% of the losing side (was 10%); the owner can still set it
  up to the 10% cap for new markets, and each market keeps the fee it was created with. Exchange (1%) and Quick Rounds
  (10% of winners' profit) are unchanged.
- **Split of a released trading fee:** 20% to the market's creator (unchanged, if set), 40% to the rewards pot,
  the rest to the treasury. The settlement fee, exchange fee and Quick Rounds fee are never shared.
- **Rewards pot address:** a constructor argument (`rewardsPot`, must be a contract), immutable, announced by the
  `RewardsPotSet` event. It has no getter so Markets V7 stays under 24 KB. The pot's share is credited like any other
  fee; anyone may call `withdrawFor(rewardsPot, token)` to move it into the pot.
- **`AssetOracleRewardsPot` (new):** one per token. The poster (bot wallet) posts each week's earnings as a Merkle
  root with the week's total (`postWeek`), never more than the pot's unallocated balance. A week is claimable 24 hours
  after posting; during those 24 hours the owner or the guardian can `cancelWeek`. The owner or guardian can
  `setFrozen` one wallet at any time without affecting others; a freeze must give a reason, which the `FrozenSet`
  event keeps. A wallet still frozen when a week's 180 days end loses that week's unclaimed share (the programme's
  terms say so). A new treasury is announced with `announceTreasury` and takes effect through `applyTreasury` only
  48 hours later; the owner or guardian can `cancelTreasuryChange` before then. Any other token sent to the pot can
  be moved to the treasury with `sweepOtherToken`. Each earner claims with their own wallet (`claim`,
  `claimMany`), once per week, and a week can never pay out more than its total. Money leaves the pot only through
  those claims or `returnToTreasury` (owner or poster, unallocated balance only, only to the treasury). After 180
  days anyone can `closeWeek`, which makes that week's unclaimed balance unallocated again. Leaves match
  OpenZeppelin's StandardMerkleTree with types `["uint256", "address", "uint256"]` (week id, account, amount).
- **Trust to review:** a compromised poster could post a wrong root, but only up to the unallocated balance, and the
  owner or guardian has 24 hours to cancel it or freeze wallets. The poster cannot move money anywhere else.

### Agent allowances

- **Agent Allowance:** a person calls `grant(agent, limits)` from their own wallet (after approving USDT to it). The
  agent signs an `Intent`; the rules signer countersigns; anyone calls `execute(intent, agentSig, rulesSig)`. The
  contract checks both signatures, the grant, the epoch, the end date, the permitted actions, the nonce, the deadline,
  the daily action count, the intent's own `maxSpend`, the per-action, per-UTC-day and per-market limits and the
  owner's chain ceiling, all before any transfer. It then pulls exactly the cost from the person and calls the
  target's `...For` function in the person's name.
- **`...For` functions:** `stakeFor` (Markets V7), `betFor` (Quick Rounds V2), `placeBuyFor`, `placeSellFor`,
  `fillSellFor`, `fillBuyFor`, `cancelFor` (exchange V2), `createFor` (parlay V2). Each is callable only by the
  Agent Allowance contract, which each target's owner sets **once** (`setAgentGateway`). The caller pays; the
  person owns the position, order, parlay, refund and payout.
- **Open to anyone, paying only the owner:** `claimFor` (Quick Rounds V2) and `withdrawFor` (parlay V2), so an
  agent or the bot can collect without an allowance. Market payouts were already pushed by the bot.

### Audit fixes (deep audit, 12 December 2026; see `docs/NEXT-CONTRACT-SECURITY.md`)

| Finding | Contract | Fix |
| --- | --- | --- |
| D2 | Verify V2, Markets V7 | A dispute not decided within 7 days keeps the proposed result (marked `DISPUTE_TIMEOUT`); the deposit is forfeited. It comes back only when the result changes. |
| D7 | Quick Rounds V2 | A new price is also checked against the last recorded price at any boundary, allowing 5% plus 1% per extra 5-minute gap, at most 15%; after an hour with no price it starts afresh. |
| D9 | Markets V7 | The dispute deposit is the larger of the fixed deposit and 1% of the pool, capped at 10,000 whole tokens; the disputant needs a stake of their own of at least the market's minimum (`ownStake`), not only a position moved in. |
| D10 | Proposal fee escrow V2 | Payments are stored under `keccak256(abi.encode(payer, proposalId))`, so paying first for someone else's ID no longer blocks them. Function names and argument types are unchanged. |
| D11 | Markets V7 | The owner can cancel a market only before its closing time. |
| S1 | Markets V7, Verify V2 | `transferPosition` refuses a wallet that is a validator or announced to take a seat (`Verify.isValidatorOrPending`), and refuses the market contract itself. |
| S2 | Markets V7 | A transfer that adds a new wallet to a market moves at least the market's minimum stake and leaves at least that much behind, unless the whole side moves. Transfers between wallets already in the market are unchanged. |

### External review fixes (independent code review, 21 December 2026)

An independent source review of both repositories (contracts, backend and site) found no new critical or high
issues. It confirmed D2 (High) as live on the mainnet V6 set until this version ships, and D7 as live on Quick Rounds
version 1. Its new findings, and what this version does about them:

| Finding | Contract | Severity | Fix |
| --- | --- | --- | --- |
| AOA-01 | Markets V7 | Low | `transferPosition` takes what moves out off the sender's `ownStake` first, so a wallet that sold its own stake (or kept less than the market's minimum of it) can no longer dispute. |
| AOA-02 | Markets V7 | Low | `setFeeCreator` also requires the caller to be the market's own creator or the owner, so another creator wallet can't name the fee recipient of a market it didn't create. Markets V6 is live and keeps the old rule (the bot's `feeCreatorWatch` alerts on a front-run). |
| AOA-03 | Agent Allowance | Low | `grant` refuses the rules signer and the contract itself as an agent, and `execute` refuses an intent whose agent is the current rules signer (in case the rules key is later moved to an agent's address). |
| AOA-04 | Agent Allowance | Low | `spentOnMarket` is kept per person and agent (`spentOnMarket(user, agent, marketId)`), not per grant, so revoking and granting again does not reset the per-market limit. |
| AOA-05 | Parlay V1/V2 | Low | Not changed: a sweep needs a payee (Parlay V2's owner has no power over funds today) and a running total of what parlays are owed. A few token units per parlay stay in the contract. |
| AOA-06 | Exchange V1/V2 | Info | Not changed: a position listed twice makes a later fill revert; the taker loses gas only. |
| AOA-07 | Quick Rounds | Info | Not changed (accepted trust model): the operator key records prices within the 5% band, so treat it as the outcome oracle; plan more than one price recorder before Quick Rounds volume grows. |
| AOA-08 | Site | Info | `npm audit` advisories on the site cleared separately (see the site's pull request). |

Each fix has its own test in `test/NextContractVersion.test.ts` (`AOA-01` to `AOA-04`).

Not in this release: D6 (outside appeal). For S1, the write-up also suggested refusing transfers to the position exchange; Markets V7 doesn't store the exchange's address and had no room to, and a position sent there only costs its sender, so that part is left for the auditor to weigh.

### Size trade-offs in Markets V7

To fit `stakeFor`, D9 and D11 under 24 KB, five getters nobody reads off-chain became internal
(`claimedPayoutsByMarket`, `feesPaid`, `marketCreationStarted`, `heldDisputeBondByMarket`) and two duplicate views
were removed (`getPosition`, the same as `positions`; `getDecidingValidators`, also on Verify). `stakeManyFor` was
left out: the Agent Allowance stakes one market per intent. To fit AOA-01 and AOA-02, six fixed limits lost their
getters (`MAX_TRADING_FEE_BPS`, `MAX_SETTLEMENT_FEE_BPS`, `VALIDATOR_SHARE_OF_SETTLEMENT_FEE_BPS`,
`RESOLUTION_SAFETY_TIMEOUT`, `MAX_PICKS`, `DISPUTE_BOND_POOL_BPS`; nothing reads them on-chain, and their values are
in the source), and `hasPosition` reads storage directly. 92 bytes remain.

## Invariants to check

1. The Agent Allowance never holds tokens after a call: its balance is checked unchanged at the end of `execute`,
   and every approval it gives is reset to 0.
2. Only the person's own `grant` lets an agent spend; the owner cannot grant, cannot name targets after deployment
   (Quick Rounds contracts are fixed in the constructor), and cannot set a second gateway on any target.
3. No action runs without both a valid agent signature and a valid rules signature over the same EIP-712 digest,
   bound to the chain ID and the contract address (worked out on every call).
4. Spend is checked before any transfer: `spent <= maxSpend`, `<= perAction`, today's total `<= min(dailyBudget,
   ceiling)`, the agent's per-market total for that person, across grants, `<= perMarket`.
5. Every `...For` credits `account` and never `msg.sender`; every payout, refund and order deposit goes to the
   position's owner.
6. `revokeAll` makes every earlier grant and every signed intent unusable; `cancelNonce` kills one intent.
7. Quick Rounds V2's D7 check never blocks a price the version-1 check accepted for the boundary just before, apart
   from the documented gap rule.

## Threat model (what to try)

- A stolen agent key: limited by the countersignature, the person's limits, and price limits on both sides. On-chain,
  the allowance's `minSellPriceBps` and `maxBuyPriceBps` bound every sale (PLACE_SELL, FILL_BUY) and purchase
  (PLACE_BUY, FILL_SELL) whatever is signed. Off-chain, the rules service refuses sales below 80% of a unit's fair price
  at the crowd's odds and purchases above it plus 2%.
- A stolen rules key: useless without an agent signature from a key someone granted (and the rules key itself can
  never be an agent, AOA-03).
- Owner compromise: can pause, lower or raise the ceiling, and change the rules signer; check it can't move funds.
- Prompt injection driving an agent: the contract enforces the person's limits whatever the agent was told.
- Replays across chains, deployments, nonces and after `revokeAll`.
- Front-running `execute` with the same signatures: the nonce makes the second one fail; the outcome is the same.
- ERC-1271 agents (smart-wallet keys) and 7702-delegated keys signing intents.
- Exchange `fillBuyFor` on behalf of a person who approved the exchange as position operator.
- Parlay `createFor` with picks the person didn't intend: covered by the intent's own data being signed.

## Flagged for the auditor to confirm

- **Slither `arbitrary-send-erc20` on `AssetOracleAgentAllowance._pull`** (high). `_pull` calls
  `token.safeTransferFrom(user, address(this), amount)` with `user` from the intent, not `msg.sender`. This is the
  allowance design, and `execute` reaches it only after checking an active grant for that agent, the agent's signature,
  the rules countersignature, the epoch and nonce, and every limit. It is also the one line that would drain wallets if
  any of those checks were wrong, so it is left unsuppressed on purpose: the CI `scan` job stays red on it until an
  auditor confirms that every path into `_pull` is gated, and that `costOf` can't report less than `_act` pulls.

## Off-chain parts in scope

- Rules service and relayer: `src/services/agentAllowance.ts` (keys `AGENT_RULES_SIGNER_PRIVATE_KEY_<chainId>` and
  `AGENT_RELAYER_PRIVATE_KEY_<chainId>`, on the API service, never the bot service).
- Connector tools: `src/mcp/allowanceTools.ts` (`get_agent_allowance`, `prepare_agent_allowance`,
  `prepare_agent_action`, `submit_agent_action`), listed only once a chain has `contracts.agentAllowance`.
- Quick Rounds bot on other chains: `src/workers/quickRoundsWorker.ts`, with a separate operator key per chain
  (`QUICK_ROUNDS_OPERATOR_PRIVATE_KEY_<chainId>`).

## Known limits and open items

- The rules service sees the AI provider's address, not the person's, so country is checked when the person sets the
  allowance up on the site, not on each action.
- Gas for relayed actions is paid by Asset Oracle's relayer; whether to charge it back is an open decision.
- Deployment scripts: `contracts/scripts/deploy-next.ts` and `check-next.ts` (#676), with the fix review's conditions below.
- Proposal escrow reads: `src/services/proposalEscrowPayment.ts` reads both the live escrow's key and V2's
  `paymentKey(payer, proposalId)`, and counts only the entry the proposer paid (fix review AUD-I5; its own pull
  request). Still needed at deployment: the market tools must read Markets V7 on each chain.
- Asset Chain's support for EIP-7702 or ERC-4337 is unconfirmed; this design doesn't depend on it.

## Fix review of 26 December 2026 (report 1.1): deployment conditions

The fix review approved `b3653b3` for Asset Chain on three conditions, none of which changes a contract. The owner chose
on 26 Dec 2026 to meet the first two in the deployment scripts:

- **AUD-D2, Quick Rounds paused:** `deployNextLib.ts` deploys every Quick Rounds V2 and lists it on the Agent Allowance,
  then pauses it before the ownership offers. `checkNextSet` asserts each one is paused, until the owner unpauses it
  through the timelock (`setPaused` is one of its instant calls) once AUD-M5 is fixed or accepted in writing.
  `check-next.ts` then takes `NEXT_QUICK_ROUNDS_PAUSED=no`.
- **AUD-D1, Proposal fee escrow V2:** deployed in the same run with the set's token and treasury. The owner's wallet is
  its reviewer, as on the live escrow. The escrow uses roles, not Ownable2Step, so its admin role is granted to the
  timelock and the deployer renounces both of its roles in the hand-over step; `checkNextSet` asserts all of it. The
  backend keeps using the live escrow until it is switched to V2 by hand, with the reads for V2's payment keys.
- **Rehearsal (section 7, item 7):** `deploy-next-set.yml` on Enugu, then the owner's wallet calls `acceptOwnerships`
  on the timelock, then `check-next-set.yml` with the printed `NEXT_SET_JSON` and `accepted: yes`.
