import { z } from "zod";
import { formatUnits, getAddress, isAddress } from "viem";
import { NETWORK } from "../config/network.js";
import { database } from "../config/database.js";
import { createEvmPublicClient, getDefaultEvmChain, getEnabledEvmChains, getEvmChain, publicEvmChain } from "../config/chainRegistry.js";
import { currentManager } from "../services/crowdOdds.js";
import { getFeeTokenDecimals } from "../services/feeToken.js";
import { getPublishedMarketByOnchainId, getPublishedMarketByOnchainIdForChain, listPublishedMarkets, listPublishedMarketsForChain } from "../services/marketStore.js";
import { poolsFor, publicMarket } from "../services/publicMarkets.js";
import { configuredQuickAssets, QUICK_ASSETS, type QuickAsset } from "../services/quickRoundsPrice.js";
import { getTrackRecord } from "../services/trackRecord.js";
import { loadReleaseCalendar, mergeReleaseCalendars } from "../services/officialReleaseCalendar.js";
import { listApprovedReleaseEntries } from "../services/releaseCalendarStore.js";
import { listScheduledReleaseEntries } from "../services/releaseSchedules.js";
import { getPlaySettings, stakeAllowed, stakedToday } from "../services/responsiblePlay.js";
import { ToolError, type McpTool, type ToolContext } from "./protocol.js";
import {
  QUICK_BET_MAX, QUICK_BET_MIN, QUICK_ROUND_SECONDS, QUICK_ROUNDS_ABI, STAKE_MAX, STAKE_MIN, bettingRound, stakeTotalWithFee, claimLink, marketPageLink,
  parseTokenAmount, payoutTransactions, quickBetTransactions, quickClaimTransactions, quickRoundsLink, stakeLink,
  stakeTransactions, testFundsLink,
} from "./actions.js";

/**
 * The Asset Oracle tools an AI agent can use. Read tools need no wallet. Prepare tools never send anything: they
 * check the request and return a link to the normal Asset Oracle page with the fields filled in, which the person
 * opens and confirms in their own wallet. Owner, admin, market-maker and validator actions are deliberately absent.
 */

const MARKET_ABI = [
  { type: "function", name: "getMarket", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ name: "market", type: "tuple", components: [
    { name: "id", type: "uint256" }, { name: "creator", type: "address" }, { name: "marketType", type: "uint8" }, { name: "stablecoin", type: "uint8" },
    { name: "question", type: "string" }, { name: "resolutionRules", type: "string" }, { name: "evidenceSource", type: "string" },
    { name: "closeTime", type: "uint64" }, { name: "challengePeriod", type: "uint64" }, { name: "resolvedAt", type: "uint64" },
    { name: "totalYes", type: "uint256" }, { name: "totalNo", type: "uint256" }, { name: "totalStaked", type: "uint256" },
    { name: "outcome", type: "uint8" }, { name: "status", type: "uint8" }, { name: "evidenceHash", type: "bytes32" },
  ] }] },
  { type: "function", name: "positions", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }, { name: "user", type: "address" }],
    outputs: [{ name: "yes", type: "uint256" }, { name: "no", type: "uint256" }, { name: "claimed", type: "bool" }] },
] as const;

/**
 * Contract status numbers (Markets V5 and V6 share them). V5 and V6 never use DISPUTED or ARBITRATION: a market stays
 * CLOSED while Asset Oracle Verify decides its result, then becomes SETTLED (or REFUNDABLE / CANCELLED).
 */
const STATUS_NAMES = ["OPEN", "CLOSED", "DISPUTED", "SETTLED", "REFUNDABLE", "CANCELLED", "ARBITRATION"] as const;
const PAYABLE_STATUSES = [3, 4, 5];
const OUTCOME_NAMES = ["UNRESOLVED", "YES", "NO", "INVALID"] as const;
const QUICK_STATES = ["NONE", "BETTING", "LIVE", "WAITING_FOR_PRICE", "UP_WON", "DOWN_WON", "REFUND"] as const;

