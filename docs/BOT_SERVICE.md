# The bot service

Asset Oracle runs as **two services** from this repository, each with its own settings:

| Service | Starts | `BOT_ENABLED` | Holds bot keys? |
| --- | --- | --- | --- |
| Backend web service (the API) | `node dist/server.js` | `false` | No |
| Bot service (always on) | `node dist/workers/botSupervisor.js` (the `Dockerfile` does this) | `true` | Yes |

All bot work happens on the bot service and only there. **On testnet a missing `BOT_ENABLED` counts as on**, so the
web service must have `BOT_ENABLED=false`, or both services run every job (double transactions, double Telegram
alerts). On mainnet a missing `BOT_ENABLED` counts as off; the bot only starts once it is set to `true`.

Both services share one database. The bot service also serves a small health page on `PORT` (8080 by default), so a
free plan can be kept awake: set `BOT_KEEPALIVE_URL` on the backend web service to the bot service's public https
address, and the backend opens it every 10 minutes (Render puts a Free web service to sleep after 15 minutes with no
visits). Leave it empty when the bot runs on a paid plan.

## Jobs

| Job | Runs every | What it does | Interval setting (minimum) |
| --- | --- | --- | --- |
| lifecycle | 60 s | Publishes approved markets; closes, finalises, pays out and refunds them; Telegram alerts. Skips publishing while the contract is paused. | `BOT_LIFECYCLE_INTERVAL_SECONDS` (30) |
| resolution | 5 min | Reads results from the data providers and prepares validator recommendations. | `BOT_RESOLUTION_INTERVAL_SECONDS` (120) |
| evidence | 2 min | Collects evidence for markets that are closing. | `BOT_EVIDENCE_INTERVAL_SECONDS` (30) |
| telegram | 10 s | Reads Start / Stop messages so people can connect personal alerts. | `BOT_TELEGRAM_INTERVAL_SECONDS` (5) |
| verify | 2 min | Asset Oracle Verify partner questions. Does nothing unless `VERIFY_ENABLED=true`. | `BOT_VERIFY_INTERVAL_SECONDS` (30) |
| data | 5 min | Asset Oracle Data feeds. Does nothing unless `DATA_FEEDS_ENABLED=true`. | `BOT_DATA_INTERVAL_SECONDS` (60) |
| quick-rounds | 30 s, and 10 s before every 5-minute mark (the run gets ready, then waits until 2 s after it) | Records the price of each Quick Rounds asset at each 5-minute mark. The newest mark is read from the exchanges' trades about 2 s after it (the last trade before the mark, the same number as the 1-minute candle close), retried every second until every exchange has shown a trade after the mark or has been quiet for 5 s (Pi: Kraken, OKX and Bitget, 10 s); after 90 s the 1-minute candles are used as before. Assets are read side by side; transactions go out one at a time (timeout 180 s). While a mark's run is going, and in the 15 s before each mark, no other job starts a run (at most 45 s after the mark), so the small server's processor goes to settling the round. Does nothing unless the operator key and at least one address are set. | `BOT_QUICK_ROUNDS_INTERVAL_SECONDS` (15) |
| generator | 06:00–08:30 Lagos, every 30 min | Creates the day's market proposals. Each time has its own category (owner, 22 Dec 2026): 06:00 Crypto, 06:30 Economics, 07:00 RWA, 07:30 Weather and world events, 08:00 Sports, 08:30 Sports again for late-listed matches; `BOT_GENERATOR_CATEGORIES` (e.g. `06:00=Digital Assets,06:30=Economics`) overrides, and a time with no category takes the next in turn. Retry runs at 09:30, 11:00 and 13:00 (owner, 23 Dec 2026; `BOT_GENERATOR_RETRY_TIMES`, or `none`) try again only the markets that could not be made earlier that day, and run in full any category whose run did not finish; a category where everything worked makes no provider calls. On unless `MARKET_PROPOSAL_GENERATOR_ENABLED=false`. Every configured market opens (owner, 14 Dec 2026). Setting `MARKET_GENERATION_DAILY_PER_CATEGORY` to a number caps new **daily** markets per category (one question per asset, SHALOM and WNT first); sports, weekly, monthly, yearly and release markets are never capped. The old `MARKET_GENERATION_DAILY_PER_GROUP` quota needs `MARKET_GENERATION_DAILY_PER_GROUP_ENABLED=true` too. Paid-later sources stay off until listed in `MARKET_GENERATION_ENABLE_SOURCES` (tennis: `livetennisapi`). | `BOT_GENERATOR_TIMES`, `BOT_GENERATOR_CATEGORIES`, `BOT_GENERATOR_RETRY_TIMES` |

