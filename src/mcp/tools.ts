import { z } from "zod";
import { formatUnits, getAddress, isAddress } from "viem";
import { NETWORK } from "../config/network.js";
import { database } from "../config/database.js";
import { createEvmPublicClient, getEnabledEvmChains } from "../config/chainRegistry.js";
import { getFeeTokenDecimals } from "../services/feeToken.js";
import { poolsFor, publicMarket } from "../services/publicMarkets.js";
import { influenceRoom, marketInfluence } from "../services/influenceableMarkets.js";
import { bridgedUsdtNote, chainStakeCaps, isBridgedUsdtChain } from "../services/bridgedStablecoin.js";
import { configuredQuickAssets, QUICK_ASSET_LIST, QUICK_ASSETS, type QuickAsset } from "../services/quickRoundsPrice.js";
import { getTrackRecord } from "../services/trackRecord.js";
import { loadReleaseCalendar, mergeReleaseCalendars } from "../services/officialReleaseCalendar.js";
import { listApprovedReleaseEntries } from "../services/releaseCalendarStore.js";
import { listScheduledReleaseEntries } from "../services/releaseSchedules.js";
import { ToolError, type McpTool } from "./protocol.js";
import { readTradingFeeBps } from "./tradingFee.js";
import {
  QUICK_BET_MAX, QUICK_BET_MIN, QUICK_ROUND_SECONDS, QUICK_ROUNDS_ABI, STAKE_MAX, STAKE_MIN, bettingRound, stakeTotalWithFee, feePercent, claimLink, marketPageLink,
  parseTokenAmount, payoutTransactions, quickBetTransactions, quickClaimTransactions, quickRoundsLink, stakeLink,
  stakeTransactions, testFundsLink,
} from "./actions.js";
import {
  MARKET_ABI, OUTCOME_NAMES, PAYABLE_STATUSES, QUICK_STATES, STATUS_NAMES, actionChain, actionChainAllowed, actionChainIdSchema, actionToken, amountSchema, chainFor, chainForAgents, chainIdSchema,
  checkPlaySettings, marketIdSchema, marketOn, marketsOn, money, readMarket, signed, switchNote, token, tokenDecimalsOn, walletSchema,
} from "./common.js";
import { MORE_READ_TOOLS } from "./readTools.js";
import { TRADE_TOOLS } from "./tradeTools.js";
import { PROPOSAL_TOOLS } from "./proposalTools.js";
import { ACCOUNT_TOOLS } from "./accountTools.js";
import { ALLOWANCE_TOOLS } from "./allowanceTools.js";
import { CREDIT_TOOLS, DATA_TOOLS } from "./creditTools.js";
import { WALLET_APP_NAMES, withWalletLink } from "./walletLinks.js";

/**
 * The Asset Oracle tools an AI agent can use. Read tools need no wallet. Prepare tools never send anything: they
 * check the request and return a link to the normal Asset Oracle page with the fields filled in, which the person
 * opens and confirms in their own wallet. Owner, admin, market-maker and validator actions are deliberately absent.
 */

function quickContracts() {
  return configuredQuickAssets().filter((item) => isAddress(item.address)).map((item) => ({ ...item, address: getAddress(item.address) }));
}

function quickContract(asset: string) {
  const wanted = asset.trim().toUpperCase();
  const found = quickContracts().find((item) => item.asset === wanted);
  if (!found) {
    const live = quickContracts().map((item) => item.asset).join(", ") || "none";
    throw new ToolError(`Quick Rounds aren't running for ${asset} here. Assets running: ${live}.`);
  }
  return found;
}

