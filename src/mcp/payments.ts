import { NETWORK, type NetworkName } from "../config/network.js";
import { apiKeyOwner, useApiKey } from "../services/apiKeys.js";
import { isPaidPlan } from "../services/apiPlans.js";
import {
  CREDIT_PACKS, formatMicro, logPaidCall, packAtomic, refundCredits, returnFreeCall, spendCredits, useFreeCall,
} from "../services/agentCredits.js";
import { getPaidSubmissionConfig } from "../services/paidSubmissionConfig.js";
import { getFeeTokenDecimals } from "../services/feeToken.js";
import type { ChargeDecision, McpTool } from "./protocol.js";

/**
 * Pay-per-request for AI agents (owner, 16 Dec 2026). The basic tools stay free: market lists, a market, a wallet's
 * positions and every prepare_ tool, because those bring people to the site. The richer read tools have a small price
 * per call, taken in this order:
 *  1. an API key on a paid plan (Starter and up): the call counts against that plan's daily requests, nothing more to pay;
 *  2. a free daily allowance of paid calls (MCP_FREE_PAID_CALLS_PER_DAY, default 100), per key owner, or per address
 *     for agents without a key;
 *  3. the key owner's prepaid credits;
 *  4. otherwise the tool returns "payment required" with how to pay.
 *
 * MCP clients treat an HTTP 402 as a broken connection, so the payment-required answer follows the x402 convention for
 * MCP: a normal tool result (isError, HTTP 200) whose structuredContent carries x402Version, error "payment_required"
 * and the accepted way to pay. Credits are bought up front (USDT has no signed-transfer standard that x402's "exact"
 * scheme needs), so the scheme is "prepaid-credits".
 *
 * Env: MCP_PAYMENTS_ENABLED (default on for testnet, off for mainnet), MCP_FREE_PAID_CALLS_PER_DAY.
 */

export type PriceTier = "free" | "light" | "standard" | "premium";

/** Millionths of a token per call. 1,000 = 0.001 USDT. */
export const TIER_MICRO: Record<PriceTier, bigint> = { free: 0n, light: 1_000n, standard: 5_000n, premium: 10_000n };

/**
 * The price tier of every read-only tool. prepare_ tools (not read-only) are always free. A read-only tool missing
 * here is charged as standard (a test makes sure none is missing).
 */
export const TOOL_TIERS: Record<string, PriceTier> = {
  get_platform_info: "free",
  list_markets: "free",
  get_market: "free",
  get_wallet_positions: "free",
  get_proposal_fee: "free",
  get_referral_link: "free",
  get_credits: "free",
  list_data_feeds: "free",
  get_quick_rounds: "light",
  list_range_markets: "light",
  get_release_calendar: "light",
  get_comments: "light",
  get_weekly_competition: "light",
  get_points: "light",
  get_practice: "light",
  get_order_book: "standard",
  get_parlays: "standard",
  get_leaderboard: "standard",
  get_predictor_stats: "standard",
  get_track_record: "premium",
  get_data_feed: "premium",
};

export function toolTier(tool: Pick<McpTool, "name" | "readOnly">): PriceTier {
  if (!tool.readOnly) return "free";
  return TOOL_TIERS[tool.name] ?? "standard";
}

export function toolPriceMicro(tool: Pick<McpTool, "name" | "readOnly">): bigint {
  return TIER_MICRO[toolTier(tool)];
}

export function mcpPaymentsEnabled(env: NodeJS.ProcessEnv = process.env, network: NetworkName = NETWORK.name): boolean {
  const value = env.MCP_PAYMENTS_ENABLED?.trim().toLowerCase();
  if (value === "true") return true;
  if (value === "false") return false;
  return network === "testnet";
}

export function freePaidCallsPerDay(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MCP_FREE_PAID_CALLS_PER_DAY?.trim();
  if (raw === undefined || raw === "") return 100;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : 100;
}

/** Who is calling: the API key the agent sent (if any) and its address. */
export type Caller = { apiKey: string | null; ip: string };

const API_KEY_IN_BEARER = /^Bearer\s+(ao_[A-Za-z0-9_-]{20,64})$/i;

/** The API key from X-API-Key, an "Authorization: Bearer ao_..." header, or ?key= on the connector's address. */
export function apiKeyFrom(input: { header(name: string): string | undefined; query?: unknown }): string | null {
  const direct = input.header("x-api-key")?.trim();
  if (direct) return direct;
  const bearer = input.header("authorization")?.trim().match(API_KEY_IN_BEARER);
  if (bearer) return bearer[1];
  const query = input.query as Record<string, unknown> | undefined;
  const fromQuery = typeof query?.key === "string" ? query.key.trim() : "";
  return fromQuery || null;
}

/** Everything the charger reads or writes, so tests can replace it. */
export type ChargerDeps = {
  enabled: boolean;
  freePerDay: number;
  siteUrl: string;
  owner: typeof apiKeyOwner;
  usePlan: typeof useApiKey;
  useFree: typeof useFreeCall;
  returnFree: typeof returnFreeCall;
  spend: typeof spendCredits;
  refund: typeof refundCredits;
  log: typeof logPaidCall;
  payment: () => { treasury: string | null; decimals: number | null };
};

export function defaultChargerDeps(siteUrl: string, env: NodeJS.ProcessEnv = process.env): ChargerDeps {
  return {
    enabled: mcpPaymentsEnabled(env),
    freePerDay: freePaidCallsPerDay(env),
    siteUrl,
    owner: apiKeyOwner,
    usePlan: useApiKey,
    useFree: useFreeCall,
    returnFree: returnFreeCall,
    spend: spendCredits,
    refund: refundCredits,
    log: logPaidCall,
    payment: () => ({ treasury: getPaidSubmissionConfig(env).treasuryAddress ?? null, decimals: getFeeTokenDecimals() }),
  };
}

