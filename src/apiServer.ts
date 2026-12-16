import express from "express";
import { createMcpRouter, sendIcon } from "./routes/mcp.js";
import { MCP_ICON_PNG_48 } from "./mcp/icon.js";
import { apiDataFeeds, findApiDataFeed } from "./services/dataApiAccess.js";
import { DATA_FORMAT, parseHistoryRange } from "./services/dataFeeds.js";
import { cachedLatestDataValues, publicFeed, publicReading } from "./services/dataFeedPublic.js";
import { dataHistory, initializeDataFeedStore, sportResult, sportResultsOn, type StoredSportResult } from "./services/dataFeedStore.js";
import { SPORTS, parseResultDate, type Sport } from "./services/dataSportsResults.js";
import cors from "cors";
import helmet from "helmet";
import { z } from "zod";
import { isAddress } from "viem";
import { database } from "./config/database.js";
import { NETWORK, getAllowedOrigins } from "./config/network.js";
import { createRateLimiter } from "./middleware/rateLimit.js";
import { createSharedRateLimiter } from "./middleware/sharedRateLimit.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { API_DOCS_URL, requireApiKey } from "./middleware/apiKeyAuth.js";
import { initializeMarketStore, listPublishedMarkets, listPublishedMarketsForChain, getPublishedMarketByOnchainIdForChain } from "./services/marketStore.js";
import { managerScope } from "./services/currentContract.js";
import { currentManager, delayedCrowds, finalResult, oddsHistory, publicCrowd, readMarketPools, type MarketPools } from "./services/crowdOdds.js";
import { listOutcomeSummaries } from "./services/settledMarketRemoval.js";
import { poolsFor, publicMarket, type PublishedMarket } from "./services/publicMarkets.js";
import { loadReleaseCalendar, mergeReleaseCalendars } from "./services/officialReleaseCalendar.js";
import { listApprovedReleaseEntries } from "./services/releaseCalendarStore.js";
import { listScheduledReleaseEntries } from "./services/releaseSchedules.js";
import { toCsv } from "./services/csv.js";
import { listVerifiedIndicators } from "./services/verifiedIndicators.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "./config/assetOracle.js";
import { getDefaultEvmChain, getEvmChain } from "./config/chainRegistry.js";
import { initializeMarketResolutionVerificationStore } from "./services/marketResolutionVerification.js";
import { bearerToken, initializeWalletAuth, createWalletNonce, createWalletSession, readWalletSession, verifyWalletSession, verifyWalletSignature, revokeWalletSession } from "./services/walletAuth.js";
import { resolveVerifyChain } from "./services/verifyChain.js";
import { FREE_PLAN, createApiKey, getApiKeyDetails, getWalletPlan, initializeApiKeyStore, listApiKeys, recordPlanPayment, revokeApiKey, API_TERMS_URL, API_TERMS_VERSION } from "./services/apiKeys.js";
import { ALLOWED_MONTHS, API_PLANS, ENTERPRISE_FROM_MONTHLY, LAUNCH_OFFER_PLANS, PAID_PLAN_NAMES, YEARLY_PAID_MONTHS, clampFrom, formatCents, isPaidPlan, launchOffer, planAccess, priceAtomic, priceCents, type ApiPlan, type PlanAccess } from "./services/apiPlans.js";
import { getPaidSubmissionConfig } from "./services/paidSubmissionConfig.js";
import { CREDIT_PACKS, MICRO_PER_TOKEN, agentCreditsEnabled, creditBalance, formatMicro, freeCallsUsed, initializeAgentCreditStore, isCreditPack, packAtomic, recordCreditPayment } from "./services/agentCredits.js";
import { TIER_MICRO, TOOL_TIERS, freePaidCallsPerDay, mcpPaymentsEnabled } from "./mcp/payments.js";
import { getFeeTokenDecimals } from "./services/feeToken.js";
import { verifyErc20SubmissionPayment } from "./services/verifyErc20SubmissionPayment.js";
import type { SubmissionQuote } from "./services/paidSubmissionQuote.js";
import { createPublicClient, http as viemHttp } from "viem";
import verifyRouter from "./routes/verify.js";
import { openApiDocument } from "./openapi.js";
import { initializeVerifyStore } from "./services/verifyStore.js";
import { trustProxySetting } from "./services/clientOrigin.js";
import { compressResponses } from "./middleware/compressResponses.js";

/**
 * Asset Oracle developer API (v1). Read-only: published markets, their results and the evidence behind
 * each result. Runs as its own service from the same code and database as the main backend.
 * Free on testnet; paid plans start with mainnet.
 */
export const app = express();
/**
 * Every developer route lives on this router. The standalone service mounts it at "/", and the
 * main backend mounts the same router at "/api/developer", so the website needs no second server
 * (no second wake-up) and a wallet already signed in on the site does not sign again.
 */
export const developerRouter = express.Router();
app.disable("x-powered-by");
app.use(compressResponses());
// Proxies in front of the app (TRUST_PROXY; default 1, Render). See services/clientOrigin.ts.
app.set("trust proxy", trustProxySetting());
app.use(helmet());
// Browser origins use the configured frontend and network-profile allow-list. Server-to-server clients are not subject to browser CORS; v1 data still requires an API key.
const allowedOrigins = getAllowedOrigins();
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin.replace(/\/$/, ""))) return callback(null, true);
    return callback(Object.assign(new Error("Origin not allowed by CORS"), { status: 403 }));
  },
  methods: ["GET", "POST", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-API-Key", "X-Wallet-Address"],
}));
app.use(express.json({ limit: "20kb" }));
app.use(createRateLimiter({ windowMs: 60_000, max: 300 }));

