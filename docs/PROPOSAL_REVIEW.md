# Proposal review: request changes, owner-only publish

## What reviewers can do with a proposal waiting for review

| Action | Who | What happens |
| --- | --- | --- |
| **Approve** | Owner, market makers | The proposal is approved. The lifecycle bot publishes it within about 10 minutes. A paid proposal's fee is released to the Treasury. |
| **Request changes** | Owner, market makers | The proposal goes back to the proposer with a written reason (10 to 500 characters). A paid proposal's fee **stays in escrow**. |
| **Reject** | Owner, market makers | Final. A paid proposal's fee is refunded. The reviewer can attach a reason. |
| **Publish to testnet** (manual) | **Owner only** | Backup for when the bot has not published an approved market. |

Only the manual **Publish to testnet** step is owner-only. This is enforced on the server (`ownerOnlyActionGuard`), not only by hiding buttons. The bot's automatic publishing is unaffected.

## The one-hour rule

After changes are requested the proposer has **60 minutes** to edit and resubmit (`PROPOSAL_CHANGES_WINDOW_MINUTES`, minimum 5, default 60; set the same value on the API service and in the lifecycle workflow if you change it).

- **Resubmitted in time:** the proposal returns to the review queue. A paid proposal needs no new payment.
- **Not resubmitted in time:** the proposal is closed on both sides. The proposer can no longer edit it (the server checks the time on every edit), and reviewers can no longer act on it as a normal pending proposal.
  - A **free** proposal (made by a market maker) is closed.
  - A **paid** proposal's fee is **refunded automatically** by the lifecycle bot, then the proposal is closed. The reviewer's reason is kept and a closing line is added.

The bot checks every 10 minutes, so the refund lands between 60 and 70 minutes after the request. The proposer cannot edit after the 60 minutes even before the bot runs.

## Switching on automatic refunds

Closing free proposals works with no setup. Automatic **refunds** need two things, because the refund is an on-chain action by the bot's wallet:

1. **Give the bot's wallet the reviewer role on the escrow contract.** From the owner wallet, call `setReviewer(botWalletAddress, true)` on the `ManualProposalFeeEscrow` contract. The bot's wallet is `AUTOMATION_WALLET_ADDRESS`. The bot only ever calls `rejectAndRefund`. Because the role can also approve a fee, treat the bot key like the other automation secrets.
2. **Tell the lifecycle workflow where the escrow is.** Add a GitHub variable `ASSET_ORACLE_TESTNET_PAID_SUBMISSION_ESCROW_ADDRESS` (the same address as on Render) and pass it in `testnet-market-lifecycle.yml`:

   ```yaml
             ASSET_ORACLE_TESTNET_PAID_SUBMISSION_ESCROW_ADDRESS: ${{ vars.ASSET_ORACLE_TESTNET_PAID_SUBMISSION_ESCROW_ADDRESS }}
   ```

Without these, an expired paid proposal stays in "changes requested" with editing blocked, the run log says it was not refunded automatically, and a reviewer can reject it from the dashboard, which refunds the fee.

## API

All routes need a verified wallet session.

- `POST /api/proposal-review/:id/request-changes` body `{ address, note }`. Owner or market maker.
- `POST /api/proposal-review/:id/note` body `{ address, note }`. Owner or market maker. Attaches a reason to a rejected proposal.
- `PUT /api/proposal-review/:id/resubmit` body `{ address, proposal }`. Only the wallet that submitted the proposal, only while changes are requested, only inside the window.

A reviewer's note is never included in the public market listing.