const marketIdSchema = z.string().regex(/^[1-9][0-9]{0,18}$/, "Use the market's number, such as 42.").describe("The market's number, as list_markets shows it.");
const walletSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Use a 0x wallet address.").describe("A wallet address (0x...). Public information only; no signature is needed.");
const amountSchema = z.string().max(24).describe("Amount in the settlement token, as a plain number such as \"10\" or \"2.5\".");
const chainIdSchema = z.number().int().positive().optional().describe("Chain ID. Leave out for the default chain.");

function token() {
  const decimals = getFeeTokenDecimals();
  if (decimals === null) throw new ToolError(`${NETWORK.feeToken.symbol} is not verified on ${NETWORK.label} yet, so amounts can't be prepared. Try again shortly.`);
  return { symbol: NETWORK.feeToken.symbol, address: NETWORK.feeToken.address, decimals };
}

function chainFor(chainId: number | undefined) {
  const chain = chainId === undefined ? getDefaultEvmChain() : getEvmChain(chainId);
  if (!chain) {
    const known = getEnabledEvmChains().map((item) => `${item.name} (${item.chainId})`).join(", ");
    throw new ToolError(`Chain ${chainId} isn't available here. Use one of: ${known}.`);
  }
  return chain;
}

/** Actions are prepared on the network's own chain only, for now (the site's links don't carry a chain yet). */
function actionChain(chainId: number | undefined) {
  const chain = chainFor(chainId);
  if (chain.chainId !== NETWORK.chainId) throw new ToolError(`Actions can be prepared on ${NETWORK.chainName} (${NETWORK.chainId}) only for now.`);
  const manager = currentManager(chain.chainId);
  if (!manager) throw new ToolError("The market contract isn't configured on this server.");
  return { chain, manager };
}

/**
 * Published markets on a chain. Mainnet keeps one publication list per chain; testnet has one chain and keeps its
 * markets on the proposals themselves (the per-chain list only accepts mainnet chains).
 */
async function marketsOn(chain: { chainId: number; environment: string }, limit: number, category?: string) {
  if (chain.environment === "mainnet") return listPublishedMarketsForChain({ chainId: chain.chainId, limit, ...(category ? { category } : {}) });
  if (chain.chainId !== NETWORK.chainId) return [];
  return listPublishedMarkets({ limit, ...(category ? { category } : {}) });
}

async function marketOn(chain: { chainId: number; environment: string }, marketId: string) {
  if (chain.environment === "mainnet") return getPublishedMarketByOnchainIdForChain({ chainId: chain.chainId, marketId });
  return chain.chainId === NETWORK.chainId ? getPublishedMarketByOnchainId(marketId) : undefined;
}

/** A chain as agents see it: the contracts that matter, including ones set by the older single-chain settings. */
function chainForAgents(chain: ReturnType<typeof getEnabledEvmChains>[number]) {
  const { deploymentBlocks: _blocks, ...rest } = publicEvmChain(chain);
  const manager = currentManager(chain.chainId);
  return { ...rest, contracts: { ...rest.contracts, ...(manager && !rest.contracts.marketManager ? { marketManager: manager } : {}) } };
}

function money(units: bigint, decimals: number): string {
  return formatUnits(units, decimals);
}

async function readMarket(chainId: number, manager: `0x${string}`, marketId: string) {
  try {
    return await createEvmPublicClient(chainId).readContract({ address: manager, abi: MARKET_ABI, functionName: "getMarket", args: [BigInt(marketId)] });
  } catch {
    throw new ToolError(`Market ${marketId} couldn't be read on-chain. Check the number with list_markets.`);
  }
}

/** Stops a stake a wallet's own daily limit or break forbids, without saying which (as the site does). */
async function checkPlaySettings(wallet: string, amount: number, decimals: number) {
  const settings = await getPlaySettings(wallet);
  if (settings.dailyLimit === null && settings.coolOffUntil === null && settings.excludedUntil === null) return;
  const check = stakeAllowed(settings, await stakedToday(wallet, decimals), amount);
  if (!check.ok) throw new ToolError("This wallet has a daily limit or a break in place, so this can't be prepared now. The wallet's owner can see the details under Portfolio, Responsible play.");
}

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