const getPlatformInfo: McpTool = {
  name: "get_platform_info",
  title: "About Asset Oracle",
  description: "What Asset Oracle is on this server: the network, chains and contracts, the settlement token, which Quick Rounds assets run, and how actions are signed. Call this first.",
  input: z.object({}),
  readOnly: true,
  async run(_args, context) {
    const fee = getFeeTokenDecimals();
    return {
      name: "Asset Oracle",
      network: NETWORK.name,
      label: NETWORK.label,
      site: context.siteUrl,
      summary: `Prediction markets with on-chain settlement. People stake on YES or NO; winners split the pool once the validators' result is final (Quick Rounds: from the prices Asset Oracle's bot records). ${NETWORK.name !== "mainnet" ? "The contracts were independently reviewed on 21 Dec 2026 (no new critical or high issues found); that review's fixes are live on Asset Chain mainnet, while this testnet keeps its earlier contracts." : "The contracts were independently reviewed on 21 Dec 2026 (no new critical or high issues found); that review's fixes, and a fix for a known dispute-timeout issue, are in the contracts that went live on Asset Chain on 26 Dec 2026, which were reviewed again before deployment and are owned by a 48-hour owner timelock."} Play limits and stake caps apply on Asset Oracle's site and this connector only. Quick Rounds are five-minute UP or DOWN rounds on an asset's price.`,
      settlementToken: { symbol: NETWORK.feeToken.symbol, address: NETWORK.feeToken.address, decimals: fee },
      chains: getEnabledEvmChains().map(chainForAgents),
      actionsChainId: NETWORK.chainId,
      actionChainIds: getEnabledEvmChains().filter((chain) => actionChainAllowed(chain, NETWORK)).map((chain) => chain.chainId),
      chainsNote: "Stakes, claims, trades and parlays can be prepared on any chain in actionChainIds: pass its chainId. Leave it out for actionsChainId. Quick Rounds, proposals and account actions use actionsChainId.",
      quickRounds: quickContracts().map((item) => ({ asset: item.asset, name: QUICK_ASSETS[item.asset as QuickAsset].name, contract: item.address })),
      quickRoundLimits: { minimum: QUICK_BET_MIN, maximum: QUICK_BET_MAX, roundSeconds: QUICK_ROUND_SECONDS },
      signing: "Prepare tools never send anything and never need a key. They return a signLink to the normal Asset Oracle page with the fields filled in. The person opens it, the site runs its usual checks, and they confirm in their own wallet. Costs are the same as for anyone: the stake, the contract's own fees and gas, paid from the person's wallet.",
      unsignedTransactions: context.rawTransactions
        ? "On. Prepare tools that act on-chain also return transactions beside the signLink when given the person's wallet: each has chainId, from, to, data and value (always 0), in order, with any token approval first (left out when the wallet's allowance already covers it). They are unsigned: only the person's own wallet, or an agent wallet they set up and control, signs them. This server never sends anything."
        : "Off on this server: use the signLink.",
      walletApps: { supported: WALLET_APP_NAMES, note: "Every prepare_ tool takes walletApp. Ask the person which wallet they use before the first link, then pass it on every prepare_ call: the signLink then opens Asset Oracle inside that wallet's own browser. Another wallet, or none, gets the normal page link." },
      ...(NETWORK.name === "testnet" ? { testFunds: { note: "Test USDC is free on testnet.", link: testFundsLink(context.siteUrl) } } : {}),
    };
  },
};

const listMarkets: McpTool = {
  name: "list_markets",
  title: "List markets",
  description: "Markets on Asset Oracle, newest first, with the crowd's odds (probabilityYes), pool sizes in the token's smallest unit, close time and a link. By default only markets still taking stakes.",
  input: z.object({
    status: z.enum(["open", "all"]).optional().describe("open (default): still taking stakes. all: include closed and settled."),
    category: z.string().max(40).optional().describe("Filter by category, such as Crypto, Sports or Economics."),
    limit: z.number().int().min(1).max(50).optional().describe("How many to return (1 to 50, default 20)."),
    chainId: chainIdSchema,
  }),
  readOnly: true,
  async run(args, context) {
    const chain = chainFor(args.chainId as number | undefined);
    const limit = (args.limit as number | undefined) ?? 20;
    const openOnly = (args.status ?? "open") === "open";
    const category = typeof args.category === "string" ? args.category.trim().toLowerCase() : "";
    const rows = await marketsOn(chain, openOnly ? Math.min(150, limit * 3) : limit, category || undefined);
    const pools = await poolsFor(rows);
    const markets = rows
      .map((row, index) => ({ row, pools: pools[index] }))
      .filter(({ row, pools: p }) => !openOnly || (p?.status === 0 && new Date(row.closesAt).getTime() > context.now))
      .slice(0, limit)
      .map(({ row, pools: p }) => ({ ...publicMarket(row, p), status: p ? STATUS_NAMES[p.status] ?? String(p.status) : null, url: row.onchainMarketId ? marketPageLink(context.siteUrl, row.onchainMarketId, chain.chainId) : null }));
    return { chainId: chain.chainId, token: NETWORK.feeToken.symbol, tokenDecimals: tokenDecimalsOn(chain), count: markets.length, markets };
  },
};

