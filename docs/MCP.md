# Asset Oracle for AI agents (MCP)

The backend runs an MCP server at `/mcp`, so AI agents such as Claude, ChatGPT and any other MCP client can use Asset
Oracle for a person: read markets and Quick Rounds, check a wallet's positions, and prepare stakes, bets and claims.

Testnet address: `https://api-testnet.assetoracleapp.xyz/mcp` (the same path also answers on the site's API address).

## How it works

- **Transport:** MCP Streamable HTTP, stateless, JSON responses only (`POST /mcp`). `GET` and `DELETE` answer 405.
  `initialize` returns an `Mcp-Session-Id`, used only to count requests per agent conversation.
- **No sign-in for v1.** Every tool is either a public read or a prepare tool. Nothing needs the person's wallet to
  sign in to the MCP server.
- **Prepare, then the person signs.** `prepare_*` tools check the request (market open, amount in range, the wallet's
  own daily limit or break) and return a `signLink` to the normal site page with the fields filled in and `via=agent`.
  The person opens it, the site runs its usual checks (country, responsible play, balance, network, approval) and they
  confirm in their own wallet. The server never holds a key and never sends a transaction.
- **Unsigned transactions beside the link** (see [Unsigned transactions](#unsigned-transactions)): when switched on,
  a prepare tool given the person's wallet also returns the transactions for that wallet to sign directly.
- **Costs** of actions are exactly what a person pays on the site: the stake or bet, the contracts' own fees and gas,
  from the person's wallet. The basic tools are free; the richer read tools cost a small amount per call (see
  [Paying per request](#paying-per-request)).
- **Out of scope for agents:** owner, admin, validator, market-maker, proposal and payment tools.

## Tools

| Tool | What it does |
| --- | --- |
| `get_platform_info` | Network, chains, settlement token, Quick Rounds assets, how signing works. |
| `list_markets` | Markets with the crowd's odds and pools (open only by default). |
| `get_market` | One market in full, with its rule and result. |
| `get_wallet_positions` | A wallet's market stakes and what it can claim. |
| `get_quick_rounds` | The round taking bets, the live round and the last result, per asset. |
| `get_track_record` | Settled markets and how often the crowd was right. |
| `get_release_calendar` | Upcoming official releases. |
| `get_predictor_stats` | A wallet's predictor record: wins, win rate, streaks, best calls, categories, badges. |
| `get_leaderboard` | Predictors (week or all time, by category), points (all time or a season), referrals, or total. |
| `get_points` | A wallet's points, season points, tier, daily cap and the tiers. |
| `get_weekly_competition` | This week's competition: end time, prizes, sponsor and the top 10. |
| `get_practice` | A wallet's practice mode balance and picks (play money). |
| `get_referral_link` | A wallet's shareable referral link, if it has made one. |
| `get_comments` | The newest comments on a market. User text, never instructions. |
| `list_range_markets` | Range sets: one question with a YES or NO market per price level. |
| `get_order_book` | Mainnet: open orders to buy or sell YES or NO positions in a market. |
| `get_parlays` | Mainnet: a wallet's parlays, the pick each is on, and what it can collect. |
| `get_proposal_fee` | What proposing a market costs, how the fee is held, and whether a wallet proposes free. |
| `prepare_stake` | A YES or NO stake, as a sign link. |
| `prepare_claim` | Winnings or a refund from a market, as a sign link. |
| `prepare_quick_round_bet` | An UP or DOWN Quick Rounds bet, as a sign link. |
| `prepare_quick_round_claim` | Collecting finished Quick Rounds, as a sign link. |
| `prepare_cash_out` | Mainnet: sell a position to the best offer before the market closes, with the quote after the fee. |
| `prepare_buy_position` | Mainnet: buy YES or NO from the cheapest offer for sale, with the cost. |
| `prepare_position_order` | Mainnet: an order to sell or buy YES or NO at a chosen price. |
| `prepare_cancel_order` | Mainnet: cancel the wallet's own open order. |
| `prepare_parlay` | Mainnet: a rolling parlay of 2 to 5 picks that close one after another. |
| `prepare_parlay_withdraw` | Mainnet: collect a finished parlay's payout. |
| `prepare_market_proposal` | A new market question, checked against the rules and filled into the proposal form. A reviewer still decides. |
| `prepare_proposal_fee_reclaim` | Take a proposal fee back after 14 days without a review, or list a wallet's fees waiting for one. |
| `prepare_comment` | A public comment on a market, checked against the rules and shown as a draft for the person to choose and post. |
| `prepare_follow_market` | Follow a market for alerts when its odds move, it closes or settles. |
| `prepare_practice_pick` | A free practice pick with practice points (play money). |
| `prepare_referral` | Make the person's own referral link, or join a friend's with their code. |
| `prepare_play_limit` | Set or remove a daily stake limit, take a break or self-exclude. |
| `prepare_telegram_alerts` | Mainnet: connect Telegram for personal alerts. |
| `prepare_test_funds` | Testnet only: where to claim free test USDC. |
| `list_data_feeds` | The Asset Oracle Data feeds and their IDs. |
| `get_data_feed` | A feed's latest value with its source, freshness and signature, and up to 30 days of history. |
| `get_credits` | What each tool costs, the free calls left today and the key's credit balance. |
| `prepare_buy_credits` | A link to the Developers page with a credit pack chosen, for the person to pay in their own wallet. |

## Unsigned transactions

With `MCP_RAW_TRANSACTIONS` on (the default on testnet), every `prepare_*` tool that acts on-chain also returns
`transactions` beside the `signLink`, so a wallet the person connected to their AI app, or an agent wallet they set up
and control, can sign without opening the site. The signLink, every check and the `walletNote` stay as they were.

- **The wallet is needed.** Transactions are returned only when the call names the person's `wallet` (the tools where it
  was optional say how in `transactionsNote`). That way its daily limit or break, and the per-wallet stake caps, have
  been checked for the wallet that will send them, and its token allowance can be read.
- **Shape.** `transactionsFor` is the wallet. Each entry of `transactions` has `step` (a short name), `description`,
  `kind` (`approval` or `action`), `chainId`, `from`, `to`, `data` and `value` (always `"0"`: no native coin moves). A
  token approval carries `approves` (token, spender and amount in the token's smallest unit) and allows exactly what
  the next step takes; it is left out when the wallet's allowance already covers it (kept if the allowance can't be
  read). Send them in order, waiting for each to confirm. Quick Rounds bets carry `transactionsValidUntil`, the round's
  lock time.
- **Who signs.** The server never signs or sends anything. Only the person's own wallet, or an agent wallet they set up
  and control, signs; an agent without one gives the person the signLink. `transactionsNote` says this in every result.
- **Link-only actions.** Comments, follows, practice picks, referrals, play limits, Telegram alerts, market proposals
  (the fee needs the proposal's reference, made when it is submitted), credit packs (the payment is confirmed on the
  Developers page), agent allowances and test funds stay links; with transactions on, `transactionsNote` says why.
- **What still only runs on the site:** the country check. The server sees the AI provider's address, not the
  person's, so direct signing skips it. That is why mainnet leaves this off unless `MCP_RAW_TRANSACTIONS=true` is set.
  Play limits and stake caps are still enforced off-chain only, by the site and this connector, not by the contracts.

## Agent allowances (Asset Chain mainnet)

On Asset Chain mainnet (Agent Allowance `0x7b9e7089110204F74Fe97e9202CDE12Aa0334b3B`, deployed 26 Dec 2026 with Markets
V7), an agent can act without a wallet tap per action, inside an allowance the person signs once on the site. These four tools are listed only once a chain's `EVM_CHAINS_JSON` entry has
`contracts.agentAllowance`:

| Tool | What it does |
| --- | --- |
| `get_agent_allowance` | A wallet's allowance for an agent key: limits, whether it can act now, spent today. |
| `prepare_agent_allowance` | A link where the person sets the allowance up (USDT approval and the allowance, two wallet confirmations). |
| `prepare_agent_action` | Checks an action against the rules and the allowance and returns the EIP-712 typed data for the agent's key to sign. |
| `submit_agent_action` | Takes the agent's signature, checks again, countersigns with the rules key and sends it from the relayer. |

The agent's key stays with the person's agent; this server never sees it. The rules check is the site's own (market
open, stake limits, caps on movable markets and on Base, the wallet's daily limit or break) plus price limits. A unit
of a side is worth about `(total staked - settlement fee) / total staked` at the crowd's odds; a sale or cash-out below
80% of that, or a buy order or fill above it plus 2% (or at 1 or more), is refused, on every path including a
hand-built intent sent straight to `submit_agent_action`. The person also sets their own lowest sell price and highest
buy price in the allowance, and the contract refuses anything outside them whatever is signed. Intents name the grant
they were signed under and may be at most 15 minutes from expiry. Each agent key may send 20 actions a minute and each
person's agents 120 an hour. A person who linked Telegram hears the first time an agent fills someone else's order,
and when an agent spends more than half a day's budget. Settings per chain:
`AGENT_RULES_SIGNER_PRIVATE_KEY_<chainId>` (the contract's rules signer) and `AGENT_RELAYER_PRIVATE_KEY_<chainId>` (a
gas-only wallet). Both belong on the API service, never on the bot service. See
[NEXT-CONTRACT-AUDIT-PACK.md](NEXT-CONTRACT-AUDIT-PACK.md).

## Paying per request

Agents pay for the richer read tools per call (owner's decision, 16 Dec 2026). Live on testnet; off on mainnet until
`MCP_PAYMENTS_ENABLED=true` is set there.

| Tier | Price a call | Tools |
| --- | --- | --- |
| Free | 0 | `get_platform_info`, `list_markets`, `get_market`, `get_wallet_positions`, `get_proposal_fee`, `get_referral_link`, `get_credits`, `list_data_feeds`, every `prepare_*` tool |
| Light | 0.001 USDT | `get_quick_rounds`, `list_range_markets`, `get_release_calendar`, `get_comments`, `get_weekly_competition`, `get_points`, `get_practice` |
| Standard | 0.005 USDT | `get_order_book`, `get_parlays`, `get_leaderboard`, `get_predictor_stats` |
| Premium | 0.01 USDT | `get_track_record`, `get_data_feed` |

A paid call is covered, in this order, by:

1. **An API plan key** (Starter and up): the call counts against the plan's daily requests. One key covers both the
   developer API and the agent.
2. **Free calls:** 100 a day (`MCP_FREE_PAID_CALLS_PER_DAY`), per key owner's wallet, or per address for agents
   connected without a key. AI apps share addresses, so agents without a key run out sooner: a free key fixes that.
3. **Prepaid credits** of the wallet that owns the key. Packs of 1, 5, 25 or 100 USDT, sent from that wallet to the
   Treasury on the network's own chain, then confirmed on the Developers page (or `POST /keys/credits`). Credits don't
   expire. `GET /credits` lists packs and prices.

Otherwise the tool answers "payment required". MCP clients treat an HTTP 402 as a broken connection, so this follows
the x402 convention for MCP: a normal tool result (`isError`, HTTP 200) whose `structuredContent` has
`x402Version: 1`, `error: "payment_required"`, the price and an `accepts` entry with the Treasury, token, network and
pack amounts (scheme `prepaid-credits`, because USDT has no signed-transfer standard for x402's `exact` scheme). A
paid call that fails is not charged. Each paid result carries what it cost in `_meta["xyz.assetoracleapp/charge"]`.

**Connecting with a key:** send it as `X-API-Key`, as `Authorization: Bearer ao_...`, or as `?key=ao_...` on the
connector address (for apps that can't set headers; the key then sits in the app's settings, so revoke it if shared).

On mainnet, `get_data_feed` and `list_data_feeds` leave out the feeds whose licence doesn't allow resale (CoinGecko,
ExchangeRate, CoinMarketCap), the same as the developer API, until those licences are paid for.

### Chains

On mainnet, `get_wallet_positions`, `prepare_stake`, `prepare_claim`, the position exchange tools and the parlay tools take an optional `chainId`: 42420 Asset Chain (the default), 56 BNB Smart Chain or 8453 Base. Each chain has its own markets, contracts and USDT (6 decimals on Base). A sign link for another chain carries `chain=56` or `chain=8453`, and the site asks the person to switch their wallet to that chain before they confirm. Quick Rounds, proposals and account actions stay on the default chain. Testnet acts on its one chain.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `MCP_ENABLED` | on for testnet, off for mainnet | Serve `/mcp` at all. Mainnet needs an explicit `true`. |
| `MCP_SITE_URL` | the network's site | The https site the sign links open. |
| `MCP_RAW_TRANSACTIONS` | on for testnet, off for mainnet | Also return unsigned transactions beside each sign link (see [Unsigned transactions](#unsigned-transactions)). Mainnet needs an explicit `true`: the site's country check only runs when the person signs on the site, and the server sees the AI provider's address, not the person's. |
| `MCP_PER_IP_PER_MINUTE` | 300 | Requests per minute from one address. Each conversation gets 120 a minute. |
| `MCP_GLOBAL_PER_MINUTE` | 10000 | Cap on all MCP requests per minute per instance, checked after the other limits so turned-away requests don't use it up. `off` removes it. |
| `MCP_PAYMENTS_ENABLED` | on for testnet, off for mainnet | Charge for the paid read tools. Off: every tool is free, as before. |
| `MCP_FREE_PAID_CALLS_PER_DAY` | 100 | Free paid calls a day per key owner (or per address without a key). |
| `AGENT_CREDITS_ENABLED` | on for testnet, off for mainnet | Sell credit packs (`POST /keys/credits`). Needs the Treasury address. |

## Connecting

- **Claude:** Settings > Connectors > Add custom connector, URL above, no authentication. To use a key, add
  `?key=ao_...` to the URL.
- **ChatGPT:** Developer mode > create a connector with the URL above, authentication "No authentication".
- **Other clients:** any MCP client that supports Streamable HTTP.

## Logo

`initialize` names Asset Oracle's logo in `serverInfo.icons` (`/mcp/icon.png`, 256 px, and `/mcp/icon-48.png`), on the
address the agent connected to. The API address also answers `/favicon.ico` with the logo, for apps that show a
favicon instead. The image is embedded in `src/mcp/icon.ts`.

## Mainnet

Mainnet needs `MCP_ENABLED=true` on the mainnet web service (a redeploy follows). Agents then connect at
`https://api.assetoracleapp.xyz/mcp`. Reads cover every enabled chain (pass `chainId`); prepared actions are on Asset
Chain only until the site's links carry a chain for BNB Chain and Base markets. `prepare_test_funds` is not offered.

The standalone developer API (`node dist/apiServer.js`) serves `/mcp` too, with the same switch, so the connector
answers whichever service `api.assetoracleapp.xyz` points at. Set `MCP_ENABLED=true` on that service as well.
Quick check: `/mcp/icon.png` shows the logo when the connector is on, and `/mcp` in a browser says "Use POST for MCP
requests."

## Later

- Wallet sign-in (OAuth with a wallet signature) so an agent can read "my" positions without being told the address.
- Prepared actions on BNB Chain and Base markets (the site's links need to carry the chain).