developerRouter.get("/", (_req, res) => res.json({ name: "Asset Oracle API", version: "v1", network: NETWORK.label, plan: FREE_PLAN.name, docs: "/v1" }));
developerRouter.get("/health", (_req, res) => res.json({ status: "ok", network: NETWORK.label }));
// The API's OpenAPI 3.1 description, for Postman, Insomnia and client generators. No key needed.
developerRouter.get("/openapi.json", (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.json(openApiDocument());
});
developerRouter.get("/v1", (_req, res) => res.json({
  version: "v1", network: NETWORK.label, auth: "Send your key as the X-API-Key header.", openapi: "/openapi.json",
  limits: Object.fromEntries(Object.values(API_PLANS).map((plan) => [plan.name, { perMinute: plan.perMinute, perDay: plan.dailyLimit }])),
  plans: "GET /plans",
  endpoints: [
    "GET /v1/me", "GET /v1/markets?category=&limit=", "GET /v1/markets/:id", "GET /v1/markets/:id/result",
    "GET /v1/data/feeds?group=", "GET /v1/data/feeds/:id", "GET /v1/data/feeds/:id/history?from=&to=&limit=",
    "GET /v1/markets/:id/odds/history?from=&to=&limit=", "GET /v1/outcomes?since=&limit=", "GET /v1/calendar?days=",
    "GET /v1/data/indicators?since=&limit=&format=",
    "GET /v1/data/sports/:sport/results?date=&competition=", "GET /v1/data/sports/:sport/results/:matchId",
  ],
  formats: "History endpoints also return CSV with ?format=csv.",
}));

// ---- Key management: the wallet owner signs once, then manages keys with that session ----
const keyAuthLocal = createRateLimiter({ windowMs: 60_000, max: 30, message: "Too many key requests. Wait a minute and try again." });
// Also shared across instances through the database, because key and session routes are sensitive.
const keyAuthShared = createSharedRateLimiter({ name: "developer-keys", windowMs: 60_000, max: 30, message: "Too many key requests. Wait a minute and try again.", db: database });
// One handler (not an array) so Express keeps inferring the route handlers' types.
const keyAuth: express.RequestHandler = (req, res, next) => {
  void keyAuthLocal(req, res, (error?: unknown) => (error ? next(error) : keyAuthShared(req, res, next)));
};
const addr = z.string().refine(isAddress, "Invalid wallet address");

developerRouter.post("/keys/nonce", keyAuth, async (req, res, next) => {
  try {
    const r = z.object({ address: addr, chainId: z.number().int().positive().optional() }).safeParse(req.body);
    if (!r.success) return res.status(400).json({ error: "A valid wallet address and optional chain ID are required" });
    const chain = resolveVerifyChain({ body: req.body, header: req.header("x-chain-id") });
    const { nonce, message } = await createWalletNonce(r.data.address, req.header("origin"), chain.chainId);
    return res.json({ nonce, message });
  } catch (e) { return next(e); }
});

developerRouter.post("/keys/session", keyAuth, async (req, res, next) => {
  try {
    const r = z.object({ address: addr, message: z.string().min(1), signature: z.string().regex(/^0x[0-9a-fA-F]+$/), chainId: z.number().int().positive().optional() }).safeParse(req.body);
    if (!r.success) return res.status(400).json({ error: "Valid wallet authentication is required" });
    if (!await verifyWalletSignature(r.data.address, r.data.signature as `0x${string}`, r.data.message, r.data.chainId)) {
      return res.status(401).json({ error: "Wallet verification failed. Request a new nonce and sign again." });
    }
    const session = await createWalletSession(r.data.address, { chainId: r.data.chainId ?? NETWORK.chainId });
    return res.status(201).json({ address: r.data.address, token: session.token, expiresAt: session.expiresAt });
  } catch (e) { return next(e); }
});

const walletSession: express.RequestHandler = async (req, res, next) => {
  try {
    const token = bearerToken(req.header("authorization"));
    const address = (req.header("x-wallet-address") ?? "").trim();
    if (!isAddress(address) || !await verifyWalletSession(token, address)) {
      return res.status(401).json({ error: "Sign in with your wallet first." });
    }
    res.locals.wallet = address.toLowerCase();
    return next();
  } catch (e) { return next(e); }
};

developerRouter.post("/keys/session/revoke", keyAuth, async (req, res, next) => {
  try {
    const address = String(req.header("x-wallet-address") ?? "").trim();
    const token = bearerToken(req.header("authorization"));
    if (!isAddress(address) || !token || !await readWalletSession(token, address)) {
      return res.status(401).json({ error: "Wallet session is not valid." });
    }
    await revokeWalletSession(token, address);
    return res.json({ revoked: true });
  } catch (e) { return next(e); }
});

developerRouter.get("/keys", keyAuth, walletSession, async (_req, res, next) => {
  try {
    const current = await getWalletPlan(res.locals.wallet);
    res.json({ plan: current.plan, planExpiresAt: current.expiresAt, keys: await listApiKeys(res.locals.wallet) });
  } catch (e) { next(e); }
});

// ---- Paid plans: pay in the network's stablecoin from your own wallet, then send the transaction hash ----
/** Paid plans are sold only when switched on (API_PAID_PLANS_ENABLED=true) and the Treasury and token are known. */
function paidPlansConfig() {
  const config = getPaidSubmissionConfig();
  const decimals = getFeeTokenDecimals();
  const reasons: string[] = [];
  if (process.env.API_PAID_PLANS_ENABLED !== "true") reasons.push("Paid API plans are not switched on.");
  if (!config.treasuryAddress) reasons.push("The Treasury address is not configured.");
  if (decimals === null) reasons.push(`${NETWORK.feeToken.symbol} decimals have not been read on-chain yet.`);
  return { enabled: reasons.length === 0, reasons, treasury: config.treasuryAddress, decimals, rpcUrl: config.rpcUrl };
}
/** A payment older than this cannot be used to buy a plan (it must be made for this purchase). */
const PLAN_PAYMENT_MAX_AGE_MS = 24 * 3_600_000;

