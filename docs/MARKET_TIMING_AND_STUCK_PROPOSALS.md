# Market timing and stuck proposals

## The timeline of one market

1. **Candidate created** by the proposal generator. Its close time is fixed at this moment.
2. **Reviewed and approved** by an owner or market maker (promote, then approve).
3. **Published** on-chain by the lifecycle worker (runs every 10 minutes). Staking is open until the close time.
4. **Closed** by the lifecycle worker at the close time.
5. **Evidence and recommendation** are prepared at `resolveAfterMinutes`. This is off-chain and stored in the database.
6. **Validators vote** (2 of 3 must match) while the market is CLOSED.
7. **Challenge window**, then **finalize**, then **payouts** (all automated).

## The 3-hour rule

Every market is published with a **3-hour (10800 second) challenge period**; sports markets (football-data, api-nba) get **4 hours (14400 seconds)**, because a match result is only known about two hours after kickoff. The contract uses this one number for two jobs:

- Validators must reach 2-of-3 consensus within 3 hours after the close time. After that, the unresolved market can be moved to refundable (the lifecycle worker does this automatically).
- After consensus, participants have 3 hours to dispute before the market can be finalized.

The contract accepts a challenge period from 1 hour to 7 days. The value is fixed per market when it is created, so markets published earlier keep their old period.

The value lives in three places that must match:

- `src/workers/automateMarketLifecycle.ts` (`CHALLENGE_PERIOD_SECONDS`)
- `src/services/publicationVerification.ts` (`REQUIRED_CHALLENGE_PERIOD_SECONDS`)
- the frontend publish button (`PublishApprovedMarket.tsx`)

## Rules enforced on templates

- `resolveAfterMinutes` must be **at most 90 minutes after** `closeAfterMinutes`. The recommendation is prepared at the resolve time, so a larger gap leaves validators too little time (or none) inside the 3-hour window. The generator rejects a template that breaks this rule.
- A template closing in **under 180 minutes** produces a warning. Candidates close at a fixed time, so a short window can pass before a human reviews, approves and publishes it.
- A template can generate a fresh market again once the previous market's close time has passed, whether the previous candidate was pending, promoted or dismissed.

See `docs/market-generation-templates.example.json` for timings that satisfy these rules.

## Worker behaviour when a proposal cannot be published

If publishing one approved proposal fails or is ambiguous, the lifecycle worker:

1. Records the failure and skips that proposal.
2. Still closes, finalizes and pays out every other market.
3. Ends the run with a failed status, so GitHub Actions notifies you.

It will not publish that proposal again on its own, because a duplicate market is worse than a delay.

### Clearing a stuck proposal (`RECONCILIATION_REQUIRED` or ambiguous attempt)

Only do this after you have confirmed all of the following on the block explorer:

- No market exists on the manager contract whose resolution rules contain the proposal's UUID.
- The attempt has no transaction hash, or its transaction reverted or was never mined.
- The automation wallet has no pending transaction.

Then mark that single attempt as failed so the worker may try again with a new attempt:

```sql
UPDATE market_publish_attempts
   SET status = 'FAILED', failure_reason = 'Verified not broadcast on-chain'
 WHERE id = <attempt id>;
```

Do not delete attempt rows. If a market does exist on-chain, leave the row alone and let the worker recover it; if it cannot, record the market ID and transaction manually through the publish endpoint.

## Worker lock IDs

Each worker uses a PostgreSQL advisory lock. IDs must stay unique, otherwise one worker silently skips its run:

| Worker | Lock ID |
| --- | --- |
| Market evidence | 4242182 |
| Resolution verification | 4242183 |
| Proposal generator | 4242184 |
| Lifecycle automation | 42421001 |
