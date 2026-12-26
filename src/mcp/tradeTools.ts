import { z } from "zod";
import { encodeFunctionData, formatUnits, getAddress, parseUnits, type Address } from "viem";
import { createEvmPublicClient } from "../config/chainRegistry.js";
import { ToolError, type McpTool } from "./protocol.js";
import { STAKE_MAX, STAKE_MIN, actionTransaction, approvalTransaction, chainParam, link, parseTokenAmount, stakeTotalWithFee, feePercent } from "./actions.js";
import { readTradingFeeBps } from "./tradingFee.js";
import { MARKET_ABI, actionChain, actionChainIdSchema, checkPlaySettings, marketIdSchema, marketOn, readMarket, signed, switchNote, walletSchema } from "./common.js";
import { EXCHANGE_ABI, PARLAY_ABI, bookFor, exchangeOrders, tokenOn, v6Contract, type ExchangeOrder } from "./readTools.js";

/**
 * Mainnet trading for agents: cash out early, buy a position, place or cancel an order at a price on the position
 * exchange, and place or withdraw a rolling parlay. Like every prepare tool, these never send anything: they check
 * the request against the chain and return a link to the normal Asset Oracle page with the fields filled in, and the
 * person confirms in their own wallet.
 */

const OPERATOR_ABI = [
  { type: "function", name: "positionOperator", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "operator", type: "address" }], outputs: [{ name: "", type: "bool" }] },
  { type: "function", name: "setPositionOperator", stateMutability: "nonpayable", inputs: [{ name: "operator", type: "address" }, { name: "approved", type: "bool" }], outputs: [] },
] as const;
const WRITE_ABI = [
  { type: "function", name: "placeSell", stateMutability: "nonpayable", inputs: [{ name: "marketId", type: "uint256" }, { name: "yesSide", type: "bool" }, { name: "amount", type: "uint256" }, { name: "price", type: "uint256" }], outputs: [{ name: "orderId", type: "uint256" }] },
  { type: "function", name: "placeBuy", stateMutability: "nonpayable", inputs: [{ name: "marketId", type: "uint256" }, { name: "yesSide", type: "bool" }, { name: "amount", type: "uint256" }, { name: "price", type: "uint256" }], outputs: [{ name: "orderId", type: "uint256" }] },
  { type: "function", name: "fillSell", stateMutability: "nonpayable", inputs: [{ name: "orderId", type: "uint256" }, { name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "fillBuy", stateMutability: "nonpayable", inputs: [{ name: "orderId", type: "uint256" }, { name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "cancel", stateMutability: "nonpayable", inputs: [{ name: "orderId", type: "uint256" }], outputs: [] },
  { type: "function", name: "create", stateMutability: "nonpayable", inputs: [{ name: "marketIds", type: "uint256[]" }, { name: "sides", type: "bool[]" }, { name: "stake", type: "uint256" }], outputs: [{ name: "parlayId", type: "uint256" }] },
  { type: "function", name: "withdraw", stateMutability: "nonpayable", inputs: [{ name: "parlayId", type: "uint256" }], outputs: [] },
] as const;

const sideSchema = z.enum(["YES", "NO"]);
const positionAmountSchema = z.string().max(24).describe("Amount of stake on that side, in the settlement token, such as \"10\" or \"2.5\" (at most 6 decimal places).");
const priceSchema = z.string().max(10).describe("Price per 1 of stake on that side, below 1, such as \"0.62\". 0.62 pays 1 if that side wins.");
const orderIdSchema = z.string().regex(/^[1-9][0-9]{0,18}$/, "Use the order's number from get_order_book.");
const parlayIdSchema = z.string().regex(/^[1-9][0-9]{0,18}$/, "Use the parlay's number from get_parlays.");

/** Pure: a plain amount with at most 6 decimal places (what the site's fields take), in the token's smallest unit. */
export function positionUnits(raw: string, decimals: number, symbol: string): bigint {
  const text = raw.trim();
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(text) || Number(text) <= 0) throw new ToolError(`Amount must be a plain number of ${symbol} above 0, with at most 6 decimal places, such as 10 or 2.5.`);
  return parseUnits(text, decimals);
}

/** Pure: a price below 1 with at most 6 decimal places, in the token's smallest unit. */
export function priceUnits(raw: string, decimals: number): bigint {
  const text = raw.trim();
  if (!/^0?\.\d{1,6}$/.test(text) || Number(text) <= 0 || Number(text) >= 1) throw new ToolError("Price must be above 0 and below 1, such as 0.62, with at most 6 decimal places.");
  return parseUnits(text.startsWith(".") ? `0${text}` : text, decimals);
}

/** Pure: the money for `amount` at `price`, rounded up (the exchange's costOf). */
export function costOf(amount: bigint, price: bigint, unit: bigint): bigint {
  return (amount * price + unit - 1n) / unit;
}

/** Pure: what a seller receives filling a buy order (the exchange's fillBuy): the buyer's money less the fee. */
export function cashOutQuote(order: ExchangeOrder, amount: bigint, unit: bigint, feeBps: bigint) {
  const take = amount > order.amount ? order.amount : amount;
  let paid = take === order.amount ? order.deposit : (take * order.price) / unit;
  if (paid > order.deposit) paid = order.deposit;
  const fee = (paid * feeBps) / 10_000n;
  return { take, paid, fee, net: paid - fee };
}

/** Pure: why a parlay's picks can't be placed, or null. Picks must close one after another, all in the future. */
export function parlayProblem(picks: ReadonlyArray<{ marketId: string; closesAt: number }>, nowMs: number): string | null {
  if (picks.length < 2 || picks.length > 5) return "A parlay has 2 to 5 picks.";
  if (new Set(picks.map((pick) => pick.marketId)).size !== picks.length) return "Each market can be in a parlay once.";
  if (picks.some((pick) => pick.closesAt <= nowMs)) return "One of the picks has closed. Choose markets still taking stakes.";
  const sorted = [...picks].sort((a, b) => a.closesAt - b.closesAt);
  for (let i = 1; i < sorted.length; i++) if (sorted[i].closesAt === sorted[i - 1].closesAt) return "Two picks close at the same time. Each pick must close after the one before.";
  return null;
}

/** The chain to trade on (the default chain unless the agent names another mainnet chain) and its contracts. */
function tradingChain(kind: "exchange" | "parlay", chainId: unknown) {
  const { chain, manager } = actionChain(chainId as number | undefined);
  const contract = v6Contract(chain, kind);
  return { chain, manager, contract, token: tokenOn(chain) };
}

/** A market that is listed, open and still before its close time. */
async function openMarket(chain: ReturnType<typeof actionChain>["chain"], manager: Address, marketId: string, now: number) {
  if (!await marketOn(chain, marketId)) throw new ToolError(`Market ${marketId} isn't listed on ${chain.name}. Use list_markets to find one.`);
  const market = await readMarket(chain.chainId, manager, marketId);
  if (Number(market.status) !== 0 || Number(market.closeTime) * 1000 <= now) throw new ToolError(`Market ${marketId} has closed, so its positions can't be traded any more.`);
  return market;
}

async function heldOn(chainId: number, manager: Address, marketId: string, wallet: Address, yesSide: boolean) {
  const [yes, no] = await createEvmPublicClient(chainId).readContract({ address: manager, abi: MARKET_ABI, functionName: "positions", args: [BigInt(marketId), wallet] });
  return yesSide ? yes : no;
}

async function operatorAllowed(chainId: number, manager: Address, wallet: Address, exchange: Address) {
  try {
    return await createEvmPublicClient(chainId).readContract({ address: manager, abi: OPERATOR_ABI, functionName: "positionOperator", args: [wallet, exchange] });
  } catch {
    return false;
  }
}

const tx = actionTransaction;

function approveTx(chainId: number, token: Address, spender: Address, amount: bigint, description: string) {
  return approvalTransaction({ chainId, token, spender, amount, description });
}

/** Lets the exchange move the wallet's positions: needed once per wallet before it sells on the exchange. */
function allowExchangeTx(chainId: number, manager: Address, exchange: Address) {
  return {
    ...tx("allow_exchange", "Let the position exchange move this wallet's positions (needed once)", chainId, manager,
      encodeFunctionData({ abi: OPERATOR_ABI, functionName: "setPositionOperator", args: [exchange, true] })),
    kind: "approval" as const,
  };
}

function settlementTokenAddress(chain: ReturnType<typeof actionChain>["chain"], symbol: string): Address {
  const listed = chain.tokens[symbol.toUpperCase()];
  if (!listed) throw new ToolError(`${symbol} isn't set up on ${chain.name}.`);
  return getAddress(listed.address);
}

const prepareCashOut: McpTool = {
  name: "prepare_cash_out",
  title: "Prepare cashing out early",
  description: "Mainnet: prepares selling a wallet's YES or NO position to the best offer on the position exchange before the market closes. Quotes what the wallet would get after the seller's fee. Sends nothing.",
  input: z.object({
    marketId: marketIdSchema,
    side: sideSchema,
    wallet: walletSchema.describe("The wallet that holds the position."),
    amount: positionAmountSchema.optional().describe("How much of the position to sell. Leave out to sell as much as the best offer takes."),
    chainId: actionChainIdSchema,
  }),
  readOnly: false,
  async run(args, context) {
    const { chain, manager, token, contract: exchange } = tradingChain("exchange", args.chainId);
    const marketId = String(args.marketId);
    const side = args.side as "YES" | "NO";
    const wallet = getAddress(String(args.wallet));
    const market = await openMarket(chain, manager, marketId, context.now);
    const held = await heldOn(chain.chainId, manager, marketId, wallet, side === "YES");
    if (held === 0n) throw new ToolError(`This wallet holds no ${side} on market ${marketId}.`);
    const wanted = typeof args.amount === "string" ? positionUnits(args.amount, token.decimals, token.symbol) : held;
    if (wanted > held) throw new ToolError(`This wallet holds ${formatUnits(held, token.decimals)} ${token.symbol} on ${side}, less than that.`);
    const book = await exchangeOrders(chain, exchange, context.now);
    const best = bookFor(book.orders, BigInt(marketId), side === "YES").buys.find((order) => order.maker.toLowerCase() !== wallet.toLowerCase());
    if (!best) throw new ToolError(`Nobody is offering to buy ${side} on market ${marketId} right now. prepare_position_order can place a sell order at a price instead.`);
    const quote = cashOutQuote(best, wanted, book.unit, book.feeBps);
    const amount = formatUnits(quote.take, token.decimals);
    const allowed = await operatorAllowed(chain.chainId, manager, wallet, exchange);
    return signed(context, {
      action: "cash_out", chainId: chain.chainId, marketId, question: market.question, side, token: token.symbol,
      selling: amount, price: formatUnits(best.price, token.decimals), youGet: formatUnits(quote.net, token.decimals),
      fee: formatUnits(quote.fee, token.decimals),
      ...(quote.take < wanted ? { note: `The best offer takes ${amount} of the ${formatUnits(wanted, token.decimals)} asked; the rest stays in the wallet.` } : {}),
      costs: `Gas only. The wallet gets ${formatUnits(quote.net, token.decimals)} ${token.symbol} after the ${Number(book.feeBps) / 100}% seller's fee.${allowed ? "" : " The first time, the site asks the wallet to let the exchange move its positions (one extra confirmation)."} If someone takes the offer first, the site shows the next best one.`,
      signLink: link(context.siteUrl, `/markets/${marketId}`, { trade: "cashout", side: side.toLowerCase(), amount, chain: chainParam(chain.chainId) }),
      ...switchNote(chain),
    }, () => [
      ...(allowed ? [] : [allowExchangeTx(chain.chainId, manager, exchange)]),
      tx("fill_buy_order", `Sell ${amount} ${side} into buy order ${best.id}`, chain.chainId, exchange, encodeFunctionData({ abi: WRITE_ABI, functionName: "fillBuy", args: [best.id, quote.take] })),
    ], wallet);
  },
};

const prepareBuyPosition: McpTool = {
  name: "prepare_buy_position",
  title: "Prepare buying a position",
  description: "Mainnet: prepares buying a YES or NO position from the cheapest offer for sale on the position exchange. Quotes the cost. Sends nothing.",
  input: z.object({
    marketId: marketIdSchema,
    side: sideSchema,
    amount: positionAmountSchema.optional().describe("How much stake to buy. Leave out to take the whole cheapest offer."),
    wallet: walletSchema.optional().describe("The buyer's wallet, if known: its own offers are skipped and its daily limit or break is checked."),
    chainId: actionChainIdSchema,
  }),
  readOnly: false,
  async run(args, context) {
    const { chain, manager, token, contract: exchange } = tradingChain("exchange", args.chainId);
    const marketId = String(args.marketId);
    const side = args.side as "YES" | "NO";
    const wallet = typeof args.wallet === "string" ? getAddress(args.wallet) : null;
    const market = await openMarket(chain, manager, marketId, context.now);
    const book = await exchangeOrders(chain, exchange, context.now);
    const best = bookFor(book.orders, BigInt(marketId), side === "YES").sells.find((order) => !wallet || order.maker.toLowerCase() !== wallet.toLowerCase());
    if (!best) throw new ToolError(`Nobody is selling ${side} on market ${marketId} right now. prepare_position_order can place a buy order at a price, or prepare_stake stakes directly.`);
    const wanted = typeof args.amount === "string" ? positionUnits(args.amount, token.decimals, token.symbol) : best.amount;
    const take = wanted < best.amount ? wanted : best.amount;
    const cost = costOf(take, best.price, book.unit);
    if (wallet) await checkPlaySettings(wallet, Number(formatUnits(cost, token.decimals)), token.decimals);
    const amount = formatUnits(take, token.decimals);
    const tokenAddress = settlementTokenAddress(chain, token.symbol);
    return signed(context, {
      action: "buy_position", chainId: chain.chainId, marketId, question: market.question, side, token: token.symbol,
      buying: amount, price: formatUnits(best.price, token.decimals), cost: formatUnits(cost, token.decimals),
      ...(take < wanted ? { note: `The cheapest offer has only ${amount} for sale.` } : {}),
      costs: `${formatUnits(cost, token.decimals)} ${token.symbol} from the person's wallet, plus gas; the seller pays the exchange fee. The site may ask for a token approval first. If someone buys the offer first, the site shows the next cheapest.`,
      signLink: link(context.siteUrl, `/markets/${marketId}`, { trade: "buynow", side: side.toLowerCase(), amount, chain: chainParam(chain.chainId) }),
      ...switchNote(chain),
    }, () => [
      approveTx(chain.chainId, tokenAddress, exchange, cost, "Allow the position exchange to take the cost"),
      tx("fill_sell_order", `Buy ${amount} ${side} from sell order ${best.id}`, chain.chainId, exchange, encodeFunctionData({ abi: WRITE_ABI, functionName: "fillSell", args: [best.id, take] })),
    ], wallet);
  },
};

const preparePositionOrder: McpTool = {
  name: "prepare_position_order",
  title: "Prepare an order at a price",
  description: "Mainnet: prepares an order on the position exchange to sell (from a wallet's position) or buy YES or NO at a chosen price. It waits until someone takes it or the market closes. Sends nothing.",
  input: z.object({
    marketId: marketIdSchema,
    side: sideSchema,
    action: z.enum(["sell", "buy"]),
    amount: positionAmountSchema,
    price: priceSchema,
    wallet: walletSchema.optional().describe("The person's wallet. Needed to sell (to check the position); for a buy, its daily limit or break is checked."),
    chainId: actionChainIdSchema,
  }),
  readOnly: false,
  async run(args, context) {
    const { chain, manager, token, contract: exchange } = tradingChain("exchange", args.chainId);
    const marketId = String(args.marketId);
    const side = args.side as "YES" | "NO";
    const action = args.action as "sell" | "buy";
    const amountUnits = positionUnits(String(args.amount), token.decimals, token.symbol);
    const price = priceUnits(String(args.price), token.decimals);
    const wallet = typeof args.wallet === "string" ? getAddress(args.wallet) : null;
    const market = await openMarket(chain, manager, marketId, context.now);
    const book = await exchangeOrders(chain, exchange, context.now);
    const money = costOf(amountUnits, price, book.unit);
    const amount = formatUnits(amountUnits, token.decimals);
    const priceText = formatUnits(price, token.decimals);
    let allowed = true;
    if (action === "sell") {
      if (!wallet) throw new ToolError("To prepare a sell order, give the wallet that holds the position.");
      const held = await heldOn(chain.chainId, manager, marketId, wallet, side === "YES");
      if (amountUnits > held) throw new ToolError(`This wallet holds ${formatUnits(held, token.decimals)} ${token.symbol} on ${side}, less than ${amount}.`);
      allowed = await operatorAllowed(chain.chainId, manager, wallet, exchange);
    } else if (wallet) {
      await checkPlaySettings(wallet, Number(formatUnits(money, token.decimals)), token.decimals);
    }
    const fee = (money * book.feeBps) / 10_000n;
    const tokenAddress = settlementTokenAddress(chain, token.symbol);
    return signed(context, {
      action: `${action}_order`, chainId: chain.chainId, marketId, question: market.question, side, token: token.symbol, amount, price: priceText,
      ...(action === "sell" ? { youGetIfFilled: formatUnits(money - fee, token.decimals) } : { heldInExchange: formatUnits(money, token.decimals) }),
      costs: action === "sell"
        ? `Gas only. If filled, the wallet gets ${formatUnits(money - fee, token.decimals)} ${token.symbol} after the ${Number(book.feeBps) / 100}% seller's fee.${allowed ? "" : " The first time, the site asks the wallet to let the exchange move its positions."} It can be cancelled any time before it fills.`
        : `${formatUnits(money, token.decimals)} ${token.symbol} waits in the exchange until the order fills or is cancelled, plus gas. The site may ask for a token approval first.`,
      signLink: link(context.siteUrl, `/markets/${marketId}`, { trade: action, side: side.toLowerCase(), amount, price: priceText, chain: chainParam(chain.chainId) }),
      ...switchNote(chain),
    }, () => action === "sell"
      ? [
        ...(allowed ? [] : [allowExchangeTx(chain.chainId, manager, exchange)]),
        tx("place_sell_order", `Offer ${amount} ${side} at ${priceText}`, chain.chainId, exchange, encodeFunctionData({ abi: WRITE_ABI, functionName: "placeSell", args: [BigInt(marketId), side === "YES", amountUnits, price] })),
      ]
      : [
        approveTx(chain.chainId, tokenAddress, exchange, money, "Allow the position exchange to hold the order's money"),
        tx("place_buy_order", `Bid for ${amount} ${side} at ${priceText}`, chain.chainId, exchange, encodeFunctionData({ abi: WRITE_ABI, functionName: "placeBuy", args: [BigInt(marketId), side === "YES", amountUnits, price] })),
      ], wallet);
  },
};

const prepareCancelOrder: McpTool = {
  name: "prepare_cancel_order",
  title: "Prepare cancelling an order",
  description: "Mainnet: prepares cancelling a wallet's open order on the position exchange. A buy order's money, or a sell order's position, goes back to the wallet. Sends nothing.",
  input: z.object({ orderId: orderIdSchema, wallet: walletSchema.describe("The wallet that placed the order."), chainId: actionChainIdSchema }),
  readOnly: false,
  async run(args, context) {
    const { chain, token, contract: exchange } = tradingChain("exchange", args.chainId);
    const wallet = getAddress(String(args.wallet));
    const orderId = BigInt(String(args.orderId));
    let order: readonly [string, bigint, boolean, boolean, bigint, bigint, bigint];
    try {
      order = await createEvmPublicClient(chain.chainId).readContract({ address: exchange, abi: EXCHANGE_ABI, functionName: "orders", args: [orderId] });
    } catch {
      throw new ToolError(`Order ${orderId} couldn't be read just now. Try again shortly.`);
    }
    const [maker, marketId, yesSide, isSell, amount, price] = order;
    if (amount === 0n || maker.toLowerCase() === "0x0000000000000000000000000000000000000000") throw new ToolError(`Order ${orderId} is no longer open: it was filled or cancelled.`);
    if (maker.toLowerCase() !== wallet.toLowerCase()) throw new ToolError(`Order ${orderId} was placed by another wallet, so only that wallet can cancel it.`);
    return signed(context, {
      action: "cancel_order", chainId: chain.chainId, orderId: orderId.toString(), marketId: marketId.toString(),
      order: `${isSell ? "Sell" : "Buy"} ${yesSide ? "YES" : "NO"}, ${formatUnits(amount, token.decimals)} at ${formatUnits(price, token.decimals)}`,
      costs: "Gas only.",
      signLink: link(context.siteUrl, `/markets/${marketId}`, { chain: chainParam(chain.chainId) }),
      ...switchNote(chain),
      howToSign: "The link opens the market. Under Trade this position, Your open orders, the person presses Cancel on this order.",
    }, () => [tx("cancel_order", `Cancel order ${orderId}`, chain.chainId, exchange, encodeFunctionData({ abi: WRITE_ABI, functionName: "cancel", args: [orderId] }))], wallet);
  },
};

const prepareParlay: McpTool = {
  name: "prepare_parlay",
  title: "Prepare a parlay",
  description: `Mainnet: prepares a rolling parlay of 2 to 5 picks on markets that close one after another. The stake goes into the first pick; each win rolls the whole payout into the next; one losing pick ends it. Stake ${STAKE_MIN} or more, plus the first pick's trading fee (2% on Asset Chain mainnet). Sends nothing.`,
  input: z.object({
    picks: z.array(z.object({ marketId: marketIdSchema, side: sideSchema })).min(2).max(5).describe("2 to 5 picks, each a market and YES or NO."),
    amount: z.string().max(24).describe("Stake in the settlement token, such as \"10\"."),
    wallet: walletSchema.optional().describe("The person's wallet, if known. Used to check their own daily limit or break."),
    chainId: actionChainIdSchema,
  }),
  readOnly: false,
  async run(args, context) {
    const { chain, manager, token, contract: parlay } = tradingChain("parlay", args.chainId);
    const picks = args.picks as Array<{ marketId: string; side: "YES" | "NO" }>;
    const stakeText = String(args.amount).trim();
    if (/\.\d{7,}$/.test(stakeText)) throw new ToolError("Use at most 6 decimal places for the stake.");
    const stakeUnits = parseTokenAmount(stakeText, token.decimals, STAKE_MIN, STAKE_MAX, token.symbol);
    const read = await Promise.all(picks.map(async (pick) => {
      const market = await openMarket(chain, manager, pick.marketId, context.now)
        .catch((error: unknown) => { throw error instanceof ToolError ? new ToolError(`Pick on market ${pick.marketId}: ${error.message}`) : error; });
      return { ...pick, question: market.question, closesAt: Number(market.closeTime) * 1000 };
    }));
    const problem = parlayProblem(read, context.now);
    if (problem) throw new ToolError(problem);
    const ordered = [...read].sort((a, b) => a.closesAt - b.closesAt);
    // Each pick pays its market's trading fee (2% on Markets V7, 1% on V6), read from the market contract.
    const feeBps = await readTradingFeeBps(chain.chainId, manager);
    const feeText = feePercent(feeBps);
    const due = stakeTotalWithFee(stakeUnits, feeBps);
    const amount = formatUnits(stakeUnits, token.decimals);
    if (typeof args.wallet === "string") await checkPlaySettings(args.wallet, Number(amount), token.decimals);
    const tokenAddress = settlementTokenAddress(chain, token.symbol);
    return signed(context, {
      action: "parlay", chainId: chain.chainId, token: token.symbol, stake: amount, totalPaid: formatUnits(due, token.decimals),
      picks: ordered.map((pick, index) => ({ order: index + 1, marketId: pick.marketId, side: pick.side, question: pick.question, closesAt: new Date(pick.closesAt).toISOString() })),
      costs: `${formatUnits(due, token.decimals)} ${token.symbol} from the person's wallet (the ${amount} stake plus the first pick's ${feeText} fee), plus gas. Each later pick's stake also pays its market's ${feeText} fee from the rolled payout. The site may ask for a token approval first.`,
      signLink: link(context.siteUrl, "/markets", { parlay: ordered.map((pick) => `${pick.marketId}${pick.side === "YES" ? "y" : "n"}`).join(","), amount, chain: chainParam(chain.chainId) }),
      ...switchNote(chain),
    }, () => [
      approveTx(chain.chainId, tokenAddress, parlay, due, `Allow the parlay contract to take the stake plus the first pick's ${feeText} fee`),
      tx("create_parlay", `Place a ${ordered.length}-pick parlay with ${amount} ${token.symbol}`, chain.chainId, parlay, encodeFunctionData({ abi: WRITE_ABI, functionName: "create", args: [ordered.map((pick) => BigInt(pick.marketId)), ordered.map((pick) => pick.side === "YES"), stakeUnits] })),
    ], typeof args.wallet === "string" ? args.wallet : null);
  },
};

const prepareParlayWithdraw: McpTool = {
  name: "prepare_parlay_withdraw",
  title: "Prepare collecting a parlay",
  description: "Mainnet: prepares collecting a finished parlay's payout. Checks the parlay is the wallet's, is done and has something to collect. Sends nothing.",
  input: z.object({ parlayId: parlayIdSchema, wallet: walletSchema, chainId: actionChainIdSchema }),
  readOnly: false,
  async run(args, context) {
    const { chain, token, contract: parlay } = tradingChain("parlay", args.chainId);
    const wallet = getAddress(String(args.wallet));
    const parlayId = BigInt(String(args.parlayId));
    let state: readonly [string, number, number, boolean, bigint, bigint];
    try {
      state = await createEvmPublicClient(chain.chainId).readContract({ address: parlay, abi: PARLAY_ABI, functionName: "parlays", args: [parlayId] });
    } catch {
      throw new ToolError(`Parlay ${parlayId} couldn't be read just now. Try again shortly.`);
    }
    const [owner, legCount, current, done, , payout] = state;
    if (owner.toLowerCase() !== wallet.toLowerCase()) throw new ToolError(`Parlay ${parlayId} isn't this wallet's.`);
    if (!done) throw new ToolError(`Parlay ${parlayId} is still running (pick ${current + 1} of ${legCount}), so there's nothing to collect yet.`);
    if (payout === 0n) throw new ToolError(`Parlay ${parlayId} ended with nothing to collect.`);
    return signed(context, {
      action: "parlay_withdraw", chainId: chain.chainId, parlayId: parlayId.toString(), token: token.symbol, toCollect: formatUnits(payout, token.decimals),
      costs: "Gas only. The payout goes straight to the person's wallet.",
      signLink: link(context.siteUrl, "/portfolio", { chain: chainParam(chain.chainId) }),
      ...switchNote(chain),
      howToSign: "The link opens Portfolio. Under My parlays, the person presses Withdraw on this parlay.",
    }, () => [tx("withdraw_parlay", `Collect parlay ${parlayId}`, chain.chainId, parlay, encodeFunctionData({ abi: WRITE_ABI, functionName: "withdraw", args: [parlayId] }))], wallet);
  },
};

export const TRADE_TOOLS: readonly McpTool[] = [prepareCashOut, prepareBuyPosition, preparePositionOrder, prepareCancelOrder, prepareParlay, prepareParlayWithdraw];