developerRouter.get("/plans", (_req, res) => {
  const config = paidPlansConfig();
  const now = Date.now();
  const offer = launchOffer();
  res.json({
    enabled: config.enabled,
    network: NETWORK.label,
    chainId: NETWORK.chainId,
    token: { symbol: NETWORK.feeToken.symbol, address: NETWORK.feeToken.address, decimals: config.decimals },
    treasury: config.enabled ? config.treasury : null,
    months: ALLOWED_MONTHS,
    plans: Object.values(API_PLANS).map((plan) => ({
      ...plan,
      access: planAccess(plan.name),
      // The exact total for each length, after the yearly saving and any launch offer running now.
      prices: isPaidPlan(plan.name) ? Object.fromEntries(ALLOWED_MONTHS.map((months) => {
        const cents = priceCents(plan.name as never, months, now, API_PLANS, offer);
        return [months, {
          amount: formatCents(cents),
          amountAtomic: config.decimals === null ? null : priceAtomic(plan.name as never, months, config.decimals, now, API_PLANS, offer).toString(),
        }];
      })) : null,
    })),
    yearly: { months: 12, charged: YEARLY_PAID_MONTHS, note: "12 months cost 10: two months free." },
    launchOffer: offer && now <= offer.until ? { percent: offer.percent, until: new Date(offer.until).toISOString(), plans: LAUNCH_OFFER_PLANS } : null,
    enterprise: { label: "Enterprise", contact: "support@assetoracleapp.xyz", note: `Bulk history, the right to republish our data, and custom feeds. From ${ENTERPRISE_FROM_MONTHLY} ${NETWORK.feeToken.symbol} a month, priced per agreement.`, fromMonthly: ENTERPRISE_FROM_MONTHLY },
    note: "Prices are per 30 days in the token shown. Buying the same plan again extends it; switching plans starts a new period now.",
  });
});

developerRouter.post("/keys/plan", keyAuth, walletSession, async (req, res, next) => {
  try {
    const config = paidPlansConfig();
    if (!config.enabled || !config.treasury || config.decimals === null) {
      return res.status(503).json({ error: "Paid plans are not available yet.", reasons: config.reasons });
    }
    const body = z.object({
      plan: z.enum(PAID_PLAN_NAMES),
      months: z.number().int().refine((value) => (ALLOWED_MONTHS as readonly number[]).includes(value), "Choose 1, 3, 6 or 12 months."),
      txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
    }).safeParse(req.body);
    if (!body.success || !isPaidPlan(body.data.plan)) return res.status(400).json({ error: "Choose a plan, a number of months, and give the payment transaction hash." });
    const now = Date.now();
    const decimals = config.decimals;
    const offer = launchOffer();
    // The price today, and, if a launch offer ended in the last 24 hours, the offer price too (for a payment sent
    // before it ended; the block time is checked below).
    const amounts: Array<{ atomic: bigint; offerUntil: number | null }> = [{ atomic: priceAtomic(body.data.plan, body.data.months, decimals, now, API_PLANS, offer), offerUntil: null }];
    if (offer && now > offer.until && now - offer.until <= PLAN_PAYMENT_MAX_AGE_MS) {
      const offerPrice = priceAtomic(body.data.plan, body.data.months, decimals, offer.until, API_PLANS, offer);
      if (offerPrice !== amounts[0].atomic) amounts.push({ atomic: offerPrice, offerUntil: offer.until });
    }
    // Same checks as paid proposals: success, sent by this wallet, to the stablecoin, an exact Transfer of the price
    // to the Treasury, and enough confirmations.
    let verified;
    const errors: unknown[] = [];
    for (const candidate of amounts) {
      try {
        const checked = await verifyErc20SubmissionPayment({
          rpcUrl: config.rpcUrl,
          expectedChainId: NETWORK.chainId,
          minimumConfirmations: Math.max(1, Number(process.env.API_PLAN_MIN_CONFIRMATIONS) || 3),
          transactionHash: body.data.txHash,
          authenticatedWallet: res.locals.wallet,
          treasuryAddress: config.treasury,
          quote: {
            tokenAddress: NETWORK.feeToken.address as `0x${string}`, tokenDecimals: decimals,
            amountAtomic: candidate.atomic.toString(), expiresAtMs: now,
          } as unknown as SubmissionQuote,
        });
        const client = createPublicClient({ transport: viemHttp(config.rpcUrl) });
        const block = await client.getBlock({ blockNumber: checked.blockNumber });
        const paidAt = Number(block.timestamp) * 1000;
        if (now - paidAt > PLAN_PAYMENT_MAX_AGE_MS) {
          return res.status(400).json({ error: "That payment is more than 24 hours old. Send a new payment for this plan." });
        }
        if (candidate.offerUntil !== null && paidAt > candidate.offerUntil) {
          return res.status(400).json({ error: "The launch offer had ended when this payment was sent. Send the difference as a new payment or contact support." });
        }
        verified = checked;
        break;
      } catch (error) {
        errors.push(error);
      }
    }
    if (!verified) {
      // Report a "waiting for confirmations" error first (the site retries on it), otherwise the check against today's price.
      const messages = errors.map((error) => error instanceof Error ? error.message : "The payment could not be verified.");
      return res.status(400).json({ error: messages.find((message) => /confirmation/i.test(message)) ?? messages[0] ?? "The payment could not be verified." });
    }
    const saved = await recordPlanPayment({
      wallet: res.locals.wallet, plan: body.data.plan, months: body.data.months, chainId: NETWORK.chainId,
      txHash: verified.transactionHash, tokenAddress: verified.tokenAddress, amountAtomic: verified.amountAtomic,
    });
    if ("duplicate" in saved) return res.status(409).json({ error: "This payment has already been used for a plan." });
    return res.status(201).json({ plan: API_PLANS[body.data.plan], planExpiresAt: saved.expiresAt });
  } catch (e) { return next(e); }
});
// ---- Agent credits: prepaid balance for the MCP connector's paid tools (see mcp/payments.ts) ----
/** Credits are sold when switched on (AGENT_CREDITS_ENABLED; default on for testnet) and the Treasury and token are known. */
function agentCreditsConfig() {
  const config = getPaidSubmissionConfig();
  const decimals = getFeeTokenDecimals();
  const reasons: string[] = [];
  if (!agentCreditsEnabled()) reasons.push("Agent credits are not switched on.");
  if (!config.treasuryAddress) reasons.push("The Treasury address is not configured.");
  if (decimals === null) reasons.push(`${NETWORK.feeToken.symbol} decimals have not been read on-chain yet.`);
  return { enabled: reasons.length === 0, reasons, treasury: config.treasuryAddress, decimals, rpcUrl: config.rpcUrl };
}

