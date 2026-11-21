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