const getMarket: McpTool = {
  name: "get_market",
  title: "Get a market",
  description: "One market in full: question, rules, close time, the crowd's odds, pools, status and the result once settled, with a link.",
  input: z.object({ marketId: marketIdSchema, chainId: chainIdSchema }),
  readOnly: true,
  async run(args, context) {
    const chain = chainFor(args.chainId as number | undefined);
    const marketId = String(args.marketId);
    const market = await marketOn(chain, marketId);
    if (!market) throw new ToolError(`Market ${marketId} isn't listed on ${chain.name}. Use list_markets to find one.`);
    const [pools] = await poolsFor([market]);
    return {
      chainId: chain.chainId,
      ...publicMarket(market, pools),
      status: pools ? STATUS_NAMES[pools.status] ?? String(pools.status) : null,
      resolutionRule: market.resolutionRule ?? null,
      token: NETWORK.feeToken.symbol,
      tokenDecimals: tokenDecimalsOn(chain),
      url: marketPageLink(context.siteUrl, marketId, chain.chainId),
    };
  },
};

const getWalletPositions: McpTool = {
  name: "get_wallet_positions",
  title: "Wallet positions",
  description: "A wallet's stakes on Asset Oracle markets: YES and NO amounts, the market's status and result, and whether it can claim. Works from the public chain; no signature needed.",
  input: z.object({ wallet: walletSchema, chainId: actionChainIdSchema }),
  readOnly: true,
  async run(args, context) {
    const { chain, manager } = actionChain(args.chainId as number | undefined);
    const wallet = getAddress(String(args.wallet));
    const fee = actionToken(chain);
    // Markets this wallet staked in, from the on-chain event index when it is on; otherwise the newest listed markets.
    let ids: string[] = [];
    try {
      const indexed = await database.query<{ market_id: string }>(
        `SELECT DISTINCT market_id::text AS market_id FROM onchain_stats_events
          WHERE chain_id = $1 AND manager_address = $2 AND wallet_address = $3 AND event_name = 'Staked'
          ORDER BY market_id DESC LIMIT 60`,
        [chain.chainId, manager.toLowerCase(), wallet.toLowerCase()],
      );
      ids = indexed.rows.map((row) => row.market_id);
    } catch { /* index not available */ }
    const fromIndex = ids.length > 0;
    if (!fromIndex) {
      const listed = await marketsOn(chain, 60);
      ids = listed.map((row) => row.onchainMarketId).filter((id): id is string => Boolean(id));
    }
    const client = createEvmPublicClient(chain.chainId);
    const positions: Array<Record<string, unknown>> = [];
    for (let start = 0; start < ids.length; start += 6) {
      const batch = await Promise.all(ids.slice(start, start + 6).map(async (id) => {
        try {
          const [position, market] = await Promise.all([
            client.readContract({ address: manager, abi: MARKET_ABI, functionName: "positions", args: [BigInt(id), wallet] }),
            client.readContract({ address: manager, abi: MARKET_ABI, functionName: "getMarket", args: [BigInt(id)] }),
          ]);
          const [yes, no, claimed] = position;
          if (yes === 0n && no === 0n) return null;
          const status = Number(market.status);
          const payable = !claimed && PAYABLE_STATUSES.includes(status);
          return {
            marketId: id, question: market.question,
            yes: money(yes, fee.decimals), no: money(no, fee.decimals), claimed,
            status: STATUS_NAMES[status] ?? String(status), result: OUTCOME_NAMES[Number(market.outcome)] ?? String(market.outcome),
            canClaimOrRefund: payable, url: marketPageLink(context.siteUrl, id, chain.chainId),
          };
        } catch {
          return null;
        }
      }));
      for (const item of batch) if (item) positions.push(item);
    }
    return {
      wallet, chainId: chain.chainId, token: fee.symbol, count: positions.length, positions,
      ...(fromIndex ? {} : { note: "Read from the newest 60 listed markets; older markets may not be included." }),
      quickRounds: "Quick Rounds bets are listed on the Quick Rounds page under My bets.",
    };
  },
};

