import { z } from "zod";
import { formatUnits, getAddress, isAddress, type Address, type Hex } from "viem";
import { createEvmPublicClient } from "../config/chainRegistry.js";
import { influenceRoom, marketInfluence } from "../services/influenceableMarkets.js";
import { chainStakeCaps } from "../services/bridgedStablecoin.js";
import { configuredQuickAssets, QUICK_ASSET_LIST, QUICK_ASSETS, type QuickAsset } from "../services/quickRoundsPrice.js";
import {
  AGENT_ACTIONS, INTENT_LIFETIME_SECONDS, actionNumber, agentSetup, agentSigned, countersign, decodeActionData, encodeActionData,
  lowestFairSellPrice, parseIntent, randomNonce, readAllowance, relay, serializeIntent, typedDataForAgent,
  type AgentAction, type AgentSetup, type Intent,
} from "../services/agentAllowance.js";
import { NETWORK } from "../config/network.js";
import { ToolError, type McpTool, type ToolContext } from "./protocol.js";
import { QUICK_BET_MAX, QUICK_BET_MIN, STAKE_MAX, STAKE_MIN, bettingRound, chainParam, link, parseTokenAmount } from "./actions.js";
import { MARKET_ABI, actionChain, actionChainIdSchema, actionToken, checkPlaySettings, marketIdSchema, marketOn, readMarket, walletSchema } from "./common.js";
import { EXCHANGE_ABI, v6Contract } from "./readTools.js";
import { parlayProblem, positionUnits, priceUnits } from "./tradeTools.js";

/**
 * Agent allowances (next contract version): an agent acts inside an allowance the person signed once, with no wallet
 * tap per action. The agent's own key signs each action; this server checks it the way the site checks a person's
 * own action and countersigns; a relayer sends it. Asset Oracle never holds the agent's key and cannot act alone.
 */

const actionSchema = z.enum(AGENT_ACTIONS).describe(
  "STAKE (marketId, side, amount), QUICK_BET (asset, direction, amount), PLACE_BUY or PLACE_SELL (marketId, side, amount, price), " +
  "FILL_SELL or FILL_BUY (marketId, orderId, amount), CANCEL_ORDER (marketId, orderId), PARLAY (picks, amount).",
);
const agentSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Use the agent key's 0x address.")
  .describe("The address of the agent's own key (the key the person granted the allowance to). Never send the private key.");

function setupOn(chainId: number | undefined): AgentSetup {
  const { chain } = actionChain(chainId);
  const setup = agentSetup(chain.chainId);
  if ("off" in setup) throw new ToolError(`${setup.off} Use the prepare_ tools, which ask the person to confirm each action in their wallet.`);
  return setup;
}

const usdt = (setup: AgentSetup) => actionToken(setup.chain);

/** The Quick Rounds contract for an asset on a chain: the default chain's settings, or the chain's registry entry. */
function quickRoundsOn(setup: AgentSetup, asset: string): { asset: QuickAsset; address: Address } {
  const wanted = asset.trim().toUpperCase() as QuickAsset;
  if (!(wanted in QUICK_ASSETS)) throw new ToolError(`Quick Rounds run on ${QUICK_ASSET_LIST}.`);
  const fromRegistry = (setup.chain.contracts as Record<string, string | undefined>)[`quickRounds${wanted}`];
  const fromEnv = setup.chain.chainId === NETWORK.chainId ? configuredQuickAssets().find((item) => item.asset === wanted)?.address : undefined;
  const found = fromRegistry ?? fromEnv;
  if (!found || !isAddress(found)) throw new ToolError(`Quick Rounds aren't running for ${wanted} on ${setup.chain.name}.`);
  return { asset: wanted, address: getAddress(found) };
}

async function openMarket(setup: AgentSetup, marketId: bigint, now: number) {
  const { manager } = actionChain(setup.chain.chainId);
  const id = marketId.toString();
  const listed = await marketOn(setup.chain, id);
  if (!listed) throw new ToolError(`Market ${id} isn't listed on ${setup.chain.name}. Use list_markets to find one.`);
  const market = await readMarket(setup.chain.chainId, manager, id);
  if (Number(market.status) !== 0 || Number(market.closeTime) * 1000 <= now) throw new ToolError(`Market ${id} isn't taking stakes or trades any more.`);
  return { manager, listed, market };
}

/**
 * The rules check: the same checks the site and the prepare_ tools make for a person's own action, run on what the
 * contract will actually do (decoded from the intent's data). Returns a plain summary, or throws a ToolError.
 */
