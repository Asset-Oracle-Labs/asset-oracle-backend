# Always-on bot on Fly.io

The bot runs the three workers that GitHub Actions used to start on a schedule, but on time:

| Worker | Runs every | What it does |
| --- | --- | --- |
| lifecycle | 60 s | Publishes approved markets, settles and finalises them, sends Telegram alerts |
| resolution | 5 min | Reads fresh results and prepares validator recommendations |
| evidence | 15 min | Early evidence checks |

Change an interval with `BOT_LIFECYCLE_INTERVAL_SECONDS` (minimum 30), `BOT_RESOLUTION_INTERVAL_SECONDS`
(minimum 120) or `BOT_EVIDENCE_INTERVAL_SECONDS` (minimum 300). Do not go faster on the resolution worker:
every run calls the free data-provider plans.

The bot also runs the daily proposal generator at its Lagos times (`BOT_GENERATOR_TIMES`). The GitHub Actions
generator workflow has no schedule; use its Run workflow button only if the bot is down.

## Secrets the bot needs (set them on Fly.io, never in the repository)

Required: `DATABASE_URL`, `AUTOMATION_PRIVATE_KEY`, `ASSET_ORACLE_MARKET_MANAGER_ADDRESS`,
`ASSET_ORACLE_NEW_CONTRACT_VERIFIED`, `AUTOMATION_WALLET_ADDRESS`.

Alerts: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`.

Data providers: `COINGECKO_API_KEY`, `FOOTBALL_DATA_API_KEY`, `API_FOOTBALL_API_KEY` (also used for NBA),
`FRED_API_KEY`, `EXCHANGERATE_API_KEY`.

`ASSET_ORACLE_MARKET_MANAGER_ADDRESS`, `ASSET_ORACLE_NEW_CONTRACT_VERIFIED` and `AUTOMATION_WALLET_ADDRESS` are
repository *variables* on GitHub (Settings, Secrets and variables, Actions, Variables); copy their values.

## Set up

1. Install flyctl and sign in: `fly auth login` (or `fly auth signup`).
2. In the repository folder: `fly apps create <your-app-name>` and put that name in `fly.toml` (`app = "..."`).
3. Add the secrets. Put one `NAME=value` per line in a file outside the repository, then run
   `fly secrets import < that-file`, then delete the file.
4. Deploy: `fly deploy`.
5. Watch it: `fly logs`. You should see `[bot] lifecycle will run every 60s` and a `finished` line after each run.

## Switching over from GitHub Actions

When the logs look healthy and a market has been published by the Fly.io bot, turn the GitHub schedules off so
two runners do not compete. Set these repository variables to `false`: `ENABLE_TESTNET_AUTOMATION`,
`MARKET_RESOLUTION_VERIFICATION_WORKER_ENABLED`, `MARKET_EVIDENCE_WORKER_ENABLED`. Turn them back on to fall back.
The workers use database locks, so a short overlap is safe, but it is wasteful.

## Cost

One shared-cpu-1x machine with 512 MB running all day is a few dollars a month. Check Fly.io's pricing page.
