# Telegram alerts

Workers can post to one Telegram group. Alerts are **off until you add two secrets**. Without them nothing is sent and nothing breaks.

## What gets posted

| Alert | When | Sent by |
| --- | --- | --- |
| 🗳️ Vote needed | The API recommendation for a closed market is ready | Resolution verification worker |
| ⏰ One hour left to vote | One hour before the validator deadline, if the market is still unresolved | Lifecycle worker |
| ⚠️ Market is now refundable | Validators missed the deadline | Lifecycle worker |
| ✅ Market finalized | The result is final and payouts start | Lifecycle worker |
| 📈 Market is live | An approved market was published | Lifecycle worker |
| 🚨 Publication failed | An approved market could not be published | Lifecycle worker (at most once an hour) |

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