export async function checkIntent(setup: AgentSetup, intent: Intent, now: number): Promise<{ summary: string; spend: string; spendUnits: bigint }> {
  const action = AGENT_ACTIONS[intent.action] as AgentAction;
  const token = usdt(setup);
  const tokens = (units: bigint) => `${formatUnits(units, token.decimals)} ${token.symbol}`;
  const values = decodeActionData(action, intent.data);
  const play = async (units: bigint) => checkPlaySettings(intent.user, Number(formatUnits(units, token.decimals)), token.decimals);
  if (Number(intent.deadline) * 1000 <= now) throw new ToolError("This intent has expired. Prepare it again.");
  const client = createEvmPublicClient(setup.chain.chainId);

  switch (action) {
    case "STAKE": {
      const [yesSide, stake] = values as [boolean, bigint];
      const { manager, listed, market } = await openMarket(setup, intent.marketId, now);
      if (Number(market.stablecoin) !== NETWORK.feeToken.stablecoinIndex) throw new ToolError("This market settles in a different token.");
      const whole = Number(formatUnits(stake, token.decimals));
      if (whole < STAKE_MIN || whole > STAKE_MAX) throw new ToolError(`A stake is ${STAKE_MIN} to ${STAKE_MAX.toLocaleString("en-US")} ${token.symbol}.`);
      await play(stake);
      // Deep audit D1 and full audit N6: the same caps as the site on markets players can move, and on Base for now.
      const influence = marketInfluence(listed.resolutionRule);
      const chainCaps = chainStakeCaps(setup.chain.chainId);
      if (influence || chainCaps) {
        const [yes, no] = await client.readContract({ address: manager, abi: MARKET_ABI, functionName: "positions", args: [intent.marketId, intent.user] });
        const walletTokens = Number(formatUnits(yes + no, token.decimals));
        const marketTokens = Number(formatUnits(market.totalStaked, token.decimals));
        for (const caps of [influence, chainCaps]) {
          if (caps && whole > influenceRoom(caps, walletTokens, marketTokens)) throw new ToolError(`Market ${intent.marketId} has a cap on Asset Oracle that this stake would pass.`);
        }
      }
      return { summary: `Stake ${tokens(stake)} on ${yesSide ? "YES" : "NO"} in market ${intent.marketId}: "${market.question}"`, spend: tokens(stake + (stake + 99n) / 100n), spendUnits: stake + (stake + 99n) / 100n };
    }
    case "QUICK_BET": {
      const [contract, round, up, amount] = values as [Address, bigint, boolean, bigint];
      const known = (Object.keys(QUICK_ASSETS) as QuickAsset[]).some((asset) => {
        try { return quickRoundsOn(setup, asset).address === getAddress(contract); } catch { return false; }
      });
      if (!known || intent.marketId !== 0n) throw new ToolError("That isn't one of Asset Oracle's Quick Rounds contracts on this chain.");
      const whole = Number(formatUnits(amount, token.decimals));
      if (whole < QUICK_BET_MIN || whole > QUICK_BET_MAX) throw new ToolError(`A Quick Rounds bet is ${QUICK_BET_MIN} to ${QUICK_BET_MAX} ${token.symbol}.`);
      const seconds = Math.floor(now / 1000);
      if (Number(round) <= seconds || Number(round) - 300 > seconds) throw new ToolError("That round isn't taking bets now. Prepare the bet again.");
      await play(amount);
      return { summary: `Bet ${tokens(amount)} on ${up ? "UP" : "DOWN"} in the Quick Round that locks at ${new Date(Number(round) * 1000).toISOString()}`, spend: tokens(amount), spendUnits: amount };
    }
    case "PLACE_BUY":
    case "PLACE_SELL": {
      const [yesSide, amount, price] = values as [boolean, bigint, bigint];
      const { market } = await openMarket(setup, intent.marketId, now);
      const unit = 10n ** BigInt(token.decimals);
      const priceText = formatUnits(price, token.decimals);
      if (action === "PLACE_SELL") {
        const floor = lowestFairSellPrice(yesSide ? market.totalYes : market.totalNo, yesSide ? market.totalNo : market.totalYes);
        if (Number(priceText) < floor) throw new ToolError(`That sell price is far below the crowd's odds on this side. The rules allow ${floor} or more.`);
        return { summary: `Offer ${tokens(amount)} of ${yesSide ? "YES" : "NO"} in market ${intent.marketId} at ${priceText} each`, spend: `0 ${token.symbol}`, spendUnits: 0n };
      }
      const cost = (amount * price + unit - 1n) / unit;
      await play(cost);
      return { summary: `Place a buy order for ${tokens(amount)} of ${yesSide ? "YES" : "NO"} in market ${intent.marketId} at ${priceText} each`, spend: tokens(cost), spendUnits: cost };
    }
    case "FILL_SELL":
    case "FILL_BUY": {
      const [orderId, amount] = values as [bigint, bigint];
      const exchange = v6Contract(setup.chain, "exchange");
      const [, marketId, yesSide, isSell, , price] = await client.readContract({ address: exchange, abi: EXCHANGE_ABI, functionName: "orders", args: [orderId] });
      if (marketId !== intent.marketId || isSell !== (action === "FILL_SELL")) throw new ToolError(`Order ${orderId} isn't that kind of order on market ${intent.marketId}.`);
      const { market } = await openMarket(setup, intent.marketId, now);
      const unit = 10n ** BigInt(token.decimals);
      const priceText = formatUnits(price, token.decimals);
      if (action === "FILL_BUY") {
        const floor = lowestFairSellPrice(yesSide ? market.totalYes : market.totalNo, yesSide ? market.totalNo : market.totalYes);
        if (Number(priceText) < floor) throw new ToolError(`That buy order's price is far below the crowd's odds on this side. The rules allow cashing out at ${floor} or more.`);
        return { summary: `Cash out ${tokens(amount)} of ${yesSide ? "YES" : "NO"} in market ${intent.marketId} into order ${orderId} at ${priceText}`, spend: `0 ${token.symbol}`, spendUnits: 0n };
      }
      const cost = (amount * price + unit - 1n) / unit;
      await play(cost);
      return { summary: `Buy ${tokens(amount)} of ${yesSide ? "YES" : "NO"} in market ${intent.marketId} from order ${orderId} at ${priceText}`, spend: tokens(cost), spendUnits: cost };
    }
    case "CANCEL_ORDER": {
      const [orderId] = values as [bigint];
      return { summary: `Cancel order ${orderId}; any money left in it goes back to the wallet`, spend: `0 ${token.symbol}`, spendUnits: 0n };
    }
    case "PARLAY": {
      const [marketIds, sides, stake] = values as [readonly bigint[], readonly boolean[], bigint];
      if (marketIds.length === 0 || marketIds[0] !== intent.marketId || sides.length !== marketIds.length) throw new ToolError("The parlay's first pick must be the intent's market.");
      const picks = [];
      for (const id of marketIds) {
        const { market } = await openMarket(setup, id, now);
        picks.push({ marketId: id.toString(), closesAt: Number(market.closeTime) * 1000 });
      }
      const problem = parlayProblem(picks, now);
      if (problem) throw new ToolError(problem);
      await play(stake);
      return { summary: `Start a ${marketIds.length}-pick parlay with ${tokens(stake)} (markets ${marketIds.join(", ")})`, spend: tokens(stake + (stake + 99n) / 100n), spendUnits: stake + (stake + 99n) / 100n };
    }
  }
}