developerRouter.get("/credits", (_req, res) => {
  const config = agentCreditsConfig();
  const symbol = NETWORK.feeToken.symbol;
  res.json({
    enabled: config.enabled,
    paymentsOn: mcpPaymentsEnabled(),
    network: NETWORK.label,
    chainId: NETWORK.chainId,
    token: { symbol, address: NETWORK.feeToken.address, decimals: config.decimals },
    treasury: config.enabled ? config.treasury : null,
    packs: CREDIT_PACKS.map((pack) => ({ amount: String(pack), amountAtomic: config.decimals === null ? null : packAtomic(pack, config.decimals).toString() })),
    prices: Object.fromEntries((["light", "standard", "premium"] as const).map((tier) => [tier, {
      amount: formatMicro(TIER_MICRO[tier]),
      tools: Object.entries(TOOL_TIERS).filter(([, value]) => value === tier).map(([name]) => name),
    }])),
    freeCallsPerDay: freePaidCallsPerDay(),
    note: "Credits pay for the AI connector's paid tools, from the wallet behind the agent's API key. A key on a paid plan covers them within the plan's daily requests. Credits don't expire and aren't refunded.",
  });
});

developerRouter.get("/keys/credits", keyAuth, walletSession, async (_req, res, next) => {
  try {
    const balance = await creditBalance(res.locals.wallet);
    const perDay = freePaidCallsPerDay();
    const used = await freeCallsUsed(`w:${res.locals.wallet}`);
    res.json({ balance: formatMicro(balance), symbol: NETWORK.feeToken.symbol, freeCallsPerDay: perDay, freeCallsLeftToday: Math.max(0, perDay - used) });
  } catch (e) { next(e); }
});

developerRouter.post("/keys/credits", keyAuth, walletSession, async (req, res, next) => {
  try {
    const config = agentCreditsConfig();
    if (!config.enabled || !config.treasury || config.decimals === null) {
      return res.status(503).json({ error: "Agent credits are not available yet.", reasons: config.reasons });
    }
    const body = z.object({ pack: z.number(), txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }).safeParse(req.body);
    if (!body.success || !isCreditPack(body.data.pack)) {
      return res.status(400).json({ error: `Choose a pack (${CREDIT_PACKS.join(", ")} ${NETWORK.feeToken.symbol}) and give the payment transaction hash.` });
    }
    const now = Date.now();
    let verified;
    try {
      // Same checks as a plan: success, sent by this wallet, an exact Transfer of the pack to the Treasury, confirmations.
      verified = await verifyErc20SubmissionPayment({
        rpcUrl: config.rpcUrl,
        expectedChainId: NETWORK.chainId,
        minimumConfirmations: Math.max(1, Number(process.env.API_PLAN_MIN_CONFIRMATIONS) || 3),
        transactionHash: body.data.txHash,
        authenticatedWallet: res.locals.wallet,
        treasuryAddress: config.treasury,
        quote: {
          tokenAddress: NETWORK.feeToken.address as `0x${string}`, tokenDecimals: config.decimals,
          amountAtomic: packAtomic(body.data.pack, config.decimals).toString(), expiresAtMs: now,
        } as unknown as SubmissionQuote,
      });
      const client = createPublicClient({ transport: viemHttp(config.rpcUrl) });
      const block = await client.getBlock({ blockNumber: verified.blockNumber });
      if (now - Number(block.timestamp) * 1000 > PLAN_PAYMENT_MAX_AGE_MS) {
        return res.status(400).json({ error: "That payment is more than 24 hours old. Send a new payment for these credits." });
      }
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : "The payment could not be verified." });
    }
    const saved = await recordCreditPayment({
      wallet: res.locals.wallet, chainId: NETWORK.chainId, txHash: verified.transactionHash,
      tokenAddress: verified.tokenAddress, amountAtomic: verified.amountAtomic, creditedMicro: BigInt(body.data.pack) * MICRO_PER_TOKEN,
    });
    if ("duplicate" in saved) return res.status(409).json({ error: "This payment has already been used." });
    return res.status(201).json({ added: String(body.data.pack), balance: formatMicro(saved.balanceMicro), symbol: NETWORK.feeToken.symbol });
  } catch (e) { return next(e); }
});