const getQuickRounds: McpTool = {
  name: "get_quick_rounds",
  title: "Quick Rounds now",
  description: "For each Quick Rounds asset: the round taking bets now (its lock time and UP and DOWN pools), the live round's start price, and the last finished round's result. Prices have 8 decimals.",
  input: z.object({ asset: z.string().max(8).optional().describe(`${QUICK_ASSET_LIST}. Leave out for all.`) }),
  readOnly: true,
  async run(args, context) {
    const fee = token();
    const contracts = typeof args.asset === "string" ? [quickContract(args.asset)] : quickContracts();
    const client = createEvmPublicClient(NETWORK.chainId);
    const betting = bettingRound(context.now);
    const describe = (round: number, data: readonly [bigint, bigint, bigint, bigint, number, bigint, number, number]) => ({
      round, locksAt: new Date(round * 1000).toISOString(),
      upPool: money(data[0], fee.decimals), downPool: money(data[1], fee.decimals), feeBps: Number(data[2]),
      startPrice: data[3] > 0n ? formatUnits(data[3], 8) : null, endPrice: data[5] > 0n ? formatUnits(data[5], 8) : null,
      state: QUICK_STATES[data[7]] ?? String(data[7]),
    });
    const assets = await Promise.all(contracts.map(async (item) => {
      try {
        const [open, live, last] = await Promise.all([betting, betting - QUICK_ROUND_SECONDS, betting - 2 * QUICK_ROUND_SECONDS].map((round) =>
          client.readContract({ address: item.address, abi: QUICK_ROUNDS_ABI, functionName: "getRound", args: [BigInt(round)] })));
        return {
          asset: item.asset, name: QUICK_ASSETS[item.asset as QuickAsset].name,
          takingBets: { ...describe(betting, open), secondsLeft: Math.max(0, betting - Math.floor(context.now / 1000)) },
          live: describe(betting - QUICK_ROUND_SECONDS, live),
          lastFinished: describe(betting - 2 * QUICK_ROUND_SECONDS, last),
          url: quickRoundsLink(context.siteUrl, item.asset).replace(/[?&]via=agent/, ""),
        };
      } catch {
        return { asset: item.asset, error: "Couldn't read this asset's rounds just now." };
      }
    }));
    return { token: fee.symbol, minimumBet: QUICK_BET_MIN, maximumBet: QUICK_BET_MAX, assets };
  },
};

const getTrackRecordTool: McpTool = {
  name: "get_track_record",
  title: "Track record",
  description: "Settled markets and how often the crowd's favourite was right, by category, with validator votes and disputes. Returns the newest 50 markets in the filter.",
  input: z.object({
    category: z.string().max(40).optional(),
    month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe("A month such as 2026-12."),
    disputedOnly: z.boolean().optional(),
  }),
  readOnly: true,
  async run(args) {
    const record = await getTrackRecord({
      category: args.category as string | undefined, month: args.month as string | undefined, disputedOnly: args.disputedOnly === true,
    });
    return { summary: record.summary, index: record.index, count: record.markets.length, markets: record.markets.slice(0, 50) };
  },
};

