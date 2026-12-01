# Telegram alerts

Workers post to **two Telegram groups**, and only messages that need someone to act. Alerts are **off until you add the
bot token and a chat ID**. Without them nothing is sent and nothing breaks.

| Setting | Group |
| --- | --- |
| `TELEGRAM_VALIDATORS_CHAT_ID` | Validators: something to vote on or check |
| `TELEGRAM_ADMIN_CHAT_ID` | Admin: something the owner must do |
| `TELEGRAM_CHAT_ID` | Used for any group above that has no chat ID of its own (a single-group setup) |

## What gets posted

**Validators group**

| Alert | When |
| --- | --- |
| 🗳️ Vote table | The bot's recommendation for closed markets is ready |
| 🔎 Manual check | No provider result: validators research and vote by hand |
| ⏰ Votes still missing | Near the validator deadline |
| ⚖️ Dispute | A participant disputed a result; validators decide |
| 🛠 Evidence missing | The bot could not collect evidence (also sent to admin) |
| Asset Oracle Verify | A partner question is ready, needs a manual decision, or still needs votes |

**Admin group**

| Alert | When |
| --- | --- |
| 🛑 Backend crashed / bot job failing | The service restarted, or a job keeps failing |
| ⛽ Low gas | The bot wallet is running out of RWA |
| 🚨 Publication failed / could not close or finalize | A market is stuck |
| Approved market expired | An approved market closed before it could be published |
| Result differs from evidence | An on-chain result disagrees with the evidence |
| Approvals waiting | Generated markets, Regional creator proposals and release dates waiting for the owner |
| 🛠 Evidence missing | The bot could not collect evidence (also sent to validators) |

**Not sent** (nobody has to act): market published, closed, finalized or refundable; evidence approved by the bot; a job
working again; expired change requests closed; reclaimed fees; a Regional proposal rejected by the bot's check (the
creator sees the reason on his page).

Each alert is sent **once**. A small table, `notification_log`, remembers what was sent. If Telegram cannot be reached, the alert is retried on the next run. Times are shown in Lagos time.

## Set up

1. **Create the bot.** In Telegram open **@BotFather**, send `/newbot`, choose a name and a username ending in `bot`. BotFather replies with a token that looks like `123456789:AA...`. Keep it private. If it ever leaks, send `/revoke` to BotFather.
2. **Add the bot to your group.** In the group, tap Add member and search for the bot's username.
3. **Find the group's chat ID.** Send any message in the group. Then open this address in a browser, replacing `TOKEN` with your token: `https://api.telegram.org/botTOKEN/getUpdates`. Look for `"chat":{"id":-100...`. The number, including the minus sign, is the chat ID. If the result is empty, send another message in the group and reload.
4. **Test it.** Open `https://api.telegram.org/botTOKEN/sendMessage?chat_id=CHATID&text=test`. The word "test" should appear in the group.
5. **Add two secrets** to the GitHub Environment **asset-oracle-testnet** (Settings, Environments, asset-oracle-testnet, Environment secrets):
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_CHAT_ID`
6. **Pass them to the two workflows.** Add these two lines to the `env:` block of the final step in each file, with the same indentation as the lines above them:

   ```yaml
             TELEGRAM_BOT_TOKEN: ${{ secrets.TELEGRAM_BOT_TOKEN }}
             TELEGRAM_CHAT_ID: ${{ secrets.TELEGRAM_CHAT_ID }}
   ```

   - `.github/workflows/market-resolution-verification.yml`: after the `FRED_API_KEY` line.
   - `.github/workflows/testnet-market-lifecycle.yml`: in the step **Run testnet lifecycle worker** (the second job), after the `AUTOMATION_WALLET_ADDRESS` line.

The next scheduled run then starts posting.

## Local development

For a local run, set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env`. Never commit them.