developerRouter.post("/keys", keyAuth, walletSession, async (req, res, next) => {
  try {
    const label = typeof req.body?.label === "string" ? req.body.label.trim() : "";
    if (req.body?.acceptedTerms !== API_TERMS_VERSION) {
      return res.status(400).json({ error: `Accept the API Terms of Use (${API_TERMS_VERSION}) to create a key: ${API_TERMS_URL}`, code: "TERMS_NOT_ACCEPTED" });
    }
    const made = await createApiKey(res.locals.wallet, label);
    if (!made) {
      const { plan } = await getWalletPlan(res.locals.wallet);
      return res.status(409).json({ error: `You already have ${plan.maxKeysPerWallet} active keys on the ${plan.label} plan. Revoke one first.` });
    }
    return res.status(201).json({ key: made.key, note: "Copy this key now. It is shown only once.", ...made.record });
  } catch (e) { return next(e); }
});
developerRouter.delete("/keys/:id", keyAuth, walletSession, async (req, res, next) => {
  try {
    const ok = await revokeApiKey(res.locals.wallet, String(req.params.id));
    return ok ? res.json({ revoked: true }) : res.status(404).json({ error: "Key not found." });
  } catch (e) { return next(e); }
});

// ---- Data: read-only, key required ----
const v1 = express.Router();
v1.use(requireApiKey);

/** What the calling key's plan may see (set by requireApiKey). Testnet: everything. */
function accessFor(res: express.Response): PlanAccess {
  const plan = (res.locals.apiUsage?.plan as ApiPlan | undefined)?.name ?? "free";
  return planAccess(plan);
}

/** Moves a requested start forward to the plan's history window and says so in a header. */
function windowFrom(res: express.Response, requested: Date, access: PlanAccess): Date {
  const from = clampFrom(requested, access, Date.now());
  if (from.getTime() !== requested.getTime()) {
    res.setHeader("X-API-History-Limited", `${access.historyDays} days on your plan; earlier data needs a paid plan.`);
  }
  return from;
}

/** Live crowd odds, or (plans with a delay) the odds as they were then. */
async function crowdsFor(res: express.Response, markets: readonly PublishedMarket[], pools: ReadonlyArray<MarketPools | null>, chainId = getDefaultEvmChain().chainId) {
  const access = accessFor(res);
  if (access.oddsDelayMinutes === 0) return { crowds: pools.map((p) => publicCrowd(p)), delay: 0 };
  const manager = currentManager(chainId);
  const ids = markets.map((m) => m.onchainMarketId).filter((id): id is string => Boolean(id));
  const delayed = manager ? await delayedCrowds(manager, ids, access.oddsDelayMinutes, Date.now(), chainId).catch(() => new Map()) : new Map();
  return {
    crowds: markets.map((m, index) => finalResult(pools[index] ?? { outcome: 0, status: 0 }) ? publicCrowd(pools[index]) : (m.onchainMarketId ? delayed.get(m.onchainMarketId) ?? null : null)),
    delay: access.oddsDelayMinutes,
  };
}
// Asset Oracle Verify pilot. The key is already checked above; pilot access rules live in the router.
v1.use("/verify", verifyRouter);

// The calling key: its plan, limits and today's usage (this request included).
v1.get("/me", async (_req, res, next) => {
  try {
    const details = await getApiKeyDetails(String(res.locals.apiKeyId ?? ""));
    const usage = res.locals.apiUsage as { plan: typeof FREE_PLAN; usedToday: number; dailyLimit: number; usedThisMinute: number };
    res.json({
      key: details ? { prefix: details.prefix, label: details.label, wallet: details.wallet, createdAt: details.createdAt, termsVersion: details.termsVersion } : null,
      plan: { name: usage.plan.name, label: usage.plan.label, perMinute: usage.plan.perMinute, perDay: usage.dailyLimit },
      usage: { today: usage.usedToday, thisMinute: usage.usedThisMinute, dayResetsAt: "00:00 UTC" },
      network: NETWORK.label,
      terms: API_TERMS_URL,
    });
  } catch (e) { next(e); }
});

v1.get("/markets", async (req, res, next) => {
  try {
    const chainId = Number(req.query.chainId ?? getDefaultEvmChain().chainId);
    if (!Number.isSafeInteger(chainId) || !getEvmChain(chainId)) {
      return res.status(400).json({ error: "Unsupported or disabled EVM chainId.", code: "UNSUPPORTED_CHAIN" });
    }
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const category = typeof req.query.category === "string" ? req.query.category.toLowerCase() : "";
    const rows = await listPublishedMarketsForChain({ chainId, limit, ...(category ? { category } : {}) });
    const pools = await poolsFor(rows);
    const { crowds, delay } = await crowdsFor(res, rows, pools, chainId);
    res.json({
      chainId,
      count: rows.length,
      ...(delay ? { crowdDelayMinutes: delay } : {}),
      markets: rows.map((row, index) => ({ ...publicMarket(row, pools[index]), crowd: crowds[index] })),
    });
  } catch (e) { next(e); }
});

v1.get("/markets/:id", async (req, res, next) => {
  try {
    if (!/^[1-9][0-9]{0,77}$/.test(req.params.id)) return res.status(400).json({ error: "Invalid market ID." });
    const chainId = Number(req.query.chainId ?? getDefaultEvmChain().chainId);
    if (!Number.isSafeInteger(chainId) || !getEvmChain(chainId)) {
      return res.status(400).json({ error: "Unsupported or disabled EVM chainId.", code: "UNSUPPORTED_CHAIN" });
    }
    const market = await getPublishedMarketByOnchainIdForChain({ chainId, marketId: req.params.id });
    if (!market) return res.status(404).json({ error: "Market not found." });
    const [pools] = await poolsFor([market]);
    const { crowds, delay } = await crowdsFor(res, [market], [pools], chainId);
    return res.json({ chainId, ...publicMarket(market, pools), crowd: crowds[0], ...(delay ? { crowdDelayMinutes: delay } : {}) });
  } catch (e) { return next(e); }
});

