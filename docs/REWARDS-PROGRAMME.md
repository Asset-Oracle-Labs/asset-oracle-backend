# Creator, ambassador and affiliate rewards

Agreed by the founder on 21 December 2026. Code: `src/services/rewardsRules.ts` (rules),
`src/services/rewardsProgramme.ts` (database), `src/services/rewardsPosting.ts` (posting to the pot),
`src/services/rewardsRunner.ts` (run by the points engine), routes in `src/routes/ambassadors.ts` and
`src/routes/rewards.ts`. Contracts: `contracts/contracts/AssetOracleRewardsPot.sol` and Markets V7.

## What is shared

Only the trading fee on stakes. The settlement fee, the 1% position exchange fee and the Quick Rounds fee are
never shared. On Markets V7 (Asset Chain mainnet since 26 Dec 2026) the trading fee is 2% and the default settlement fee is 5%.
When a market closes with both sides, its trading fee is released: 20% to the market's creator (if set), 40% to the
rewards pot, the rest to the treasury. Testnet (V5) and the V6 contracts on BNB Chain and Base (not open yet) are unchanged.

| Who | Share of their referrals' trading fee | Points |
| --- | --- | --- |
| Creator | 20% of the trading fee in markets they created (paid by the contract at release) | - |
| Ambassador, trial (30 days) | none (affiliate rules apply) | as affiliates |
| Ambassador, Bronze (15 real users last month) | 20% | as affiliates, plus approved content |
| Ambassador, Silver (40) | 30% | |
| Ambassador, Gold (100) | 40% | |
| Affiliate (every user with a code) | 10% for 6 months per referral, from mainnet launch (`REWARDS_AFFILIATE_START_AT`) | 20 per real user, 10 at the referral's 10th prediction |
| New user who joined with a code | - | 50 when they become a real user |

- **Real user:** 3 predictions on 3 different Lagos days after being referred, not flagged. Points for a real user
  are held 14 days; a flag in that time cancels them. Only stakes made after a referral became real earn a share.
- **One referrer per wallet, for good.** A second code answers "Already referred". No self-referral.
- **Levels:** a month's level comes from the real users brought in the month before (Lagos time). One missed month
  (under 15) keeps Bronze as a warning; two in a row end the place. A trial passes with 10 real users in 30 days.
- **Flags:** the shared-IP check and the owner's flag (admin page) remove a referral from points and earnings.
  Removal for abuse (funded wallets, device clusters) ends the place and wipes all the ambassador's points.
  Funding from the ambassador's own wallet is not detected automatically yet: the owner flags it from the admin page.
- **Content** earns points (1 to 100, chosen by the owner) only after approval. Never a fee share.

## Weekly earnings and the pot

Weeks start Monday 00:00 Lagos time; a week's id on the pot is that moment in Unix seconds. Two hours after a week
ends, the points engine calculates it for each chain: every market whose `TradingFeesReleased` event falls in the
week, every stake in it by a real, unflagged referral, and the referrer's share at the time of the stake. It stores
each earner's amount and Merkle proof (`rewards_weeks`, `rewards_earnings`) and recalculates hourly until posted, so a
late flag still removes a referral.

Posting is off until all of these are set:

| Setting | Meaning |
| --- | --- |
| `REWARDS_POSTING_ENABLED=true` | Switches posting on. |
| `contracts.rewardsPot` in `EVM_CHAINS_JSON` (or `REWARDS_POT_ADDRESS` for the default chain) | The pot on that chain. |
| `REWARDS_POSTER_PRIVATE_KEY_<chainId>` (or `REWARDS_POSTER_PRIVATE_KEY`) | The pot's poster wallet: posts weeks and returns leftovers, nothing else. |
| `REWARDS_AFFILIATE_START_AT` | Mainnet launch date for the affiliate 10% (unset: no affiliate share). |
| `REWARDS_START_AT` | First week to calculate (default: the last 4 weeks). |

When on, for each calculated week: move the pot's credit out of Markets (`withdrawFor`), post the root and total,
then return the part of the week's pot share that nobody earned to the treasury. The week is claimable 24 hours
later from the earner's own wallet (site: Ambassador dashboard, Claim). During those 24 hours the owner or guardian
can cancel the week on the pot; at any time they can freeze one wallet, giving a reason that the pot logs. A wallet
still frozen when a week's 180-day claim window ends loses that week's unclaimed share, which goes back to the pot.
The programme's terms should say this.

## API

| Route | Who | What |
| --- | --- | --- |
| `GET /api/ambassadors/application-questions` | public | The form's questions |
| `POST /api/ambassadors/apply/session` | wallet | Apply (`answers`) |
| `POST /api/ambassadors/me/session` | wallet | Application status and the ambassador dashboard |
| `POST /api/ambassadors/content/session` | ambassador | Send a post or video for review |
| `POST /api/ambassadors/admin/applications/session`, `.../decide/session` | owner | List, approve or decline |
| `POST /api/ambassadors/admin/content/session`, `.../decide/session` | owner | Review content (points 1 to 100) |
| `POST /api/ambassadors/admin/flag/session` | owner | Flag a referral |
| `POST /api/ambassadors/admin/remove-abuse/session` | owner | Remove for abuse, wipe points |
| `GET /api/rewards/claims/:address` | public | Weekly earnings, proofs for posted weeks |
| `GET /api/rewards/referral-leaderboard/monthly` | public | Real users brought this month |

The dashboard never shows a referral's stake amounts: only username, state (active, quiet 7+ days, waiting for first
predictions, flagged), last active date, prediction count and what they earned the ambassador this week.

## The pot watcher (AUD-M7)

`.github/workflows/rewards-pot-watcher.yml` runs every 30 minutes on GitHub, outside Render, and checks each week posted
to a pot during its 24-hour cancel window against the database (the stored root and total, and a root rebuilt from the
stored earners). A week that doesn't match is reported to the admin Telegram group every hour until it is cancelled.
Set up the `rewards-pot-watcher` environment with:

| Kind | Name | What |
| --- | --- | --- |
| Secret | `DATABASE_URL` | The database's external address, for a read-only user (`SELECT` on `rewards_weeks` and `rewards_earnings`). |
| Secret | `TELEGRAM_BOT_TOKEN` | The bot that posts admin alerts. |
| Variable | `TELEGRAM_ADMIN_CHAT_ID` | The admin group. |
| Variable | `NETWORK`, `EVM_CHAINS_JSON`, `REWARDS_POT_ADDRESS`, `ASSET_ORACLE_MARKET_MANAGER_ADDRESS`, `ASSET_ORACLE_NEW_CONTRACT_VERIFIED` | The same values as the mainnet backend, so it finds the pots. |
| Secret (optional) | `POT_WATCHER_GUARDIAN_PRIVATE_KEY` | Only if the pot's guardian is a key kept for the watcher: it then cancels a wrong week itself. |

Until `DATABASE_URL` is set, the workflow does nothing. The pot's poster key (`REWARDS_POSTER_PRIVATE_KEY_<chainId>`)
is its own key, never the bot wallet's.