const getReleaseCalendar: McpTool = {
  name: "get_release_calendar",
  title: "Release calendar",
  description: "Upcoming official releases (central-bank decisions, inflation figures and similar) that Asset Oracle makes markets on.",
  input: z.object({ days: z.number().int().min(1).max(366).optional().describe("How far ahead to look (default 30).") }),
  readOnly: true,
  async run(args, context) {
    const days = (args.days as number | undefined) ?? 30;
    let entries = loadReleaseCalendar();
    try { entries = mergeReleaseCalendars(entries, await listApprovedReleaseEntries(), await listScheduledReleaseEntries()); } catch { /* the file alone */ }
    const releases = entries
      .filter((entry) => entry.at >= context.now && entry.at <= context.now + days * 86_400_000)
      .map((entry) => ({ event: entry.event, at: new Date(entry.at).toISOString(), period: entry.period, source: entry.source }));
    return { days, count: releases.length, releases };
  },
};

const prepareStake: McpTool = {
  name: "prepare_stake",
  title: "Prepare a stake",
  description: `Prepares a YES or NO stake on a market for the person to confirm in their own wallet. Minimum ${STAKE_MIN}; the market's trading fee (2% on Asset Chain mainnet, 1% on testnet) is added on top. Checks the market is open and the amount is allowed, then returns a signLink. Sends nothing.`,
  input: z.object({
    marketId: marketIdSchema,
    side: z.enum(["YES", "NO"]),
    amount: amountSchema,
    wallet: walletSchema.optional().describe("The person's wallet, if known. Used to check their own daily limit or break before they open the link."),
    chainId: actionChainIdSchema,
  }),
  readOnly: false,
  async run(args, context) {
    const { chain, manager } = actionChain(args.chainId as number | undefined);
    const fee = actionToken(chain);
    const marketId = String(args.marketId);
    const side = args.side as "YES" | "NO";
    const units = parseTokenAmount(String(args.amount), fee.decimals, STAKE_MIN, STAKE_MAX, fee.symbol);
    const listed = await marketOn(chain, marketId);
    if (!listed) throw new ToolError(`Market ${marketId} isn't listed on ${chain.name}. Use list_markets to find one.`);
    const market = await readMarket(chain.chainId, manager, marketId);
    if (Number(market.status) !== 0 || Number(market.closeTime) * 1000 <= context.now) throw new ToolError(`Market ${marketId} isn't taking stakes any more.`);
    if (Number(market.stablecoin) !== NETWORK.feeToken.stablecoinIndex) throw new ToolError(`Market ${marketId} settles in a different token and can't be prepared here.`);
    if (typeof args.wallet === "string") await checkPlaySettings(args.wallet, Number(formatUnits(units, fee.decimals)), fee.decimals);
    // Deep audit D1: on a market whose number a player can move, stakes stay under the market's caps.
    // Full audit N6: on Base (bridged USDT), stakes stay under the Base caps for now.
    const influence = marketInfluence(listed.resolutionRule);
    const chainCaps = chainStakeCaps(chain.chainId);
    if (influence || chainCaps) {
      let walletStaked = 0n;
      if (typeof args.wallet === "string" && isAddress(args.wallet)) {
        const [yes, no] = await createEvmPublicClient(chain.chainId).readContract({
          address: manager, abi: MARKET_ABI, functionName: "positions", args: [BigInt(marketId), getAddress(args.wallet)],
        });
        walletStaked = yes + no;
      }
      const stakeUnits = Number(formatUnits(units, fee.decimals));
      const walletTokens = Number(formatUnits(walletStaked, fee.decimals));
      const marketTokens = Number(formatUnits(market.totalStaked, fee.decimals));
      if (influence) {
        const room = influenceRoom(influence, walletTokens, marketTokens);
        if (stakeUnits > room) {
          throw new ToolError(room <= 0
            ? `Market ${marketId} is full on Asset Oracle. ${influence.note} So Asset Oracle's site and this connector let each wallet stake at most ${influence.maxStakePerWallet} ${fee.symbol} and the whole market at most ${influence.maxPool} ${fee.symbol}. The contract doesn't enforce this yet.`
            : `On market ${marketId} this stake can be at most ${room} ${fee.symbol}. ${influence.note} So Asset Oracle's site and this connector let each wallet stake at most ${influence.maxStakePerWallet} ${fee.symbol} and the whole market at most ${influence.maxPool} ${fee.symbol}. The contract doesn't enforce this yet.`);
        }
      }
      if (chainCaps) {
        const room = influenceRoom(chainCaps, walletTokens, marketTokens);
        if (stakeUnits > room) {
          throw new ToolError(room <= 0
            ? `Market ${marketId} on ${chain.name} is full for now. ${bridgedUsdtNote(fee.symbol)}`
            : `On market ${marketId} this stake can be at most ${room} ${fee.symbol} for now. ${bridgedUsdtNote(fee.symbol)}`);
        }
      }
    }
    const amount = formatUnits(units, fee.decimals);
    // Markets V7 (Asset Chain mainnet) charges 2%, V5 and V6 1%: the contract's own fee, so the approval is never short.
    const feeBps = await readTradingFeeBps(chain.chainId, manager);
    const total = formatUnits(stakeTotalWithFee(units, feeBps), fee.decimals);
    return signed(context, {
      action: "stake", chainId: chain.chainId, marketId, question: market.question, side, amount, token: fee.symbol,
      closesAt: new Date(Number(market.closeTime) * 1000).toISOString(),
      totalPaid: total,
      costs: `${total} ${fee.symbol} from the person's wallet (the ${amount} stake plus the ${feePercent(feeBps)} trading fee), plus gas. The site may ask for a token approval first. Winners get their stake back plus a share of the other side, less the settlement fee on the profit.`,
      signLink: stakeLink(context.siteUrl, marketId, side, amount, chain.chainId),
      ...(isBridgedUsdtChain(chain.chainId) ? { tokenNote: bridgedUsdtNote(fee.symbol) } : {}),
      ...switchNote(chain),
    }, () => stakeTransactions({ chainId: chain.chainId, token: fee.address, manager, marketId, side, units, feeBps }), typeof args.wallet === "string" ? args.wallet : null);
  },
};