The lifecycle job also runs the **launch-ready checks** once an hour: every operating wallet's gas (bot, Quick Rounds
operator, validators; balance history) and markets still unsettled 24 hours after their result
was due.

**Monthly gas (owner, 19 Dec 2026; the only gas sent, 20 Dec 2026).** The top-up wallet
`0xb94185491c78e7331c5d53e9b0df74970b3c9b8a` sends gas to every operating wallet on every mainnet chain: the
bot, the Quick Rounds operator (Asset Chain only) and the Verify validators (`VERIFY_VALIDATOR_ADDRESSES` plus the seats
read from each chain's Verify). The owner wallet gets nothing on any chain. The service needs the top-up wallet's key as
`GAS_TOPUP_PRIVATE_KEY`; a key for any other wallet sends nothing (`GAS_TOPUP_WALLET_ADDRESS` names a different top-up
wallet). The admin group gets a card per chain listing who got gas, and a warning when the top-up wallet runs short.

On the 3rd of every month from 00:00 Lagos time, an amount per role. One send per wallet per chain per month; a missed
one goes out in a later hour the same day (the 3rd). Testnet gets no gas.

| Mainnet chain | Bot | Quick Rounds operator | Each validator |
| --- | --- | --- | --- |
| Asset Chain (42420) | 5 RWA | 3 RWA | 0.05 RWA |
| BNB Chain (56) | 0.02 BNB | none | 0.001 BNB |
| Base (8453) | 0.002 ETH | none | 0.0001 ETH |

`GAS_MONTHLY_AMOUNTS_JSON` changes a role's monthly amount (for example `{"56": {"bot": "0.03"}}`; `"0"` turns that
role off), with no cap. `GAS_WEEKLY_ENABLED=false` pauses the monthly gas. There are no weekly sends, refills, daily
shares, caps or low-gas warnings: the monthly gas above is the only gas sent. Fund the top-up wallet on each chain
separately: RWA on Asset Chain, BNB on BNB Chain, ETH on Base.

The lifecycle job sends the owner's daily summary at `OWNER_SUMMARY_HOUR_LAGOS` (21:00). The supervisor announces each start (mainnet) and warns when a job has
stopped running. Recovery steps: [RECOVERY_PLAN.md](RECOVERY_PLAN.md).

Do not make the resolution job faster: every run uses the free data-provider plans.

**Market volume standard (decided 2 Dec 2026):** testnet runs with `MARKET_GENERATION_DAILY_PER_GROUP=4` (at most 4
new markets per group per day, about 40, rotating). Mainnet leaves it unset, so every template generates (about 80 a
day).

On the bot service, the generator, evidence and resolution jobs are **on when their switch is not set**
(`MARKET_PROPOSAL_GENERATOR_ENABLED`, `MARKET_EVIDENCE_WORKER_ENABLED`, `MARKET_RESOLUTION_VERIFICATION_WORKER_ENABLED`).
Set one to `false` to stop that job.

## Settings the bot service needs

Set them in the hosting provider's environment settings, never in the repository. 🔒 = secret.

- Everything the web service has (`NETWORK`, `DATABASE_URL` 🔒, `ASSET_ORACLE_NEW_CONTRACT_VERIFIED=true`,
  `ASSET_ORACLE_MARKET_MANAGER_ADDRESS`, `ADMIN_WALLET_ADDRESS`, `AUTOMATION_WALLET_ADDRESS`,
  `VERIFY_VALIDATOR_ADDRESSES`, `TELEGRAM_BOT_TOKEN` 🔒 …), but with `BOT_ENABLED=true`.
- `AUTOMATION_PRIVATE_KEY` 🔒: the wallet that publishes and settles markets (it must have the creator roles on the
  market contract, and some RWA for gas).
- `QUICK_ROUNDS_OPERATOR_PRIVATE_KEY` 🔒: the Quick Rounds operator wallet (a separate wallet that only records
  prices; one wallet for every asset, about 288 transactions a day per asset, so about 1,150 a day for four).
- One Quick Rounds contract per asset; each one set switches that asset on. Each setting is its own Key / Value row on
  Render (the Key is the name, the Value only the address):

  | Key | Testnet value |
  | --- | --- |
  | `QUICK_ROUNDS_ADDRESS` (Bitcoin) | `0x5e54d2A7954f6C9bcA4cF6a22aEAb765A75b25Ef` |
  | `QUICK_ROUNDS_ETH_ADDRESS` | `0x3c69A78e214A06c17a7ef8c29edeF07b711C9b8c` |
  | `QUICK_ROUNDS_GOLD_ADDRESS` | `0x7d786a9E308012DfFA8500086f8F070170D18B2E` |
  | `QUICK_ROUNDS_SOL_ADDRESS` | `0x3CdDDDeDddAEBd8099838D7335daE66005A7129A` |
  | `QUICK_ROUNDS_BNB_ADDRESS` | `0x8E5D1C8b89f1e9f5eD61c788F1Dce2D4903b4b6f` |

  Removing `QUICK_ROUNDS_ADDRESS` switches Bitcoin off (this happened once on 5 Dec 2026 and its rounds were refunded).
