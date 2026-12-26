# Deploying the next contract set

The next set is Markets V7, Verify V2, Position Exchange V2, Parlay V2, Quick Rounds V2 (one per asset), the Agent
Allowance, the rewards pot and the results reader. Asset Chain first (owner, 23 Dec 2026); BNB Chain and Base show
"coming soon" until each goes live.

**Status (26 Dec 2026): deployed on Asset Chain.** Run 51991089321 deployed the set with ten Quick Rounds contracts;
the owner accepted every contract for the timelock `0xB49a0805c190D8d10837db9935815fCf7Be054b5` in one
`acceptOwnerships` call; the read-only check (run 51994226634) and the proposal escrow's role history (run
51995332084) passed. The backend, bot and mainnet site use it since the same evening. Every Quick Rounds contract is
still paused (AUD-M5 decision before unpausing; RWA stays paused until it has an agreed price source). The addresses are on the site's
[Verified contracts](https://github.com/Asset-Oracle-Labs/asset-oracle/blob/main/docs/verified-contracts.md) page.
BNB Chain and Base are not deployed with this set yet.

The steps follow section 7 of the final review of 22 Dec 2026 and live in `contracts/scripts/deployNextLib.ts`:

1. `AssetOracleOwnerTimelock` (admin: the owner's wallet; canceller: the second wallet), then the rewards pot, Verify V2, Markets V7 (pot address read back from its `RewardsPotSet` event), exchange, parlays,
   Quick Rounds for every asset, then the Agent Allowance with every target on the same chain.
2. `setAgentGateway` on Markets, the exchange, parlays and every Quick Rounds contract, each read back (AUD-M3).
3. `setRequester`, the five validators (once), the one settlement token only (AUD-L8), the results reader.
4. The review's values: minimum stake 2, minimum per side 5, dispute bond 5, allowance ceiling 10,000 (whole tokens),
   Quick Rounds stakes 1 to 100 and fee 10%, settlement fee 5%, trading fee 2%, exchange fee 1%; the bot as market
   creator.
5. `checkNextSet`: every check as an assertion (wiring, values, roles, gateways, no second token, no pending changes,
   no markets yet). Only after it passes is ownership offered, in two steps, to the timelock.

## The owner timelock (AUD-M4)

The owner is one secured wallet (owner, 23 Dec 2026), so a 48-hour timelock sits in front of it (owner's yes, 23 Dec
2026). Every owner change is `schedule`d from the wallet and can be `execute`d only 48 hours later (and within 14 days
after that); the Security page shows what is scheduled, and the wallet or the second wallet can `cancel` it. These stay
instant, through `callNow`: any `setPaused`, `setRulesSigner(0)` and a lower `setCeiling` on the Agent Allowance,
`cancelValidatorReplacement`, `cancelOperatorChange`, `cancelMarket`, `cancelWeek`, `cancelTreasuryChange`, and
`acceptOwnership`. Changing the admin or the canceller goes through the same 48 hours. The audit records AUD-M4 as
accepted by the owner (one owner wallet behind a timelock), not fixed.

Build settings are pinned in `contracts/hardhat.config.ts` (solc 0.8.28, viaIR, 200 runs, `evmVersion: "paris"`) and
checked by `contracts/test/BuildSettings.test.ts`.

## What to set up first

In GitHub, Settings, Environments, create `asset-chain-next-deploy` with the values below. The Enugu rehearsal runs in
the existing `enugu-testnet-deploy` environment with its testnet deploy key, `ENUGU_DEPLOYER_PRIVATE_KEY` (#700); on
Enugu every value below is optional and falls back to today's testnet wallets or labelled placeholders (#701).

| Kind | Name | What |
| --- | --- | --- |
| Secret | `NEXT_DEPLOYER_PRIVATE_KEY` | A fresh deployer key for this set, holding only gas. Delete it after the deploy. |
| Variable | `NEXT_DEPLOYER_ADDRESS` | That key's address. |
| Variable | `NEXT_OWNER_ADDRESS` | The owner's secured wallet: the admin of the 48-hour timelock that owns every contract. |
| Variable | `VERIFY_VALIDATOR_WALLETS` | Five fresh validator wallets, comma-separated, in seat order. On Asset Chain, not the testnet ones. |
| Variable | `NEXT_POT_POSTER_ADDRESS` | Posts each week's rewards. Never the bot wallet (AUD-M7). |
| Variable | `NEXT_POT_GUARDIAN_ADDRESS` | The owner's second secured wallet: cancels a wrong rewards week and any scheduled owner change. Kept away from Render (AUD-M7). |
| Variable | `AGENT_RULES_SIGNER_ADDRESS` | The rules service's countersigning address for agent allowances. |
| Variable | `QUICK_ROUNDS_ASSETS` | Optional; default every asset: BTC, ETH, GOLD, SOL, BNB, ZEC, HYPE, XRP, PI, RWA. All start paused; RWA stays paused until it has an agreed price source. |

On Enugu, `NEXT_TOKEN_ADDRESS`, `NEXT_TREASURY_ADDRESS`, `NEXT_VALIDATOR_POOL_ADDRESS`, `NEXT_BOT_ADDRESS` and
`NEXT_QUICK_ROUNDS_OPERATOR_ADDRESS` may also be set. On Asset Chain those come from
`contracts/scripts/mainnet-config.ts`.

## Running it

1. Actions, "Deploy the next contract set", chain `enugu`, confirm `rehearse-next-set-on-enugu-42421`. The addresses
   are saved as a run artifact. With `rehearsal_self_accept`, a throwaway owner accepts and the final check runs in
   the same run (#704); this was done on 26 Dec 2026 (run 51926290999, timelock 0x27BE…811a).
2. Rehearse on Enugu (review item 7): one agent action of each type, a dispute that times out, a cancelled market, a
   Quick Round on each asset and one rewards week end to end.
3. The same with chain `asset-chain` and confirm `deploy-next-set-to-asset-chain-42420`.
4. The owner's wallet calls `acceptOwnerships` on the timelock with the list the deploy printed: one transaction.
5. Check: Actions, "Check the next contract set", chain `asset-chain`, the `NEXT_SET_JSON` line the deploy printed,
   accepted `yes`. It sends nothing. On Asset Chain it first compares the file's roles and deployer with the pinned
   values and stops on any difference (final report 1.2, AUD-I14).
   Then Actions, "Verify the next contract set on the explorer", and check the proposal escrow's `RoleGranted`
   events on the explorer: only the deployer at construction and the timelock in the hand-over (AUD-I15).
6. Only then switch the backend and site on (review item 5): `contracts.agentAllowance` and the other addresses in
   `EVM_CHAINS_JSON`, `AGENT_ALLOWANCE_CONTRACTS` on the site, and the rules signer and relayer keys.

A run that stops part way leaves its contracts owned by the deployer and unused; start a fresh run.