const getAgentAllowance: McpTool = {
  name: "get_agent_allowance",
  title: "Check an agent allowance",
  description: "Shows the allowance a wallet gave an agent key on a chain: its limits, whether it can act now, and what it has spent today. Free.",
  input: z.object({ wallet: walletSchema, agent: agentSchema, chainId: actionChainIdSchema }),
  readOnly: true,
  async run(args) {
    const setup = setupOn(args.chainId as number | undefined);
    const token = usdt(setup);
    const amount = (units: bigint) => `${formatUnits(units, token.decimals)} ${token.symbol}`;
    const { limits, usable, spentToday, actionsToday } = await readAllowance(setup.chain.chainId, setup.gateway, getAddress(String(args.wallet)), getAddress(String(args.agent)));
    if (limits.validUntil === 0n) return { chainId: setup.chain.chainId, hasAllowance: false, nextStep: "Use prepare_agent_allowance to give the person a link to set one up." };
    return {
      chainId: setup.chain.chainId, hasAllowance: true, usable,
      limits: {
        dailyBudget: amount(limits.dailyBudget), perAction: amount(limits.perAction), perMarket: amount(limits.perMarket),
        actions: AGENT_ACTIONS.filter((_, i) => (limits.actions & (1 << i)) !== 0),
        maxActionsPerDay: limits.maxActionsPerDay, endsAt: new Date(Number(limits.validUntil) * 1000).toISOString(),
      },
      today: { spent: amount(spentToday), actions: Number(actionsToday) },
    };
  },
};