function signed(context: ToolContext, value: Record<string, unknown>, transactions: () => unknown) {
  return {
    ...value,
    ...(context.rawTransactions ? { transactions: transactions() } : {}),
    nextStep: "Give the person the signLink. It opens Asset Oracle with everything filled in, and they confirm in their own wallet. Nothing has been sent.",
  };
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
      summary: "Prediction markets with on-chain settlement. People stake on YES or NO; winners split the pool after a verified result. Quick Rounds are five-minute UP or DOWN rounds on an asset's price.",
      settlementToken: { symbol: NETWORK.feeToken.symbol, address: NETWORK.feeToken.address, decimals: fee },
      chains: getEnabledEvmChains().map(chainForAgents),
      actionsChainId: NETWORK.chainId,
      quickRounds: quickContracts().map((item) => ({ asset: item.asset, name: QUICK_ASSETS[item.asset as QuickAsset].name, contract: item.address })),
      quickRoundLimits: { minimum: QUICK_BET_MIN, maximum: QUICK_BET_MAX, roundSeconds: QUICK_ROUND_SECONDS },
      signing: "Prepare tools never send anything and never need a key. They return a signLink to the normal Asset Oracle page with the fields filled in. The person opens it, the site runs its usual checks, and they confirm in their own wallet. Costs are the same as for anyone: the stake, the contract's own fees and gas, paid from the person's wallet.",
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
      .map(({ row, pools: p }) => ({ ...publicMarket(row, p), status: p ? STATUS_NAMES[p.status] ?? String(p.status) : null, url: row.onchainMarketId ? marketPageLink(context.siteUrl, row.onchainMarketId) : null }));
    return { chainId: chain.chainId, token: NETWORK.feeToken.symbol, tokenDecimals: getFeeTokenDecimals(), count: markets.length, markets };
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
      tokenDecimals: getFeeTokenDecimals(),
      url: marketPageLink(context.siteUrl, marketId),
    };
  },
};

const getWalletPositions: McpTool = {
  name: "get_wallet_positions",
  title: "Wallet positions",
  description: "A wallet's stakes on Asset Oracle markets: YES and NO amounts, the market's status and result, and whether it can claim. Works from the public chain; no signature needed.",
  input: z.object({ wallet: walletSchema }),
  readOnly: true,
  async run(args, context) {
    const { chain, manager } = actionChain(undefined);
    const wallet = getAddress(String(args.wallet));
    const fee = token();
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
            canClaimOrRefund: payable, url: marketPageLink(context.siteUrl, id),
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
  input: z.object({ asset: z.string().max(8).optional().describe("BTC, ETH, GOLD, SOL or BNB. Leave out for all.") }),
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
  description: `Prepares a YES or NO stake on a market for the person to confirm in their own wallet. Minimum ${STAKE_MIN}; a 1% trading fee is added on top. Checks the market is open and the amount is allowed, then returns a signLink. Sends nothing.`,
  input: z.object({
    marketId: marketIdSchema,
    side: z.enum(["YES", "NO"]),
    amount: amountSchema,
    wallet: walletSchema.optional().describe("The person's wallet, if known. Used to check their own daily limit or break before they open the link."),
  }),
  readOnly: false,
  async run(args, context) {
    const { chain, manager } = actionChain(undefined);
    const fee = token();
    const marketId = String(args.marketId);
    const side = args.side as "YES" | "NO";
    const units = parseTokenAmount(String(args.amount), fee.decimals, STAKE_MIN, STAKE_MAX, fee.symbol);
    const listed = await marketOn(chain, marketId);
    if (!listed) throw new ToolError(`Market ${marketId} isn't listed. Use list_markets to find one.`);
    const market = await readMarket(chain.chainId, manager, marketId);
    if (Number(market.status) !== 0 || Number(market.closeTime) * 1000 <= context.now) throw new ToolError(`Market ${marketId} isn't taking stakes any more.`);
    if (Number(market.stablecoin) !== NETWORK.feeToken.stablecoinIndex) throw new ToolError(`Market ${marketId} settles in a different token and can't be prepared here.`);
    if (typeof args.wallet === "string") await checkPlaySettings(args.wallet, Number(formatUnits(units, fee.decimals)), fee.decimals);
    const amount = formatUnits(units, fee.decimals);
    const total = formatUnits(stakeTotalWithFee(units), fee.decimals);
    return signed(context, {
      action: "stake", chainId: chain.chainId, marketId, question: market.question, side, amount, token: fee.symbol,
      closesAt: new Date(Number(market.closeTime) * 1000).toISOString(),
      totalPaid: total,
      costs: `${total} ${fee.symbol} from the person's wallet (the ${amount} stake plus the 1% trading fee), plus gas. The site may ask for a token approval first. Winners get their stake back plus a share of the other side, less the settlement fee on the profit.`,
      signLink: stakeLink(context.siteUrl, marketId, side, amount),
    }, () => stakeTransactions({ chainId: chain.chainId, token: fee.address, manager, marketId, side, units }));
  },
};

const prepareClaim: McpTool = {
  name: "prepare_claim",
  title: "Prepare a claim",
  description: "Prepares claiming winnings, or a refund, from a market for the person to confirm in their own wallet. Checks the wallet has an unclaimed position the market can pay now. Sends nothing.",
  input: z.object({ marketId: marketIdSchema, wallet: walletSchema }),
  readOnly: false,
  async run(args, context) {
    const { chain, manager } = actionChain(undefined);
    const fee = token();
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
      signLink: claimLink(context.siteUrl, marketId),
    }, () => payoutTransactions({ chainId: chain.chainId, manager, marketId, finalizeFirst: false, refund }));
  },
};

