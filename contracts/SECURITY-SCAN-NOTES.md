# Security scan notes: Asset Oracle Verify and Markets V5

Free automated scan run by `.github/workflows/contracts-security-scan.yml` (Slither 0.11.3) on
`AssetOracleVerify.sol` and `AssetOracleMarketManagerV5.sol`. These notes record how each finding was handled, for
the external auditor.

First scan (21 Nov 2026): 25 findings, none High. 3 Medium, 22 Low.

| Finding | Where | Decision |
|---|---|---|
| divide-before-multiply (Medium) | V5 `_creditValidatorFee` | Intended. The fee is split evenly between the deciding validators and the rounding remainder (`fee - share * count`) goes to the reward pool, so no token is lost. |
| incorrect-equality (Medium) | Verify `getQuestion` | False positive: compares an enum (`status == NONE`) to reject unknown questions; not a balance check. |
| reentrancy-no-eth (Medium) | V5 `finalizeMarket` | `verify` is an immutable address of our own Verify contract, whose `finalize` and `timeoutDispute` make no outside calls. Fixed anyway as defence in depth: `closeMarket`, `finalizeMarket` and `refundTimedOutMarket` are now `nonReentrant` (the batch versions call them through `this.`, so they still work). |
| reentrancy-benign / reentrancy-events (Low) | V5 `closeMarket`, `finalizeMarket` and the batch functions | Same external calls to our own Verify contract; covered by the guards above. |
| calls-loop (Low) | V5 batch close/finalize, `distributePayouts`, `distributeRefunds` | Intended. Batches are capped (`MAX_BATCH`), and one failing item is skipped (try/catch) or the owner retries with a smaller range. |
| timestamp (Low) | Deadlines in both contracts | Intended. Close times, the 48-hour voting period, the challenge window and the 7-day dispute timeout are all at least an hour long, so the few seconds a block producer can shift the timestamp do not matter. |

## SolidityScan of Markets V5 (testnet `0x6647…45f9`, 13 Dec 2026)

Rechecked against V5 and V6 (mainnet) at commit f64e240. Contract code unchanged since 7 Dec. Same verdicts as the
2 Dec review; nothing found that lets anyone take money they aren't owed.

| Finding | Count | Decision |
|---|---|---|
| C001 Incorrect access control (Critical) | 15 | False positive. Open on purpose and guarded by time, status or a self-check: `closeMarket(s)` (after close time), `finalizeMarket(s)` (only Verify's final result), `distributePayouts` / `distributeRefunds` (pay each participant's own wallet, batch ≤ 50), `claimForParticipant` / `refundForParticipant` (`msg.sender == address(this)`), `withdrawFor` (pays only `account`), `refundTimedOutMarket` (30 days, Verify can't finish), V6 `transferPosition` (holder or approved operator, open markets only). |
| H001 Claim reward ownership not checked (High) | 7 | False positive. Every payout goes to the named owner; `claimed` / `withdrawable` cleared before the transfer. |
| H002 Reentrancy (High) | 5 | False positive. Every token-moving function is `nonReentrant`; the self-call helpers run under the caller's lock; outside calls go only to our immutable Verify and to the market stablecoin (no hooks, locked after the first market). |
| M001 Arithmetic order | 1 | Intended (`_creditValidatorFee` remainder to the reward pool; see above). |
| M002 Unchecked array length | 5 | False positive: batches capped (50, `MAX_PICKS` 10, lists length-checked). |
| M003 try/catch limits | 17 | Intended: a skipped batch item is untouched and can be retried or claimed. |
| M004 Precision loss | 20 | Intended: rounding dust below one token unit, swept to the treasury. |
| L001–L009 | 95 | By design (exact-balance check refuses fee-on-transfer tokens; events in catch branches; pragmas pinned, floating ones are OpenZeppelin's) or optional polish (zero-address checks, events) for the next version. |
| Informational / gas | ~1,850 | Style and gas only; revisit in the next version, where contract size matters. |

New from this review (V6 only, low, no funds at risk): gifted dust positions can bar an incoming validator from voting
on chosen markets, and can grow the payout list. Listed in `docs/NEXT-CONTRACT-SECURITY.md` (S1, S2).