const prepareAgentAllowance: McpTool = {
  name: "prepare_agent_allowance",
  title: "Prepare an agent allowance",
  description: "Prepares a link where the person sets up an allowance for an agent key: their own daily budget, largest action, most per market, which actions and an end date. They confirm it in their own wallet once; after that the agent can act within it with submit_agent_action. Sends nothing.",
  input: z.object({
    agent: agentSchema,
    chainId: actionChainIdSchema,
    dailyBudget: z.string().max(24).optional().describe("Suggested daily budget in USDT, if the person said one. They choose on the page."),
    days: z.number().int().min(1).max(180).optional().describe("Suggested length in days, if the person said one (at most 180)."),
  }),
  readOnly: false,
  async run(args, context: ToolContext) {
    const setup = setupOn(args.chainId as number | undefined);
    const signLink = link(context.siteUrl, "/agents/allowance", {
      agent: getAddress(String(args.agent)), chain: chainParam(setup.chain.chainId),
      budget: typeof args.dailyBudget === "string" ? args.dailyBudget : undefined,
      days: typeof args.days === "number" ? String(args.days) : undefined,
    });
    return {
      action: "agent_allowance", chainId: setup.chain.chainId, agent: getAddress(String(args.agent)), signLink,
      costs: "Gas only, for two confirmations in the person's wallet: a USDT approval up to their budget, and the allowance itself. Nothing is spent until the agent acts.",
      nextStep: "Give the person the signLink. They choose every limit there and confirm in their own wallet. They can cancel it any time from the same page.",
    };
  },
};

const prepareAgentAction: McpTool = {
  name: "prepare_agent_action",
  title: "Prepare an action inside an allowance",
  description: "For an agent holding a key the person gave an allowance to: checks an action against the rules and the allowance and returns the EIP-712 typed data for the agent's key to sign. Sign it with the agent key and pass it to submit_agent_action. Sends nothing.",
  input: z.object({
    wallet: walletSchema.describe("The person's wallet, whose allowance this uses."),
    agent: agentSchema,
    action: actionSchema,
    chainId: actionChainIdSchema,
    marketId: marketIdSchema.optional(),
    side: z.enum(["YES", "NO"]).optional(),
    amount: z.string().max(24).optional().describe("USDT for stakes, bets and parlays; position units for orders and fills."),
    price: z.string().max(10).optional().describe("Price per 1 of position, below 1, such as \"0.62\"."),
    orderId: z.string().regex(/^[1-9][0-9]{0,18}$/).optional(),
    asset: z.string().max(8).optional().describe(`Quick Rounds asset: ${QUICK_ASSET_LIST}.`),
    direction: z.enum(["UP", "DOWN"]).optional(),
    picks: z.array(z.object({ marketId: marketIdSchema, side: z.enum(["YES", "NO"]) })).min(2).max(5).optional().describe("Parlay picks in the order their markets close."),
  }),
  readOnly: true,
  async run(args, context) {
    const setup = setupOn(args.chainId as number | undefined);
    const token = usdt(setup);
    const action = args.action as AgentAction;
    const wallet = getAddress(String(args.wallet));
    const agent = getAddress(String(args.agent));
    const need = <T>(value: T | undefined, what: string): T => {
      if (value === undefined) throw new ToolError(`${action} needs ${what}.`);
      return value;
    };
    const side = () => need(args.side as "YES" | "NO" | undefined, "side") === "YES";
    const market = () => BigInt(need(args.marketId as string | undefined, "marketId"));
    const money = (min: number, max: number) => parseTokenAmount(need(args.amount as string | undefined, "amount"), token.decimals, min, max, token.symbol);
    const units = () => positionUnits(need(args.amount as string | undefined, "amount"), token.decimals, token.symbol);
    const price = () => priceUnits(need(args.price as string | undefined, "price"), token.decimals);
    const order = () => BigInt(need(args.orderId as string | undefined, "orderId"));

    let marketId = 0n;
    let values: unknown[];
    switch (action) {
      case "STAKE": marketId = market(); values = [side(), money(STAKE_MIN, STAKE_MAX)]; break;
      case "QUICK_BET": {
        const qr = quickRoundsOn(setup, need(args.asset as string | undefined, "asset"));
        values = [qr.address, BigInt(bettingRound(context.now)), need(args.direction as string | undefined, "direction") === "UP", money(QUICK_BET_MIN, QUICK_BET_MAX)];
        break;
      }
      case "PLACE_BUY": case "PLACE_SELL": marketId = market(); values = [side(), units(), price()]; break;
      case "FILL_SELL": case "FILL_BUY": marketId = market(); values = [order(), units()]; break;
      case "CANCEL_ORDER": marketId = market(); values = [order()]; break;
      case "PARLAY": {
        const picks = need(args.picks as Array<{ marketId: string; side: "YES" | "NO" }> | undefined, "picks");
        marketId = BigInt(picks[0].marketId);
        values = [picks.map((pick) => BigInt(pick.marketId)), picks.map((pick) => pick.side === "YES"), money(STAKE_MIN, STAKE_MAX)];
        break;
      }
    }
    const allowance = await readAllowance(setup.chain.chainId, setup.gateway, wallet, agent);
    if (!allowance.usable) throw new ToolError("This wallet has no usable allowance for this agent key on this chain (none, ended, cancelled or paused). Use prepare_agent_allowance.");
    if ((allowance.limits.actions & (1 << actionNumber(action))) === 0) throw new ToolError(`The person's allowance doesn't include ${action}.`);
    const draft: Intent = {
      user: wallet, agent, action: actionNumber(action), marketId, data: encodeActionData(action, values),
      maxSpend: 0n, nonce: randomNonce(), deadline: BigInt(Math.floor(context.now / 1000) + INTENT_LIFETIME_SECONDS),
    };
    const check = await checkIntent(setup, draft, context.now);
    // The intent caps its own spend at what the check worked out, so a changed price on the chain can't take more.
    const intent = { ...draft, maxSpend: check.spendUnits };
    return {
      chainId: setup.chain.chainId, summary: check.summary, spends: check.spend,
      intent: serializeIntent(intent),
      typedData: typedDataForAgent(setup.chain.chainId, setup.gateway, intent),
      expiresAt: new Date(Number(intent.deadline) * 1000).toISOString(),
      nextStep: "Sign typedData with the agent key (EIP-712, eth_signTypedData_v4), then call submit_agent_action with intent and the signature. Nothing has been sent.",
    };
  },
};