const prepareClaim: McpTool = {
  name: "prepare_claim",
  title: "Prepare a claim",
  description: "Prepares claiming winnings, or a refund, from a market for the person to confirm in their own wallet. Checks the wallet has an unclaimed position the market can pay now. Sends nothing.",
  input: z.object({ marketId: marketIdSchema, wallet: walletSchema, chainId: actionChainIdSchema }),
  readOnly: false,
  async run(args, context) {
    const { chain, manager } = actionChain(args.chainId as number | undefined);
    const fee = actionToken(chain);
    const marketId = String(args.marketId);
    const wallet = getAddress(String(args.wallet));
    const client = createEvmPublicClient(chain.chainId);
    const [market, position] = await Promise.all([
      readMarket(chain.chainId, manager, marketId),
      client.readContract({ address: manager, abi: MARKET_ABI, functionName: "positions", args: [BigInt(marketId), wallet] }),
    ]);
    const [yes, no, claimed] = position;
    if (yes === 0n && no === 0n) throw new ToolError(`This wallet has no stake on market ${marketId}.`);
    if (claimed) throw new ToolError(`This wallet has already claimed from market ${marketId}.`);
    const status = Number(market.status);
    if (!PAYABLE_STATUSES.includes(status)) {
      throw new ToolError(status === 0 || status === 1
        ? `Market ${marketId} has no final result yet, so nothing can be claimed. Its result is settled once it is verified.`
        : `Market ${marketId} can't pay out yet (status ${STATUS_NAMES[status] ?? status}).`);
    }
    const refund = status === 4 || status === 5;
    return signed(context, {
      action: refund ? "refund" : "claim", chainId: chain.chainId, marketId, question: market.question,
      position: { yes: money(yes, fee.decimals), no: money(no, fee.decimals), token: fee.symbol },
      result: OUTCOME_NAMES[Number(market.outcome)] ?? String(market.outcome),
      costs: "Gas only. Anything owed goes straight to the person's wallet.",
      signLink: claimLink(context.siteUrl, marketId, chain.chainId),
      ...switchNote(chain),
    }, () => payoutTransactions({ chainId: chain.chainId, manager, marketId, finalizeFirst: false, refund }), wallet);
  },
};