function sendCsv(res: express.Response, name: string, columns: readonly string[], rows: ReadonlyArray<Record<string, unknown>>) {
  res.setHeader("Content-Disposition", `attachment; filename="${name.replace(/[^a-z0-9._-]/gi, "_")}.csv"`);
  return res.type("text/csv").send(toCsv(columns, rows));
}

// The crowd's probability of YES over time, recorded hourly while the market is open (mainnet).
v1.get("/markets/:id/odds/history", async (req, res, next) => {
  try {
    const id = req.params.id;
    if (!/^[1-9][0-9]{0,77}$/.test(id)) return res.status(400).json({ error: "Invalid market ID.", code: "INVALID_REQUEST" });
    const chainId = Number(req.query.chainId ?? getDefaultEvmChain().chainId);
    if (!Number.isSafeInteger(chainId) || !getEvmChain(chainId)) return res.status(400).json({ error: "Unsupported or disabled EVM chainId.", code: "UNSUPPORTED_CHAIN" });
    const market = await getPublishedMarketByOnchainIdForChain({ chainId, marketId: id });
    if (!market?.onchainManagerAddress) return res.status(404).json({ error: "Market not found.", code: "NOT_FOUND" });
    const range = parseHistoryRange(req.query, Date.now());
    if (!range.ok) return res.status(400).json({ error: range.error, code: "INVALID_REQUEST" });
    const access = accessFor(res);
    const latest = new Date(Date.now() - access.oddsDelayMinutes * 60_000);
    const to = range.to > latest ? latest : range.to;
    const from = windowFrom(res, range.from, access);
    range.from = from > to ? to : from;
    range.to = to;
    const points = await oddsHistory(market.onchainManagerAddress, id, range.from, range.to, range.limit, chainId);
    if (req.query.format === "csv") return sendCsv(res, `market-${id}-odds`, ["at", "probabilityYes", "yesPool", "noPool"], points);
    return res.json({ id, chainId, question: market.question, from: range.from.toISOString(), to: range.to.toISOString(), count: points.length, points });
  } catch (e) { return next(e); }
});

// Settled markets on the current contract, newest first: the final result, the crowd's last odds and the evidence.
v1.get("/outcomes", async (req, res, next) => {
  try {
    const manager = currentManager();
    if (!manager) return res.json({ count: 0, outcomes: [] });
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const asked = req.query.since === undefined ? new Date(Date.now() - 30 * 86_400_000) : new Date(String(req.query.since));
    if (Number.isNaN(asked.getTime())) return res.status(400).json({ error: "since must be an ISO 8601 date.", code: "INVALID_REQUEST" });
    const since = windowFrom(res, asked, accessFor(res));
    const rows = await database.query<{ id: string; onchain_market_id: string; question: string; category: string; closesAt: Date }>(
      `SELECT p.id, p.onchain_market_id, p.question, p.category, p."closesAt" FROM market_proposals p
       WHERE p.status = 'APPROVED' AND p.visibility = 'PUBLIC' AND p.onchain_chain_id = ${NETWORK.chainId}
         AND lower(p.onchain_manager_address) = $1 AND p.onchain_market_id ~ '^[1-9][0-9]*$'
         AND p."closesAt" <= NOW() AND p."closesAt" >= $2
       ORDER BY p."closesAt" DESC LIMIT $3`,
      [manager.toLowerCase(), since, Math.min(300, limit * 3)],
    );
    const evidence = rows.rows.length === 0 ? new Map() : new Map((await database.query<{ proposal_id: string; provider: string; source_url: string; observed_value: string; evidence_hash: string; retrieved_at: Date }>(
      "SELECT proposal_id, provider, source_url, observed_value::text, evidence_hash, retrieved_at FROM market_resolution_recommendations WHERE proposal_id = ANY($1::uuid[])",
      [rows.rows.map((row) => row.id)],
    )).rows.map((row) => [row.proposal_id, row]));
    const outcomes: unknown[] = [];
    for (const row of rows.rows) {
      if (outcomes.length >= limit) break;
      const pools = await readMarketPools(manager, row.onchain_market_id);
      const result = pools ? finalResult(pools) : null;
      if (!pools || !result) continue;
      const e = evidence.get(row.id);
      outcomes.push({
        id: row.onchain_market_id, question: row.question, category: row.category,
        closedAt: new Date(row.closesAt).toISOString(), settledAt: pools.resolvedAt ? new Date(pools.resolvedAt).toISOString() : null,
        result, crowd: publicCrowd(pools),
        evidence: e ? { provider: e.provider, sourceUrl: e.source_url, observedValue: Number(e.observed_value), retrievedAt: new Date(e.retrieved_at).toISOString(), evidenceHash: e.evidence_hash } : null,
      });
    }
    // Markets removed from the site 30 days after settlement still appear here, from their kept summary.
    if (outcomes.length < limit) {
      const kept = await listOutcomeSummaries(manager, since, limit - outcomes.length).catch(() => []);
      const shown = new Set(outcomes.map((item) => (item as { id: string }).id));
      for (const item of kept) if (!shown.has(item.id)) outcomes.push(item);
      outcomes.sort((a, b) => String((b as { closedAt: string }).closedAt).localeCompare(String((a as { closedAt: string }).closedAt)));
    }
    return res.json({ contract: { chainId: NETWORK.chainId, manager }, since: since.toISOString(), count: outcomes.length, outcomes });
  } catch (e) { return next(e); }
});