const submitAgentAction: McpTool = {
  name: "submit_agent_action",
  title: "Send an action inside an allowance",
  description: "Sends an action the agent's key signed (from prepare_agent_action). Asset Oracle checks it again, countersigns and sends it, paying the gas. The money comes from the person's wallet within their allowance; positions and payouts are theirs. Asset Oracle can refuse an action but never start one.",
  input: z.object({
    intent: z.record(z.string(), z.unknown()).describe("The intent object exactly as prepare_agent_action returned it."),
    agentSignature: z.string().regex(/^0x[0-9a-fA-F]{130}$/, "A 65-byte hex signature from the agent key."),
    chainId: actionChainIdSchema,
  }),
  readOnly: false,
  async run(args, context) {
    const setup = setupOn(args.chainId as number | undefined);
    if (!setup.rulesKey || !setup.relayerKey) throw new ToolError(`Agent actions aren't switched on for ${setup.chain.name} yet.`);
    let intent: Intent;
    try { intent = parseIntent(args.intent); } catch (error) { throw new ToolError(error instanceof Error ? error.message : "Bad intent."); }
    const signature = String(args.agentSignature) as Hex;
    if (!await agentSigned(setup.chain.chainId, setup.gateway, intent, signature)) throw new ToolError("The signature isn't the agent key's signature over this intent on this chain.");
    const allowance = await readAllowance(setup.chain.chainId, setup.gateway, intent.user, intent.agent);
    if (!allowance.usable) throw new ToolError("This wallet's allowance for this agent can't act now (ended, cancelled or paused).");
    const check = await checkIntent(setup, intent, context.now);
    const rulesSignature = await countersign(setup, intent);
    let sent;
    try {
      sent = await relay(setup, intent, signature, rulesSignature);
    } catch (error) {
      const reason = error instanceof Error ? (error as { shortMessage?: string }).shortMessage ?? error.message : "unknown";
      throw new ToolError(`The contract refused this action, so nothing was sent: ${reason.slice(0, 200)}. Check the allowance's limits with get_agent_allowance.`);
    }
    return {
      chainId: setup.chain.chainId, done: sent.status === "success", summary: check.summary, spent: check.spend,
      transaction: sent.hash, explorer: `${setup.chain.explorerUrl}/tx/${sent.hash}`,
      nextStep: sent.status === "success" ? "Tell the person what was done and what it cost." : "The transaction failed on-chain; nothing was spent.",
    };
  },
};

export const ALLOWANCE_TOOLS: readonly McpTool[] = [getAgentAllowance, prepareAgentAllowance, prepareAgentAction, submitAgentAction];