const prepareQuickRoundBet: McpTool = {
  name: "prepare_quick_round_bet",
  title: "Prepare a Quick Rounds bet",
  description: `Prepares an UP or DOWN bet on a five-minute Quick Round for the person to confirm in their own wallet. The link always opens the round taking bets when the person opens it. ${QUICK_BET_MIN} to ${QUICK_BET_MAX} per bet. Sends nothing.`,
  input: z.object({
    asset: z.string().max(8).describe(`${QUICK_ASSET_LIST}.`),
    direction: z.enum(["UP", "DOWN"]),
    amount: amountSchema,
    wallet: walletSchema.optional().describe("The person's wallet, if known. Used to check their own daily limit or break."),
  }),
  readOnly: false,
  async run(args, context) {
    const fee = token();
    const contract = quickContract(String(args.asset));
    const direction = args.direction as "UP" | "DOWN";
    const units = parseTokenAmount(String(args.amount), fee.decimals, QUICK_BET_MIN, QUICK_BET_MAX, fee.symbol);
    if (typeof args.wallet === "string") await checkPlaySettings(args.wallet, Number(formatUnits(units, fee.decimals)), fee.decimals);
    const round = bettingRound(context.now);
    const amount = formatUnits(units, fee.decimals);
    return signed(context, {
      action: "quick_round_bet", chainId: NETWORK.chainId, asset: contract.asset, direction, amount, token: fee.symbol,
      roundTakingBetsNow: { locksAt: new Date(round * 1000).toISOString(), secondsLeft: Math.max(0, round - Math.floor(context.now / 1000)) },
      costs: `${amount} ${fee.symbol} from the person's wallet, plus gas. Winners share the round's pool after its fee.`,
      signLink: quickRoundsLink(context.siteUrl, contract.asset, direction, amount),
    }, () => quickBetTransactions({ chainId: NETWORK.chainId, token: fee.address, contract: contract.address, round, direction, units }),
    typeof args.wallet === "string" ? args.wallet : null, { validUntil: round });
  },
};

const prepareQuickRoundClaim: McpTool = {
  name: "prepare_quick_round_claim",
  title: "Prepare collecting Quick Rounds",
  description: "Prepares collecting finished Quick Rounds winnings and refunds. The link opens My bets, which lists everything the wallet can collect. Sends nothing.",
  input: z.object({
    asset: z.string().max(8).describe(`${QUICK_ASSET_LIST}.`),
    rounds: z.array(z.number().int().positive()).max(50).optional().describe("Lock times (unix seconds) of rounds to collect, if known."),
    wallet: walletSchema.optional().describe("The person's wallet, if known. With rounds, unsigned transactions are prepared for it when they are switched on."),
  }),
  readOnly: false,
  async run(args, context) {
    const contract = quickContract(String(args.asset));
    const rounds = Array.isArray(args.rounds) ? (args.rounds as number[]) : [];
    const value = {
      action: "quick_round_claim", chainId: NETWORK.chainId, asset: contract.asset,
      costs: "Gas only. Winnings and refunds go straight to the person's wallet.",
      signLink: quickRoundsLink(context.siteUrl, contract.asset, undefined, undefined, "mine"),
    };
    const nextStep = "Give the person the signLink. It opens My bets, where they collect in their own wallet. Nothing has been sent.";
    if (context.rawTransactions && rounds.length === 0) {
      return { ...value, transactionsNote: "Unsigned transactions need the rounds to collect: call this tool again with rounds (their lock times) and wallet.", nextStep };
    }
    const result = await signed(context, value, () => quickClaimTransactions({ chainId: NETWORK.chainId, contract: contract.address, rounds }),
      typeof args.wallet === "string" ? args.wallet : null);
    return "transactions" in result ? result : { ...result, nextStep };
  },
};