- Telegram groups: `TELEGRAM_ADMIN_CHAT_ID`, `TELEGRAM_VALIDATORS_CHAT_ID`, and `TELEGRAM_CHAT_ID` set to the admin
  group (see [TELEGRAM_ALERTS.md](TELEGRAM_ALERTS.md)).
- Worker switches (unset = on): `MARKET_EVIDENCE_WORKER_ENABLED`, `MARKET_RESOLUTION_VERIFICATION_WORKER_ENABLED`,
  `MARKET_PROPOSAL_GENERATOR_ENABLED`.
- Data-provider keys (only needed for normal markets; Quick Rounds uses free Coinbase and Binance prices): see
  [MARKET_DATA_PROVIDERS.md](MARKET_DATA_PROVIDERS.md).

On mainnet with several chains, each chain's lifecycle job also needs its entry in `EVM_CHAIN_AUTOMATION_KEYS_JSON`
🔒 (valid JSON keyed by chain ID, each with `"contractVerified": true`). A chain whose entry is missing or wrong is left
out and reported (in the bot's log, on Health as a failed run of `lifecycle-<chain>`, and once in the admin Telegram
group); every other job keeps running. Before, one bad entry stopped the whole bot.

The web service must **not** have `AUTOMATION_PRIVATE_KEY` or `QUICK_ROUNDS_OPERATOR_PRIVATE_KEY`: nothing there uses
them, and every extra copy of a key is one more place it can leak.

## Database connections

The API, the bot supervisor and every bot job are separate processes, each with its own small connection pool, and all
of them share the database's connection limit. On Supabase that limit is the pooler's `pool_size` (15 clients on the
testnet project) in **session mode**. Keep `DATABASE_URL` on the session pooler (port 5432 on `pooler.supabase.com`):
the jobs hold session-level advisory locks for a whole run, and the transaction pooler (port 6543) can't keep them.

| Process | Most connections | Idle connection closed after | Setting |
| --- | --- | --- | --- |
| API (web service) | 5 | 10 s | `DB_POOL_MAX`, `DB_IDLE_TIMEOUT_MS` |
| Bot supervisor | 2 | 2 s | `BOT_SUPERVISOR_DB_POOL_MAX` |
| Each bot job | 3 (never below 2) | 1 s | `BOT_JOB_DB_POOL_MAX`, `BOT_JOB_DB_IDLE_TIMEOUT_MS` |

When the pooler is still full ("max clients reached"), a process waits and tries again for up to 15 seconds
(`DB_FULL_RETRY_MS`, `0` turns it off) instead of failing at once; only the connection step is retried, so no query runs
twice. The service's `DB_POOL_MAX` sizes only the API; the jobs always use `BOT_JOB_DB_POOL_MAX` (until 15 Dec 2026
every process allowed 10 and kept idle connections for 10 s, which filled the testnet pooler several times a day).

**Quick Rounds and a busy database.** The bot notes each price it is about to record, so its check never mistakes the
bot's own price for one sent outside it. The note is tried three times over about 4 seconds. If the database still
doesn't take it, the note is kept in a file on the server (`QUICK_ROUNDS_PENDING_FILE`, default in the system temp
folder), the price is held back, and the next run (about 30 seconds later) tries again. Once a boundary is 20 minutes
old the price is sent anyway, so rounds are not refunded over a database outage; the check reads the file too.
(Incident 15 Dec 2026: the note failed, the bot sent its BTC price anyway, and the next run reported the bot's own
transaction as the operator key being used outside the bot.)

## Quick Rounds safety limits

- The bot refuses a price more than **5%** away from the price 5 minutes earlier (a bad reading). The admins are
  told once; if no believable price arrives within 30 minutes, the contract refunds the rounds that need it.
- The contract enforces the same 5% limit, and a new operator wallet can only take over **48 hours** after the owner
  announces it (`announceOperator`, then anyone calls `applyOperatorChange`).
- Telegram (admin group only): a price missing for 15 minutes, a price refused, or the job failing. Normal rounds send
  nothing.

## Emergency stop

Set `BOT_ENABLED=false` on the bot service and save. Every job stops; no code change is needed. Claims and refunds on
the contracts keep working without the bot.