// Upcoming official releases Asset Oracle makes markets on (central-bank decisions, inflation releases, ...).
v1.get("/calendar", async (req, res, next) => {
  try {
    const days = Math.min(366, Math.max(1, Number(req.query.days) || 90));
    let entries = loadReleaseCalendar();
    try { entries = mergeReleaseCalendars(entries, await listApprovedReleaseEntries(), await listScheduledReleaseEntries()); } catch { /* the file alone */ }
    const now = Date.now();
    const upcoming = entries.filter((entry) => entry.at >= now && entry.at <= now + days * 86_400_000)
      .map((entry) => ({ event: entry.event, at: new Date(entry.at).toISOString(), period: entry.period, source: entry.source, ...(entry.note ? { note: entry.note } : {}) }));
    return res.json({ days, count: upcoming.length, releases: upcoming });
  } catch (e) { return next(e); }
});

v1.get("/markets/:id/result", async (req, res, next) => {
  try {
    const id = req.params.id;
    if (!/^[1-9][0-9]{0,77}$/.test(id)) return res.status(400).json({ error: "Invalid market ID." });
    // Market numbers restart on each new contract: match the named or current contract, newest first.
    const scope = managerScope(req.query.manager, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS, 2);
    const p = await database.query(
      `SELECT id, onchain_manager_address FROM market_proposals WHERE onchain_market_id=$1 AND onchain_chain_id=${NETWORK.chainId} AND status='APPROVED' AND visibility='PUBLIC'${scope.sql} ORDER BY "submittedAt" DESC LIMIT 1`, [id, ...scope.values]);
    if (!p.rows[0]) return res.status(404).json({ error: "Market not found." });
    const [rec, votes, txs] = await Promise.all([
      database.query("SELECT provider, source_url, retrieved_at, metric, observed_value, comparison, target_value, proposed_outcome, evidence_hash, status FROM market_resolution_recommendations WHERE proposal_id=$1", [p.rows[0].id]),
      database.query(`SELECT validator_address, outcome, source_url, transaction_hash, recorded_at FROM validator_source_links WHERE chain_id=${NETWORK.chainId} AND manager_address=lower($1) AND market_id=$2 ORDER BY recorded_at ASC`, [p.rows[0].onchain_manager_address, id]),
      database.query(`SELECT transaction_type, transaction_hash, recorded_at FROM market_lifecycle_transactions WHERE chain_id=${NETWORK.chainId} AND manager_address=lower($1) AND market_id=$2 ORDER BY recorded_at ASC`, [p.rows[0].onchain_manager_address, id]),
    ]);
    const r = rec.rows[0];
    if (!r) return res.json({ id, status: "AWAITING_EVIDENCE", evidence: null });
    const fin = txs.rows.find((x: any) => x.transaction_type === "FINALIZATION");
    const name = (n: number) => (n === 1 ? "YES" : n === 2 ? "NO" : "INVALID");
    return res.json({
      id, status: fin ? "FINALIZED" : "AWAITING_FINALIZATION",
      evidence: {
        provider: r.provider, sourceUrl: r.source_url, retrievedAt: new Date(r.retrieved_at).toISOString(),
        metric: r.metric, observedValue: Number(r.observed_value), comparison: r.comparison, targetValue: Number(r.target_value),
        proposedOutcome: r.proposed_outcome, evidenceHash: r.evidence_hash,
      },
      validators: votes.rows.map((x: any) => ({ address: x.validator_address, outcome: name(Number(x.outcome)), sourceUrl: x.source_url, transaction: x.transaction_hash, recordedAt: new Date(x.recorded_at).toISOString() })),
      finalization: fin ? { transaction: fin.transaction_hash, recordedAt: new Date(fin.recorded_at).toISOString() } : null,
    });
  } catch (e) { return next(e); }
});

// ---- Asset Oracle Data: the feeds and their readings ----
v1.get("/data/feeds", async (req, res, next) => {
  try {
    const group = typeof req.query.group === "string" ? req.query.group.trim().toLowerCase() : "";
    const latest = await cachedLatestDataValues();
    const feeds = apiDataFeeds.filter((feed) => !group || feed.group.toLowerCase() === group);
    res.json({ format: DATA_FORMAT, count: feeds.length, feeds: feeds.map((feed) => publicFeed(feed, latest.get(feed.id))) });
  } catch (e) { next(e); }
});

v1.get("/data/feeds/:id", async (req, res, next) => {
  try {
    const feed = findApiDataFeed(String(req.params.id));
    if (!feed) return res.status(404).json({ error: "Feed not found. GET /v1/data/feeds lists them.", code: "NOT_FOUND" });
    const latest = await cachedLatestDataValues();
    return res.json({ format: DATA_FORMAT, ...publicFeed(feed, latest.get(feed.id)) });
  } catch (e) { return next(e); }
});

v1.get("/data/feeds/:id/history", async (req, res, next) => {
  try {
    const feed = findApiDataFeed(String(req.params.id));
    if (!feed) return res.status(404).json({ error: "Feed not found. GET /v1/data/feeds lists them.", code: "NOT_FOUND" });
    const range = parseHistoryRange(req.query, Date.now());
    if (!range.ok) return res.status(400).json({ error: range.error, code: "INVALID_REQUEST" });
    range.from = windowFrom(res, range.from, accessFor(res));
    if (range.from > range.to) range.from = range.to;
    const points = await dataHistory(feed.id, range.from, range.to, range.limit);
    if (req.query.format === "csv") {
      return sendCsv(res, `${feed.id}-history`, ["observedAt", "value", "unit", "provider", "sourceUrl", "retrievedAt", "contentHash"], points.map(publicReading));
    }
    return res.json({
      format: DATA_FORMAT, id: feed.id, name: feed.name, unit: feed.unit,
      from: range.from.toISOString(), to: range.to.toISOString(), count: points.length, points: points.map(publicReading),
    });
  } catch (e) { return next(e); }
});