const prepareTestFunds: McpTool = {
  name: "prepare_test_funds",
  title: "Get test USDC",
  description: "Testnet only: a link where the person claims free test USDC to try Asset Oracle. Sends nothing.",
  input: z.object({}),
  readOnly: false,
  async run(_args, context) {
    if (NETWORK.name !== "testnet") throw new ToolError("Test funds exist on testnet only.");
    return {
      action: "test_funds", chainId: NETWORK.chainId, token: NETWORK.feeToken.symbol,
      costs: "Free. Gas uses testnet RWA.",
      signLink: testFundsLink(context.siteUrl),
      nextStep: "Give the person the signLink. They claim the test USDC there with their own wallet.",
    };
  },
};

export const walletAppSchema = z.string().max(40).optional()
  .describe(`The wallet app the person uses, such as ${WALLET_APP_NAMES.join(", ")}. Ask them before the first link in a conversation, then pass the same answer on every later prepare_ call. With a supported wallet the signLink opens Asset Oracle inside that wallet's own browser; with another wallet, or none given, it opens the normal page.`);

/** Why a prepare tool has no unsigned transaction to return, said when unsigned transactions are switched on. */
const LINK_ONLY = "This action has no transaction to sign: it is done on the page after the person signs in, which costs nothing. Use the signLink.";
export const LINK_ONLY_REASONS: Readonly<Record<string, string>> = {
  prepare_market_proposal: "There's no transaction to prepare yet: the proposal is submitted on the page first, and that gives it the reference the fee payment needs. Use the signLink.",
  prepare_buy_credits: "This stays a link: the payment has to be confirmed on the Developers page with the person's wallet sign-in for the credits to count. Use the signLink.",
  prepare_agent_allowance: "This stays a link: the person sets every limit on the page and pairs the agent key there before confirming. Use the signLink.",
  prepare_test_funds: "This stays a link: the person claims the test funds on the page. Use the signLink.",
};

/**
 * Pure: a prepare tool's result with, when unsigned transactions are switched on, a transactionsNote saying why a
 * link-only action has none. Results that already carry transactions or a note are returned as they were.
 */
export function withLinkOnlyNote(name: string, result: Record<string, unknown>, rawTransactions: boolean): Record<string, unknown> {
  if (!rawTransactions || typeof result.signLink !== "string" || "transactions" in result || "transactionsNote" in result) return result;
  return { ...result, transactionsNote: LINK_ONLY_REASONS[name] ?? LINK_ONLY };
}

/**
 * Pure: a prepare tool that also takes the person's wallet app and returns a link that opens inside it. The tool
 * itself never sees walletApp, so its checks and its page link are exactly as before.
 */
export function withWalletApp(tool: McpTool): McpTool {
  return {
    ...tool,
    input: tool.input.extend({ walletApp: walletAppSchema }),
    async run(args, context) {
      const { walletApp, ...rest } = args;
      const result = withLinkOnlyNote(tool.name, await tool.run(rest, context), context.rawTransactions);
      return withWalletLink(result, typeof walletApp === "string" ? walletApp : undefined);
    },
  };
}

/** The tools offered on a network. Test funds exist on testnet only, so mainnet doesn't list that tool. */
export function mcpTools(network: string = NETWORK.name): readonly McpTool[] {
  return baseTools(network).map((tool) => (tool.name.startsWith("prepare_") ? withWalletApp(tool) : tool));
}

function baseTools(network: string): readonly McpTool[] {
  return [
    getPlatformInfo, listMarkets, getMarket, getWalletPositions, getQuickRounds, getTrackRecordTool, getReleaseCalendar,
    ...MORE_READ_TOOLS,
    ...DATA_TOOLS,
    ...CREDIT_TOOLS,
    prepareStake, prepareClaim, prepareQuickRoundBet, prepareQuickRoundClaim,
    ...TRADE_TOOLS,
    ...PROPOSAL_TOOLS,
    ...ACCOUNT_TOOLS,
    // Next contract version: listed only once an agent-allowance contract is set for some chain.
    ...(getEnabledEvmChains().some((chain) => (chain.contracts as Record<string, string | undefined>).agentAllowance) ? ALLOWANCE_TOOLS : []),
    ...(network === "testnet" ? [prepareTestFunds] : []),
  ];
}

export const MCP_TOOLS: readonly McpTool[] = mcpTools();