const prepareQuickRoundBet: McpTool = {
  name: "prepare_quick_round_bet",
  title: "Prepare a Quick Rounds bet",
  description: `Prepares an UP or DOWN bet on a five-minute Quick Round for the person to confirm in their own wallet. The link always opens the round taking bets when the person opens it. ${QUICK_BET_MIN} to ${QUICK_BET_MAX} per bet. Sends nothing.`,
  input: z.object({
    asset: z.string().max(8).describe("BTC, ETH, GOLD, SOL or BNB."),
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
    }, () => quickBetTransactions({ chainId: NETWORK.chainId, token: fee.address, contract: contract.address, round, direction, units }));
  },
};

const prepareQuickRoundClaim: McpTool = {
  name: "prepare_quick_round_claim",
  title: "Prepare collecting Quick Rounds",
  description: "Prepares collecting finished Quick Rounds winnings and refunds. The link opens My bets, which lists everything the wallet can collect. Sends nothing.",
  input: z.object({
    asset: z.string().max(8).describe("BTC, ETH, GOLD, SOL or BNB."),
    rounds: z.array(z.number().int().positive()).max(50).optional().describe("Lock times (unix seconds) of rounds to collect, if known."),
  }),
  readOnly: false,
  async run(args, context) {
    const contract = quickContract(String(args.asset));
    const rounds = Array.isArray(args.rounds) ? (args.rounds as number[]) : [];
    return {
      action: "quick_round_claim", chainId: NETWORK.chainId, asset: contract.asset,
      costs: "Gas only. Winnings and refunds go straight to the person's wallet.",
      signLink: quickRoundsLink(context.siteUrl, contract.asset, undefined, undefined, "mine"),
      ...(context.rawTransactions && rounds.length > 0 ? { transactions: quickClaimTransactions({ chainId: NETWORK.chainId, contract: contract.address, rounds }) } : {}),
      nextStep: "Give the person the signLink. It opens My bets, where they collect in their own wallet. Nothing has been sent.",
    };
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

/** The tools offered on a network. Test funds exist on testnet only, so mainnet doesn't list that tool. */
export function mcpTools(network: string = NETWORK.name): readonly McpTool[] {
  return [
    getPlatformInfo, listMarkets, getMarket, getWalletPositions, getQuickRounds, getTrackRecordTool, getReleaseCalendar,
    prepareStake, prepareClaim, prepareQuickRoundBet, prepareQuickRoundClaim,
    ...(network === "testnet" ? [prepareTestFunds] : []),
  ];
}

export const MCP_TOOLS: readonly McpTool[] = mcpTools();