// Verified African Indicators: official figures that at least three validators read on the publisher's own page.
v1.get("/data/indicators", async (req, res, next) => {
  try {
    const manager = currentManager();
    if (!manager) return res.json({ format: DATA_FORMAT, count: 0, indicators: [] });
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
    const asked = req.query.since === undefined ? new Date(Date.now() - 365 * 86_400_000) : new Date(String(req.query.since));
    if (Number.isNaN(asked.getTime())) return res.status(400).json({ error: "since must be an ISO 8601 date.", code: "INVALID_REQUEST" });
    const access = accessFor(res);
    const since = windowFrom(res, asked, access);
    // Plans with a delay see a figure once it has been published for that long.
    const shownBefore = Date.now() - access.indicatorDelayHours * 3_600_000;
    const indicators = (await listVerifiedIndicators(manager, since, limit))
      .filter((item) => access.indicatorDelayHours === 0 || Date.parse(item.recordedAt) <= shownBefore);
    if (access.indicatorDelayHours) res.setHeader("X-API-Delay", `Indicators appear ${access.indicatorDelayHours} hours after they are verified on your plan.`);
    if (req.query.format === "csv") {
      return sendCsv(res, "verified-african-indicators", ["marketId", "question", "closedAt", "value", "validatorsAgreeing", "sources", "recordedAt"],
        indicators.map((item) => ({ ...item, sources: item.sources.join(" ") })));
    }
    return res.json({ format: DATA_FORMAT, since: since.toISOString(), count: indicators.length, indicators });
  } catch (e) { return next(e); }
});

function publicSportResult(result: StoredSportResult) {
  return {
    sport: result.sport, matchId: result.matchId, competition: result.competition, kickoff: result.kickoff,
    homeTeam: result.homeTeam, awayTeam: result.awayTeam, homeScore: result.homeScore, awayScore: result.awayScore,
    finalHomeScore: result.finalHomeScore, finalAwayScore: result.finalAwayScore, decidedIn: result.decidedIn,
    provider: result.provider, sourceUrl: result.sourceUrl, retrievedAt: result.retrievedAt,
    contentHash: result.contentHash, fingerprint: result.fingerprint, payload: result.payload,
  };
}

function sportParam(value: string): Sport | null {
  return (SPORTS as readonly string[]).includes(value) ? value as Sport : null;
}

v1.get("/data/sports/:sport/results", async (req, res, next) => {
  try {
    const sport = sportParam(String(req.params.sport));
    if (!sport) return res.status(404).json({ error: `Unknown sport. Use one of: ${SPORTS.join(", ")}.`, code: "NOT_FOUND" });
    const date = parseResultDate(req.query.date, Date.now());
    if (!date) return res.status(400).json({ error: "date must be YYYY-MM-DD (UTC).", code: "INVALID_REQUEST" });
    const sportAccess = accessFor(res);
    if (sportAccess.historyDays !== null && Date.parse(`${date}T23:59:59Z`) < Date.now() - sportAccess.historyDays * 86_400_000) {
      return res.status(403).json({ error: `Results older than ${sportAccess.historyDays} days need a paid plan.`, code: "PLAN_HISTORY_LIMIT" });
    }
    const competition = typeof req.query.competition === "string" && req.query.competition.trim() ? req.query.competition.trim().slice(0, 80) : undefined;
    const results = await sportResultsOn(sport, date, competition);
    return res.json({ format: DATA_FORMAT, sport, date, count: results.length, results: results.map(publicSportResult) });
  } catch (e) { return next(e); }
});

v1.get("/data/sports/:sport/results/:matchId", async (req, res, next) => {
  try {
    const sport = sportParam(String(req.params.sport));
    const matchId = Number(req.params.matchId);
    if (!sport) return res.status(404).json({ error: `Unknown sport. Use one of: ${SPORTS.join(", ")}.`, code: "NOT_FOUND" });
    if (!Number.isInteger(matchId) || matchId < 1) return res.status(400).json({ error: "matchId must be a positive whole number.", code: "INVALID_REQUEST" });
    const result = await sportResult(sport, matchId);
    if (!result) return res.status(404).json({ error: "No final result for that game yet.", code: "NOT_FOUND" });
    return res.json({ format: DATA_FORMAT, ...publicSportResult(result) });
  } catch (e) { return next(e); }
});

developerRouter.use("/v1", v1);

// The MCP connector for AI agents, so it also answers when the developer API's address points at this standalone
// service rather than the main backend. Same switch (MCP_ENABLED) and limits as on the main backend.
app.use("/mcp", createMcpRouter());
app.get("/favicon.ico", (_req, res) => sendIcon(res, MCP_ICON_PNG_48));
app.use(developerRouter);
app.use((_req, res) => res.status(404).json({ error: "Endpoint not found", code: "NOT_FOUND", docs: API_DOCS_URL }));
app.use(errorHandler);

async function start(): Promise<void> {
  await initializeMarketStore();
  await initializeMarketResolutionVerificationStore();
  await initializeWalletAuth();
  await initializeApiKeyStore();
  await initializeAgentCreditStore();
  await initializeVerifyStore();
  await initializeDataFeedStore();
  const port = Number(process.env.PORT) || 3000;
  const server = app.listen(port, "0.0.0.0", () => console.log(`Asset Oracle developer API on port ${port} (${NETWORK.label})`));
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
}

if (process.argv[1] && /apiServer\.(js|ts)$/.test(process.argv[1])) {
  start().catch((error) => { console.error("Developer API failed to start:", error instanceof Error ? error.message : error); process.exit(1); });
}
