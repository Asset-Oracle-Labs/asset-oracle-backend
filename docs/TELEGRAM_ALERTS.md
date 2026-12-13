# Telegram alerts

Workers post to **two Telegram groups**, and only messages that need someone to act. Alerts are **off until you add the
bot token and a chat ID**. Without them nothing is sent and nothing breaks.

| Setting | Group |
| --- | --- |
| `TELEGRAM_VALIDATORS_CHAT_ID` | Validators: active on-chain votes, vote reminders and disputes only |
| `TELEGRAM_ADMIN_CHAT_ID` | Admin: something the owner must do |
| `TELEGRAM_CHAT_ID` | Used for any group above that has no chat ID of its own (a single-group setup) |

## What gets posted

**Validators group**

| Alert | When |
| --- | --- |
| 🗳️ Vote table | The bot's recommendation for closed markets is ready |
| ⏰ Votes still missing | Near the validator deadline |
| ⚖️ Dispute | A participant disputed a result; validators are alerted at once (48-hour target, reminder halfway) |
| 🪑 Validator seat change announced | The owner announced a new wallet for a Verify seat (also sent to admin) |
| Asset Oracle Verify | A partner question is ready, needs a manual decision, or still needs votes |

**Admin group**

| Alert | When |
| --- | --- |
| 🛑 Backend crashed / bot job failing or stopped | The service restarted, or a job keeps failing or has stopped |
| 🔄 Bot started (mainnet) | Normal after a deploy |
| ⛽ Low gas | The bot wallet is running out of RWA |
| 🚨 Publication failed / could not close or finalize | A market is stuck |
| Approved market expired | An approved market closed before it could be published |
| Result differs from evidence | An on-chain result disagrees with the evidence |
| Approvals waiting | Only what the bot can't approve itself: generated markets that failed a check, and proposals on a number a player could move ("Can be influenced") |
| Overdue dispute | Validators have not decided a dispute in time |
| 🪑 Validator seat change announced | Any seat-change announcement, so an unplanned one can be cancelled |
| Large stakes on movable markets | Stakes over the "Can be influenced" caps, which can only come straight through the contract |
| 🪑 Incoming validator holds a position | A wallet announced for a Verify seat holds a position in a market that may still need votes, so it can't vote there once seated (often a gifted position) |
| Unexpected fee creator | A market got a fee creator the bot didn't expect |
| Quick Rounds price not recorded | A Quick Rounds price was not recorded for a round |
| 🚩 / ✅ / 🆘 Support | The Support admin flagged a market, passed a proposal to you, or escalated a user problem |
| 🛠 Evidence follow-up | Provider evidence is missing or unusable; owner investigates in Admin |

**Validator chat rule:** a market appears only when there is an actionable on-chain Verify vote, an outstanding vote reminder, or a dispute requiring validator votes. Evidence collection failures and manual provider checks go to admin, not validators.

**Not sent** (nobody has to act): market published, closed, finalized or refundable; evidence approved by the bot; a job
working again; expired change requests closed; reclaimed fees. The 30-minute stopped-bot alert was removed on
December 12, because the owner sometimes stops the mainnet bot on purpose.

Each alert is sent **once**. A small table, `notification_log`, remembers what was sent. If Telegram cannot be reached, the alert is retried on the next run. Times are shown in Lagos time.

## Set up

1. **Create the bot.** In Telegram open **@BotFather**, send `/newbot`, choose a name and a username ending in `bot`. BotFather replies with a token that looks like `123456789:AA...`. Keep it private. If it ever leaks, send `/revoke` to BotFather.
2. **Add the bot to your group.** In the group, tap Add member and search for the bot's username.
3. **Find the group's chat ID.** Send any message in the group. Then open this address in a browser, replacing `TOKEN` with your token: `https://api.telegram.org/botTOKEN/getUpdates`. Look for `"chat":{"id":-100...`. The number, including the minus sign, is the chat ID. If the result is empty, send another message in the group and reload.
4. **Test it.** Open `https://api.telegram.org/botTOKEN/sendMessage?chat_id=CHATID&text=test`. The word "test" should appear in the group.
5. **Add the settings to the bot service** (in the hosting provider's environment settings, never in Git):
   - `TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_USERNAME` (without the @)
   - `TELEGRAM_ADMIN_CHAT_ID` and `TELEGRAM_VALIDATORS_CHAT_ID`
   - `TELEGRAM_CHAT_ID` set to the **admin** group (the fallback for any message without its own group)

   The backend web service needs `TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_USERNAME` too, so people can connect personal
   alerts from the site. Only the bot service sends messages and listens for Start / Stop.

The bot starts posting on its next run.

## Local development

For a local run, set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env`. Never commit them.
