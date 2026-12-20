# Next contract: security changes from the deep audit (12 Dec 2026)

**20 December 2026:** D2, D7, D9, D10 and D11 are written and tested in the next contract version (Markets V7,
Verify V2, Quick Rounds V2, proposal fee escrow V2), not deployed; see [NEXT-CONTRACT-AUDIT-PACK.md](NEXT-CONTRACT-AUDIT-PACK.md).
S1 and S2 were added the same day. D6 is still open.

These findings from the Asset Oracle Deep Security Audit can only be fully fixed in a new contract version. What
could be done off-chain is already live or in review (noted under each). Nothing here has been deployed, and no
owner function has been called. Each change needs its own tests and a fresh review before any deploy.

| Finding | Contract | Change |
| --- | --- | --- |
| D2 | Verify, Markets V6 | On a dispute timeout keep the proposed result and forfeit the deposit |
| D6 | Verify | Outside appeal for disputes |
| D7 | Quick Rounds | Check a new price against the last recorded price, not only the boundary before |
| D9 | Markets V6 | Dispute bond that grows with the market; own-stake minimum to dispute |
| D10 | Proposal fee escrow | Tie each proposal ID to the wallet that pays for it |
| D11 | Markets V6 | Owner can cancel only before closing time |
| S1 | Markets V6 | Refuse position transfers to a wallet with a pending validator replacement |
| S2 | Markets V6 | Minimum stake for position transfers that add a participant |

## D2: a slow dispute becomes a free refund (High)

Today: `AssetOracleVerify.timeoutDispute` sets the outcome to INVALID after `DISPUTE_TIMEOUT` (7 days), and
`AssetOracleMarketManagerV6.finalizeMarket` returns the deposit when `decidedBy == DISPUTE_TIMEOUT`. A losing whale
can dispute for 5 USDC and wins a full refund if the validators are slow.

Off-chain now (merged, D2): every validator is alerted when a dispute is filed, with a 48-hour target, reminders and
an owner alert.

Change:
- `timeoutDispute`: keep `question.outcome` (the proposed result, also in `question.challengedOutcome`) instead of
  INVALID. Keep `decidedBy = DISPUTE_TIMEOUT` so the reason stays visible.
- `finalizeMarket`: on `DISPUTE_TIMEOUT`, forfeit the deposit (`returnToDisputant = outcome != challengedOutcome`
  only). Deciding validators stay empty on a timeout, as now.
- Tests: timeout keeps YES or NO, pays winners, sends the deposit to the treasury; a vote that changes the result
  still returns it.

## D6: the same validators judge their own result (Medium)

Today: a dispute goes back to the same 5 validators. The owner can replace seats after 48 hours' notice.

Off-chain now (merged, D6): every seat-change announcement is posted to the admin and validators groups.

Change (longer term): an appeal step after a dispute vote, decided by a separate set (a second validator panel, or an
outside resolver such as an optimistic oracle), with its own larger bond. Also worth considering: a longer notice
than 48 hours for replacing more than one seat at a time, so 3 seats can't change within one dispute window.

## D7: the Quick Rounds price guard can be skipped (Medium)

Today: `QuickRounds.recordPrice` compares with `_prices[time - ROUND_SECONDS]` only, and checks nothing when that is
blank.

Off-chain now (merged, D7): the bot compares with the newest earlier price within 30 minutes, and the alert for a
price recorded outside the bot says when the contract's check was skipped.

Change: keep `lastRecordedTime` (and price) in storage, updated on every `recordPrice`. Compare a new price with the
last recorded one, allowing 5% plus a small amount per extra 5-minute gap, capped (for example 15%). A long outage
(no price in more than an hour) can restart without a check, or only with the owner's 48-hour-delayed approval.
Refusing every start price with no earlier one would stop Quick Rounds for good after any outage, so it isn't
suggested. Tests: blank boundary before, long gap, out-of-order recording.

## D9: one dispute per market, and dust buys the right (Low)

Today: `disputeResolution` allows only the first dispute, and any position qualifies, including a tiny one
transferred in (skipping the 2 USDC minimum stake). The deposit is a fixed amount per stablecoin, set when the
market is created.

Change:
- Deposit that grows with the market: the larger of the fixed amount and a share of the pool (for example 1%),
  capped.
- To dispute, a wallet needs at least the market's minimum stake of its own, staked (not only transferred in).
- Optionally allow a second, larger-bond dispute while the first is undecided, instead of first-come only.

Possible now, owner's choice: raise the fixed dispute deposit for new markets with the existing owner setting. I
haven't called it.

## D10: proposal fee payments can be front-run by ID (Low)

Today: `ProposalFeeEscrow.submitProposalFee(proposalId)` stores the first payer for an ID. Someone watching pending
transactions can pay first for 10 USDC and block the real proposer's payment.

Change: key payments by `keccak256(abi.encode(msg.sender, proposalId))`, or have the backend sign
`(proposalId, payer)` and check that signature. Reviewers and reclaim then use the payer and ID together. The backend
reads payments by payer and ID.

## D11: the owner can cancel a market after closing time until it's closed (Low)

Today: `cancelMarket` works while the status is OPEN, which lasts until someone calls `closeMarket` after the closing
time. The bot closes markets within minutes, so the window is short.

Change: in `cancelMarket`, also require `block.timestamp < market.closeTime`. After that, a market can only end
through Verify or the existing 30-day safety refund.

## S1: gifted positions can stop an incoming validator from voting (Low, SolidityScan review 13 Dec 2026)

Today: `transferPosition` refuses current validators only. A seat replacement is announced 48 hours ahead
(`announceValidatorReplacement`), so the new wallet is public. Anyone holding a position can move a tiny part of it to
that wallet in open markets; once seated, Verify refuses that validator's vote there (`ValidatorHasPosition`). Four
seats remain and three matching votes are still needed. Related to D6.

Change: in `transferPosition`, also refuse `to` when it is a pending validator on Verify (`pendingValidator`), and
refuse `to == address(this)` or the exchange. Tests: transfer to a pending validator reverts; the vote still works
after seating.

Off-chain now (PR #572): while a seat change is pending, the bot checks the incoming wallet for positions in markets
that may still need votes and alerts the admin group.

## S2: dust transfers grow the payout list (Low, SolidityScan review 13 Dec 2026)

Today: each `transferPosition` to a new wallet adds a participant, however small (below the market's minimum stake).
Payout batches cost the bot more gas and the dust sweep waits for every listed wallet. The sender pays about the same
gas per wallet. Related to D9.

Change: a transfer that adds a new participant must move at least `marketMinimumStake[marketId]`, and must leave at
least that much behind unless the whole side moves. Tests: small transfer to a new wallet reverts; full exit and
transfers between existing participants still work.

## Not contract changes

- D8 (points scale with wallets): before points carry value, link wallets by funding source and require a minimum
  stake for points.
- D14 (self-referral) and D20 (admin Telegram group): the owner's to keep in place.
- D19 (rate limits behind Cloudflare): already supported by `CF_ORIGIN_SECRET` (see `.env.example`). It needs the
  Cloudflare Transform Rule that adds `X-Origin-Secret`, and the same value on the API service.