const META_KEY = "xyz.assetoracleapp/charge";

/** The "payment required" tool result, in the x402 shape MCP clients and agents look for. */
export function paymentRequired(input: {
  tool: string; priceMicro: bigint; hasKey: boolean; freePerDay: number; siteUrl: string;
  treasury: string | null; decimals: number | null;
}) {
  const symbol = NETWORK.feeToken.symbol;
  const price = formatMicro(input.priceMicro);
  const developers = `${input.siteUrl}/developers`;
  const steps = [
    ...(input.hasKey ? [] : [`Create a free API key on ${developers} (sign in with your wallet), and connect the agent with it: header X-API-Key, "Authorization: Bearer <key>", or ?key=<key> on the connector address.`]),
    `Send one credit pack (${CREDIT_PACKS.join(", ")} ${symbol}) from the key's wallet to the Treasury on ${NETWORK.label} (chain ${NETWORK.chainId}), then confirm the payment on ${developers} or with POST /keys/credits. prepare_buy_credits gives the person a link that does this.`,
    "Or use an API plan from Starter up: its key covers this tool within the plan's daily requests.",
  ];
  const text = [
    `${input.tool} costs ${price} ${symbol} a call, and ${input.hasKey ? "this key's wallet" : "this agent"} has no free calls or credits left today.`,
    `Every agent gets ${input.freePerDay} paid calls a day free${input.hasKey ? "" : " with a free API key"}.`,
    ...steps,
  ].join(" ");
  const accepts = input.treasury && input.decimals !== null ? [{
    scheme: "prepaid-credits",
    network: `eip155:${NETWORK.chainId}`,
    asset: NETWORK.feeToken.address,
    payTo: input.treasury,
    maxAmountRequired: packAtomic(CREDIT_PACKS[0], input.decimals).toString(),
    resource: developers,
    description: `Asset Oracle agent credits. Send exactly ${CREDIT_PACKS.join(", ")} ${symbol} from your API key's wallet, then confirm the transaction.`,
    mimeType: "application/json",
    maxTimeoutSeconds: 86_400,
    extra: { packs: CREDIT_PACKS.map((pack) => ({ amount: String(pack), amountAtomic: packAtomic(pack, input.decimals!).toString() })), confirm: "POST /keys/credits" },
  }] : [];
  return {
    content: [{ type: "text", text }],
    structuredContent: {
      x402Version: 1,
      error: "payment_required",
      tool: input.tool,
      price: { amount: price, symbol },
      freeCallsPerDay: input.freePerDay,
      accepts,
      howToPay: steps,
    },
    isError: true,
  };
}

/** A tool failure that is not about payment (a bad key), shown to the agent as the tool's result. */
function refusal(text: string) {
  return { content: [{ type: "text", text }], isError: true };
}

/**
 * Builds the per-request charge hook. The key's owner is looked up once per request, and only when a priced tool is
 * called, so free tools and the MCP handshake never touch the database.
 */
export function createToolCharger(caller: Caller, deps: ChargerDeps) {
  let ownerLookup: ReturnType<typeof apiKeyOwner> | null = null;
  const owner = () => (ownerLookup ??= caller.apiKey ? deps.owner(caller.apiKey) : Promise.resolve(null));

  return async function charge(tool: McpTool): Promise<ChargeDecision> {
    const priceMicro = toolPriceMicro(tool);
    if (!deps.enabled || priceMicro === 0n) return { allow: true };
    const price = formatMicro(priceMicro);
    const known = await owner();
    if (caller.apiKey && !known) {
      return { allow: false, result: refusal(`That API key isn't valid or was revoked. Create one on ${deps.siteUrl}/developers, or connect without a key to use the free tools.`) };
    }

    // 1. A paid plan's key: counts against the plan's daily requests.
    if (known && isPaidPlan(known.plan.name)) {
      const used = await deps.usePlan(caller.apiKey!);
      if (used.ok) {
        await deps.log(`w:${known.wallet}`, tool.name, "plan", 0n);
        return { allow: true, meta: { [META_KEY]: { via: "plan", plan: known.plan.name, usedToday: used.used, dailyLimit: used.limit } } };
      }
      // Over the plan's limit for today: free calls and credits still work.
    }

    // 2. Today's free calls.
    const subject = known ? `w:${known.wallet}` : `ip:${caller.ip}`;
    const usedFree = await deps.useFree(subject, deps.freePerDay);
    if (usedFree !== null) {
      await deps.log(subject, tool.name, "free", 0n);
      return {
        allow: true,
        refund: () => deps.returnFree(subject),
        meta: { [META_KEY]: { via: "free_allowance", price, freeCallsLeftToday: Math.max(0, deps.freePerDay - usedFree) } },
      };
    }

    // 3. Prepaid credits (only with a key: credits belong to the key's wallet).
    if (known) {
      const left = await deps.spend(known.wallet, priceMicro);
      if (left !== null) {
        await deps.log(subject, tool.name, "credits", priceMicro);
        return {
          allow: true,
          refund: () => deps.refund(known.wallet, priceMicro),
          meta: { [META_KEY]: { via: "credits", price, symbol: NETWORK.feeToken.symbol, creditsLeft: formatMicro(left) } },
        };
      }
    }

    // 4. Payment required.
    const payment = deps.payment();
    return {
      allow: false,
      result: paymentRequired({
        tool: tool.name, priceMicro, hasKey: Boolean(known), freePerDay: deps.freePerDay, siteUrl: deps.siteUrl,
        treasury: payment.treasury, decimals: payment.decimals,
      }),
    };
  };
}
