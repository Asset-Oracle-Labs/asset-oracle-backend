import { z } from "zod";
import { NETWORK } from "../config/network.js";
import { apiKeyOwner } from "../services/apiKeys.js";
import { CREDIT_PACKS, agentCreditsEnabled, creditBalance, formatMicro, freeCallsUsed, isCreditPack } from "../services/agentCredits.js";
import { apiDataFeeds, findApiDataFeed } from "../services/dataApiAccess.js";
import { DATA_FORMAT } from "../services/dataFeeds.js";
import { dataHistory } from "../services/dataFeedStore.js";
import { cachedLatestDataValues, publicFeed, publicReading } from "../services/dataFeedPublic.js";
import { ToolError, type McpTool } from "./protocol.js";
import { link } from "./actions.js";
import { TIER_MICRO, TOOL_TIERS, freePaidCallsPerDay, mcpPaymentsEnabled } from "./payments.js";

/**
 * Credits and Asset Oracle Data for agents. get_credits shows what the agent's calls cost and what is left;
 * prepare_buy_credits gives the person a link to buy a pack in their own wallet (the agent never pays). The data tools
 * read the same feeds as the developer API; feeds whose licence does not allow resale are left out on mainnet.
 */

function priceList() {
  const symbol = NETWORK.feeToken.symbol;
  const tiers = { light: [] as string[], standard: [] as string[], premium: [] as string[] };
  for (const [name, tier] of Object.entries(TOOL_TIERS)) if (tier !== "free") tiers[tier].push(name);
  return Object.fromEntries(Object.entries(tiers).map(([tier, tools]) => [tier, { price: `${formatMicro(TIER_MICRO[tier as keyof typeof tiers])} ${symbol}`, tools }]));
}

const getCredits: McpTool = {
  name: "get_credits",
  title: "Credits and prices",
  description: "What each Asset Oracle tool costs per call, how many free calls are left today, and the prepaid credit balance of the wallet behind the API key the agent connected with. Free.",
  input: z.object({}),
  readOnly: true,
  async run(_args, context) {
    const symbol = NETWORK.feeToken.symbol;
    const perDay = freePaidCallsPerDay();
    const apiKey = context.caller?.apiKey ?? null;
    const owner = apiKey ? await apiKeyOwner(apiKey) : null;
    if (apiKey && !owner) throw new ToolError(`That API key isn't valid or was revoked. Create one on ${context.siteUrl}/developers.`);
    const subject = owner ? `w:${owner.wallet}` : context.caller ? `ip:${context.caller.ip}` : null;
    const used = subject ? await freeCallsUsed(subject) : 0;
    return {
      paymentsOn: mcpPaymentsEnabled(),
      free: "get_platform_info, list_markets, get_market, get_wallet_positions, get_proposal_fee, get_referral_link, get_credits, list_data_feeds and every prepare_ tool.",
      prices: priceList(),
      freeCallsPerDay: perDay,
      freeCallsLeftToday: Math.max(0, perDay - used),
      key: owner
        ? { wallet: owner.wallet, plan: owner.plan.name, credits: `${formatMicro(await creditBalance(owner.wallet))} ${symbol}`, planCovers: owner.plan.name === "free" ? null : `Paid tools within the plan's ${owner.plan.dailyLimit.toLocaleString("en-US")} requests a day.` }
        : null,
      ...(owner ? {} : { note: `Connected without an API key: free calls are counted for this address and credits can't be used. Create a free key on ${context.siteUrl}/developers.` }),
      packs: CREDIT_PACKS.map((pack) => `${pack} ${symbol}`),
    };
  },
};

const prepareBuyCredits: McpTool = {
  name: "prepare_buy_credits",
  title: "Prepare a credit purchase",
  description: `A link to the Developers page with a credit pack chosen (${CREDIT_PACKS.join(", ")} ${NETWORK.feeToken.symbol}). The person signs in with their wallet, sends the pack to the Treasury and confirms; the credits go to that wallet and pay for its API key's paid calls. Sends nothing. Tell the person the amount before they open it.`,
  input: z.object({ pack: z.number().describe(`Whole ${NETWORK.feeToken.symbol}: one of ${CREDIT_PACKS.join(", ")}.`) }),
  readOnly: false,
  async run(args, context) {
    if (!agentCreditsEnabled()) throw new ToolError("Agent credits aren't on sale here yet.");
    const pack = Number(args.pack);
    if (!isCreditPack(pack)) throw new ToolError(`Choose a pack of ${CREDIT_PACKS.join(", ")} ${NETWORK.feeToken.symbol}.`);
    return {
      pack: `${pack} ${NETWORK.feeToken.symbol}`,
      network: NETWORK.label,
      chainId: NETWORK.chainId,
      signLink: link(context.siteUrl, "/developers", { credits: String(pack) }),
      costs: `${pack} ${NETWORK.feeToken.symbol} plus gas, from the person's wallet. Credits don't expire and aren't refunded.`,
      nextStep: "Give the person the signLink. They send the payment and confirm it on the page themselves; nothing has been sent.",
    };
  },
};

const listDataFeeds: McpTool = {
  name: "list_data_feeds",
  title: "List data feeds",
  description: "The Asset Oracle Data feeds: crypto and stablecoin prices, regional tokens, RWA, US releases and rates, African economies. Each has an ID for get_data_feed. Free.",
  input: z.object({ group: z.string().max(60).optional().describe("Only feeds in this group, e.g. \"Stablecoins\".") }),
  readOnly: true,
  async run(args) {
    const group = typeof args.group === "string" ? args.group.trim().toLowerCase() : "";
    const feeds = apiDataFeeds.filter((feed) => !group || feed.group.toLowerCase() === group);
    return {
      format: DATA_FORMAT,
      count: feeds.length,
      groups: [...new Set(apiDataFeeds.map((feed) => feed.group))],
      feeds: feeds.map((feed) => ({ id: feed.id, name: feed.name, group: feed.group, unit: feed.unit, provider: feed.sourceId })),
    };
  },
};

const HISTORY_DAYS_MAX = 30;
const getDataFeed: McpTool = {
  name: "get_data_feed",
  title: "Read a data feed",
  description: `A feed's latest value with its source, freshness and signature, and optionally its history (up to ${HISTORY_DAYS_MAX} days, 500 points). Paid per call.`,
  input: z.object({
    feedId: z.string().min(1).max(120).describe("A feed ID from list_data_feeds."),
    historyDays: z.number().int().min(0).max(HISTORY_DAYS_MAX).optional().describe("Days of history to add; 0 or left out for the latest value only."),
  }),
  readOnly: true,
  async run(args, context) {
    const feed = findApiDataFeed(String(args.feedId));
    if (!feed) throw new ToolError("Feed not found. list_data_feeds lists them.");
    const latest = await cachedLatestDataValues();
    const days = Number(args.historyDays ?? 0);
    const history = days > 0
      ? (await dataHistory(feed.id, new Date(context.now - days * 86_400_000), new Date(context.now), 500)).map(publicReading)
      : undefined;
    return { format: DATA_FORMAT, ...publicFeed(feed, latest.get(feed.id), context.now), ...(history ? { historyDays: days, history } : {}) };
  },
};

export const CREDIT_TOOLS: readonly McpTool[] = [getCredits, prepareBuyCredits];
export const DATA_TOOLS: readonly McpTool[] = [listDataFeeds, getDataFeed];
