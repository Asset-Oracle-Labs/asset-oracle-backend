# Telegram alerts

Workers post to **two Telegram groups for the team**, and only messages that need someone to act, plus the **team group**
and the **Asset Oracle main channel** for users. Alerts are **off until you add the bot token and a chat ID**. Without
them nothing is sent and nothing breaks.

| Setting | Group |
| --- | --- |
| `TELEGRAM_VALIDATORS_CHAT_ID` | Validators: active on-chain votes, vote reminders and disputes only |
| `TELEGRAM_ADMIN_CHAT_ID` | Admin: something the owner must do |
| `TELEGRAM_CHAT_ID` | Used for validators or admin when it has no chat ID of its own (a single-group setup) |
| `TELEGRAM_TEAM_CHAT_ID` | Team group (called the social group before 13 Dec 2026): the evening results recap. The old `TELEGRAM_SOCIAL_CHAT_ID` still works |
| `TELEGRAM_CHANNEL_CHAT_ID` | Asset Oracle main channel. Mainnet uses `-1004396188105` when this is empty; `off` turns the channel posts off. Testnet posts nothing there unless it is set (`-1004396188105`), and then only the top trending market; set it to `off` on testnet once mainnet is live |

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

**Asset Oracle main channel** (users). Each post is a picture card with a short caption and buttons to the website.
The channel shows its own name and photo, not the bot's. The bot must be an admin of the channel with permission to post.

| Post | When |
| --- | --- |
| 🔥 Top trending market | Daily from 08:00 Lagos (`SOCIAL_MOTD_HOUR_LAGOS`): the open market with the most stakes; a tie goes to the most staked in total. It replaced the market of the day on 22 Dec 2026. Nothing is posted on a day no open market has a stake |
| 🏆 This week's top predictors | After the owner approves last week's winners in Admin → Competition. Straight to the channel, never the team group. The card shows the top three on a podium, with each place's prize when the prizes are written per place ("1st 50 USDT, 2nd 30 USDT, 3rd 20 USDT") |

The daily "Today's biggest question" post (the top market with four more under it) was stopped for good on 19 Dec 2026;
`SOCIAL_MORNING_HOUR_LAGOS` is no longer read.

If a picture can't be made, the post goes out as text with the same buttons.

**Team group**

| Post | When |
| --- | --- |
| 📊 Today's results | Daily from 21:00 Lagos (`SOCIAL_RECAP_HOUR_LAGOS`), when markets settled that day |

Testnet (13 Dec 2026): no evening recap to the team group. With `TELEGRAM_CHANNEL_CHAT_ID`
set, it posts the top trending market to the main channel, marked 🧪 TESTNET, with buttons
that open the testnet site, and (since 28 Dec 2026) the weekly winners once the owner approves them
in Admin → Competition. Its bot must be an admin of the channel.

**Personal alerts** (people who tapped Connect Telegram) each have a bold headline, the market's question and a button:
market closed, won, lost, refund, a followed market closing soon, odds moved or settled, and a dispute for validators.
On testnet they start with 🧪 TESTNET; mainnet's have no network line.

**Validator chat rule:** a market appears only when there is an actionable on-chain Verify vote, an outstanding vote reminder, or a dispute requiring validator votes. Evidence collection failures and manual provider checks go to admin, not validators.

**Not sent** (nobody has to act): market published, closed, finalized or refundable; evidence approved by the bot; a job
working again; expired change requests closed; reclaimed fees; the bot starting after a deploy (removed on
December 13). The 30-minute stopped-bot alert was removed on
December 12, because the owner sometimes stops the mainnet bot on purpose.

Each alert is sent **once**. A small table, `notification_log`, remembers what was sent. If Telegram cannot be reached, the alert is retried on the next run. Times are shown in Lagos time.

## Set up

1. **Create the bot.** In Telegram open **@BotFather**, send `/newbot`, choose a name and a username ending in `bot`. BotFather replies with a token that looks like `123456789:AA...`. Keep it private. If it ever leaks, send `/revoke` to BotFather.
2. **Add the bot to your group.** In the group, tap Add member and search for the bot's username.
3. **Find the group's chat ID.** Send any message in the group. Then open this address in a browser, replacing `TOKEN` with your token: `https://api.telegram.org/botTOKEN/getUpdates`. Look for `"chat":{"id":-100...`. The number, including the minus sign, is the chat ID. If the result is empty, send another message in the group and reload.
4. **Test it.** Open `https://api.telegram.org/botTOKEN/sendMessage?chat_id=CHATID&text=test`. The word "test" should appear in the group.
5. **Add the settings to the bot service** (in the hosting provider's environment settings, never in Git):
   - `TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_USERNAME` (without the @), for this network's own bot
   - `TELEGRAM_ADMIN_CHAT_ID` and `TELEGRAM_VALIDATORS_CHAT_ID`
   - `TELEGRAM_CHAT_ID` set to the **admin** group (the fallback for any message without its own group)

   The backend web service needs `TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_USERNAME` too, so people can connect personal
   alerts from the site. Only the bot service sends messages and listens for Start / Stop.

The bot starts posting on its next run.

## One bot per network

Testnet and mainnet each have their own bot (13 Dec 2026). Each network's services hold only that network's token:

| Where | Testnet | Mainnet |
| --- | --- | --- |
| Render web service and bot service: `TELEGRAM_BOT_TOKEN` 🔒, `TELEGRAM_BOT_USERNAME` | testnet bot | mainnet bot |
| GitHub environment secrets `TELEGRAM_BOT_TOKEN` 🔒, `TELEGRAM_ADMIN_CHAT_ID` (backup-failure message; testnet also its daily posts) | `asset-oracle-testnet` | `asset-oracle-mainnet` |

- **Groups.** The chat IDs don't change if both bots post to the same groups: add the mainnet bot to each group
  (admin, validators, team) as a member. To give mainnet groups of its own, make the groups, add the mainnet bot and
  put their chat IDs in the mainnet settings. Keep the 🧪 TESTNET / 🟢 MAINNET line on while groups are shared.
- **Personal alerts (Connect Telegram).** Each link and the bot's message offset are stored per bot. After mainnet moves
  to its new bot, wallets connected to the old bot show Connect Telegram again and nothing is sent to them until they
  reconnect. Deploy this before changing the token, so links made earlier are recorded as the old bot's.
- **Personal alerts on testnet.** Testnet leaves them off. Now that it has its own bot, setting
  `TELEGRAM_PERSONAL_ALERTS_ENABLED=true` on testnet is safe if wanted.
- **Username.** The link on the site uses the username of the bot that owns the token, so a leftover
  `TELEGRAM_BOT_USERNAME` can't send people to the other network's bot.
- **Only one reader per bot.** Telegram lets one service read a bot's messages. Never set a webhook on either bot.

## Local development

For a local run, set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env`. Never commit them.
