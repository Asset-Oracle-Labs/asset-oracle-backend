import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import healthRouter from "./routes/health.js";
import chainAdminRouter from "./routes/chainAdmin.js";
import ownerDatabaseRouter from "./routes/ownerDatabase.js";
import ownerValidationRouter from "./routes/ownerValidation.js";
import { shareCardPagesRouter, shareCardsApiRouter } from "./routes/shareCards.js";
import { initializeShareCardStore } from "./services/shareCards.js";
import { startupAttempted, startupFailed, startupState, startupSucceeded } from "./services/startupState.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { createRateLimiter } from "./middleware/rateLimit.js";
import { createSharedRateLimiter } from "./middleware/sharedRateLimit.js";
import { createPublicMarketsCache } from "./middleware/publicMarketsCache.js";
import { ownerOnlyActionGuard } from "./middleware/ownerOnlyActions.js";
import marketsRouter from "./routes/markets.js";
import { widgetRouter } from "./routes/widget.js";
import engagementRouter from "./routes/engagement.js";
import { initializeEngagementStore } from "./services/engagementStore.js";
import supportAdminRouter from "./routes/supportAdmin.js";
import responsiblePlayRouter, { geoHandler } from "./routes/responsiblePlay.js";
import { fxHandler } from "./routes/onboarding.js";
import { initializeResponsiblePlayStore } from "./services/responsiblePlay.js";
import { initializeReleaseCalendarStore } from "./services/releaseCalendarStore.js";
import { initializeReleaseScheduleStore } from "./services/releaseSchedules.js";
import paidSubmissionsRouter from "./routes/paidSubmissions.js";
import proposalReviewRouter from "./routes/proposalReview.js";
import validatorEvidenceRouter from "./routes/validatorEvidence.js";
import verifyValidatorsRouter from "./routes/verifyValidators.js";
import matchCardsRouter from "./routes/matchCards.js";
import referralsRouter from "./routes/referrals.js";
import profilesRouter from "./routes/profiles.js";
import ambassadorsRouter from "./routes/ambassadors.js";
import rewardsRouter from "./routes/rewards.js";
import statsRouter from "./routes/stats.js";
import { createQuickRoundsCandlesRouter } from "./routes/quickRoundsCandles.js";
import dataSourcesRouter from "./routes/dataSources.js";
import telegramRouter from "./routes/telegram.js";
import owlletRouter, { owlletWebhookHandler } from "./routes/owllet.js";
import { initializeOwlletStore, logOwlletReadiness } from "./services/owllet.js";
import { developerRouter } from "./apiServer.js";
import { compressResponses } from "./middleware/compressResponses.js";
import { developerApiHosts, isDeveloperApiHost } from "./services/developerHost.js";
import { createMcpRouter, sendIcon } from "./routes/mcp.js";
import { MCP_ICON_PNG_48 } from "./mcp/icon.js";
import { API_PLANS } from "./services/apiPlans.js";
import { initializeApiKeyStore } from "./services/apiKeys.js";
import { initializeAgentCreditStore } from "./services/agentCredits.js";
import { initializeVerifyStore } from "./services/verifyStore.js";
import { initializeDataFeedStore } from "./services/dataFeedStore.js";
import { initializeTelegramLinkStore } from "./services/telegramLinks.js";
import { database } from "./config/database.js";
import { initializeReferralStore } from "./services/referralStore.js";
import { initializeProfileStore } from "./services/profileStore.js";
import { initializeNotificationReadStore } from "./services/notificationReads.js";
import { initializeMarketStore } from "./services/marketStore.js";
import { initializeValidatorEvidenceStore } from "./services/validatorEvidenceStore.js";
import { initializeMarketEvidenceStore } from "./services/marketEvidenceStore.js";
import { initializeMarketResolutionVerificationStore } from "./services/marketResolutionVerification.js";
import { initializeMarketGenerationStore } from "./services/marketGenerationStore.js";
import marketEvidenceRouter from "./routes/marketEvidence.js";
import marketCandidatesRouter from "./routes/marketCandidates.js";
import { initializeWalletAuth } from "./services/walletAuth.js";
import { initializeAssetChainIndexer } from "./services/assetChainIndexer.js";
import { initializeOnchainStatsIndexer } from "./services/onchainStatsIndexer.js";
import { initializePointsStore } from "./services/pointsStore.js";
import { applyTestnetPointsCarryover, startTestnetPointsSync } from "./services/testnetCarryover.js";
import { initializePaidSubmissionStore } from "./services/paidSubmissionStore.js";
import { initializeSubmissionQuoteStore } from "./services/submissionQuoteStore.js";
import { NETWORK, assertNetworkReady, getAllowedOrigins } from "./config/network.js";
import { loadFeeTokenDecimals } from "./services/feeToken.js";
import { trustProxySetting } from "./services/clientOrigin.js";
import { checkSecurityEventSpike, flushSecurityEvents, initializeSecurityEventStore, securityEventTap, unknownPathHandler } from "./services/securityEvents.js";
import { scanPlatformFees } from "./services/platformFees.js";
import { startBotQuietWatch } from "./services/botQuietAlert.js";
import { startBotKeepAwake } from "./services/botKeepAwake.js";
import { postQuantumTlsLine } from "./services/postQuantum.js";

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});

process.on("uncaughtException", (error) => {
  console.error("Uncaught exception; exiting process:", error);
  // Tell the Telegram group the backend crashed (Render restarts it); wait at most 5 seconds for that message.
  const name = error instanceof Error ? error.name : "unknown error";
  void Promise.race([
    Promise.all([import("./services/telegramNotifier.js"), import("./services/adminMessages.js")]).then(([{ sendTelegramMessage }, { adminCard }]) =>
      sendTelegramMessage(adminCard({
        icon: "🛑", title: `Backend (${process.env.NETWORK?.trim() || "testnet"}) crashed and is restarting`,
        facts: [["Error", name]],
        action: "Check its logs on Render.",
      }), { html: true, audience: "admin" })),
    new Promise((resolve) => setTimeout(resolve, 5_000)),
  ]).finally(() => process.exit(1));
});

const app = express();
const OWLLET_WEBHOOK_PATH = "/api/owllet/webhook";
const PORT = Number(process.env.PORT) || 3000;
let startupReady = false;
// FRONTEND_URL (comma-separated) plus the selected network's fixed allow-list.
const allowedFrontendOrigins = getAllowedOrigins();

app.disable("x-powered-by");
// Counts blocked scans and attacks (unknown paths, 429s, refused owner sign-ins, bad signatures) for the owner's
// Security page. Mounted first so it sees every response; it stores hashed addresses only. See services/securityEvents.ts.
app.use(securityEventTap);
// Compress JSON and text responses (gzip/brotli) to cut bandwidth; see middleware/compressResponses.ts.
app.use(compressResponses());
// Proxies in front of the app (TRUST_PROXY; default 1, Render). See services/clientOrigin.ts.
app.set("trust proxy", trustProxySetting());
app.use(helmet({ crossOriginResourcePolicy: false }));
// The embeddable widget's read-only feed is open to every website, so it is mounted before the site-only CORS rule.
app.use("/api/widget", createRateLimiter({ windowMs: 60_000, max: 120 }), widgetRouter);
app.use(helmet.crossOriginResourcePolicy({ policy: "same-site" }));
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedFrontendOrigins.has(origin.replace(/\/$/, ""))) {
      callback(null, true);
      return;
    }
    // A disallowed origin is a client error, not a server crash: respond 403.
    callback(Object.assign(new Error("Origin not allowed by CORS"), { status: 403 }));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-API-Key", "X-Wallet-Address", "X-Chain-ID"],
  // Browsers ask permission (a preflight request) before most API calls; let them remember the answer for 2 hours
  // (Chrome keeps it at most 2 hours) instead of the default 5 seconds, so each click is one request, not two.
  maxAge: 7200,
}));
// Owllet's webhook is signed over the exact body bytes, so it keeps its own raw parser (routes/owllet.ts).
const jsonParser = express.json({ limit: "100kb" });
app.use((req, res, next) => (req.path === OWLLET_WEBHOOK_PATH ? next() : jsonParser(req, res, next)));

// Bind the Render web-service port before slow database initialization begins.
// Requests to API routes receive a clear 503 until startup migrations finish.
app.use((req, res, next) => {
  if (startupReady || req.path === "/" || req.path === "/api/health" || req.path.startsWith("/api/health/")) return next();
  res.status(503).json({ error: "Backend is initializing. Please retry shortly." });
});

// MCP server for AI agents (Claude, ChatGPT and others) at /mcp, on the site's API address and the developer API's
// own address alike. It has its own limits per agent conversation (see routes/mcp.ts) and holds no keys.
app.use("/mcp", createMcpRouter());
// The logo, for apps that show an address's favicon beside a connected server.
app.get("/favicon.ico", (_req, res) => sendIcon(res, MCP_ICON_PNG_48));

// Developer API data routes (/v1) are limited per key by the caller's plan in requireApiKey (up to
// the Pro plan's minute limit). The per-IP guard in front of them therefore matches the highest
// plan's minute limit, so a paid plan is never capped below what it was sold with. Every other
// route keeps the general 300-a-minute per-IP limit.
const DEVELOPER_DATA_IP_LIMIT = Math.max(300, ...Object.values(API_PLANS).map((plan) => plan.perMinute));
const developerDataLimiter = createRateLimiter({ windowMs: 60_000, max: DEVELOPER_DATA_IP_LIMIT });
const isDeveloperDataPath = (path: string) => path === "/v1" || path.startsWith("/v1/");

// The developer API's own address (api-testnet.assetoracleapp.xyz) points at this service.
// Requests to it get the developer API at the root, with the same paths and limits as before.
const DEVELOPER_HOSTS = developerApiHosts();
const developerHostLimiter = createRateLimiter({ windowMs: 60_000, max: 300 });
app.use((req, res, next) => {
  if (!isDeveloperApiHost(req.headers.host, DEVELOPER_HOSTS)) return next();
  const limiter = isDeveloperDataPath(req.path) ? developerDataLimiter : developerHostLimiter;
  limiter(req, res, (error?: unknown) => {
    if (error) return next(error);
    developerRouter(req, res, () => unknownPathHandler(req, res));
  });
});

// Abuse protection. Limits are per client IP and generous for real people, so they only stop
// scripts and repeated tapping. Each limiter keeps its own counter.
const generalApiLimiter = createRateLimiter({ windowMs: 60_000, max: 300 });
app.use("/api", (req, res, next) => {
  const developerData = req.path.startsWith("/developer/") && isDeveloperDataPath(req.path.slice("/developer".length));
  return (developerData ? developerDataLimiter : generalApiLimiter)(req, res, next);
});
app.use("/api/markets/auth", createRateLimiter({ windowMs: 60_000, max: 40, message: "Too many wallet verification attempts. Wait a minute and try again." }));
app.use("/api/markets/proposals", createRateLimiter({ windowMs: 60_000, max: 30, message: "Too many proposal requests. Wait a minute and try again." }));
app.use("/api/markets/paid-submissions", createRateLimiter({ windowMs: 60_000, max: 20, message: "Too many payment requests. Wait a minute and try again." }));
// Sensitive routes also get a limit shared by every instance (kept in the database), so running
// more than one server never multiplies what one visitor may send. Only these routes pay for it.
app.use("/api/markets/auth", createSharedRateLimiter({ name: "wallet-auth", windowMs: 60_000, max: 40, message: "Too many wallet verification attempts. Wait a minute and try again.", db: database }));
app.use("/api/markets/paid-submissions", createSharedRateLimiter({ name: "paid-submissions", windowMs: 60_000, max: 20, message: "Too many payment requests. Wait a minute and try again.", db: database }));
app.use("/api/referrals", createRateLimiter({ windowMs: 60_000, max: 40, message: "Too many referral requests. Wait a minute and try again." }));
// The setup page checks each name as it is typed, so this allows a little more than referrals.
app.use("/api/profiles", createRateLimiter({ windowMs: 60_000, max: 90, message: "Too many profile requests. Wait a minute and try again." }));
app.use("/api/ambassadors", createRateLimiter({ windowMs: 60_000, max: 60, message: "Too many ambassador requests. Wait a minute and try again." }));
app.use("/api/validator-evidence", createRateLimiter({ windowMs: 60_000, max: 30, message: "Too many requests. Wait a minute and try again." }));
app.use("/api/verify-validators", createRateLimiter({ windowMs: 60_000, max: 60, message: "Too many requests. Wait a minute and try again." }));

// The Markets page reads one price trend per market card, so one visitor makes dozens of these reads a minute, and
// people on the same mobile network share one address. Repeated reads are served from the 15-second cache below.
app.use("/api/markets/public", createRateLimiter({ windowMs: 60_000, max: 240 }));
app.use("/api/markets/public", createPublicMarketsCache({ ttlMs: 15_000 }));
app.use("/api/stats/wallet", createRateLimiter({ windowMs: 60_000, max: 6 }));
app.use("/api/responsible-play", createRateLimiter({ windowMs: 60_000, max: 30, message: "Too many requests. Wait a minute and try again." }));
app.use("/api/geo", createRateLimiter({ windowMs: 60_000, max: 30 }));
app.use("/api/fx", createRateLimiter({ windowMs: 60_000, max: 30 }));
app.use("/api/telegram", createRateLimiter({ windowMs: 60_000, max: 20, message: "Too many requests. Wait a minute and try again." }));
app.use("/api/engagement", createRateLimiter({ windowMs: 60_000, max: 60, message: "Too many requests. Wait a minute and try again." }));
app.use("/api/owllet/config", createRateLimiter({ windowMs: 60_000, max: 60 }));
app.use("/api/owllet/sessions", createRateLimiter({ windowMs: 60_000, max: 20, message: "Too many requests. Wait a minute and try again." }));
app.use("/api/owllet/admin", createRateLimiter({ windowMs: 60_000, max: 30 }));
app.use("/api/support", createRateLimiter({ windowMs: 60_000, max: 60, message: "Too many requests. Wait a minute and try again." }));
// The home page statistics make several chain reads; every visitor can share one answer for 30 seconds.
app.use("/api/stats/dashboard", createPublicMarketsCache({ ttlMs: 30_000 }));
app.use("/api/quick-rounds/candles", createRateLimiter({ windowMs: 60_000, max: 120 }));
// Approving and publishing a market are owner-only; this runs before the markets router.
app.use("/api/markets", ownerOnlyActionGuard);
app.use("/api/markets", marketsRouter);
app.use("/api/owner/database", ownerDatabaseRouter);
// The owner's read-only Validation page (Partner verify part).
app.use("/api/owner/validation", ownerValidationRouter);
app.use("/api/markets/paid-submissions", paidSubmissionsRouter);
app.use("/api/proposal-review", proposalReviewRouter);
app.use("/api/validator-evidence", validatorEvidenceRouter);
// Asset Oracle Verify: validators review and vote on partner questions (answers 503 while Verify is off).
app.use("/api/verify-validators", verifyValidatorsRouter);
app.use("/api/match-cards", createRateLimiter({ windowMs: 60_000, max: 120 }), matchCardsRouter);
app.use("/api/market-evidence", marketEvidenceRouter);
app.use("/api/market-candidates", marketCandidatesRouter);
app.use("/api/referrals", referralsRouter);
app.use("/api/profiles", profilesRouter);
app.use("/api/ambassadors", ambassadorsRouter);
app.use("/api/rewards", rewardsRouter);
app.use("/api/stats", statsRouter);
app.use("/api/data-sources", dataSourcesRouter);
app.use("/api/telegram", telegramRouter);
// Owllet Pay Add money and Cash out (off until OWLLET_ENABLED=true; see services/owllet.ts).
app.post(OWLLET_WEBHOOK_PATH, ...owlletWebhookHandler);
app.use("/api/owllet", owlletRouter);
// Milestone 5: watchlist, comments, stats, leaderboards, weekly competition, practice mode.
app.use("/api/engagement", engagementRouter);
app.use("/api/support", supportAdminRouter);
// Responsible play: each wallet's own daily limit, cool-off and self-exclusion (enforced on the site).
app.use("/api/responsible-play", responsiblePlayRouter);
// The visitor's country and whether the site is offered there (BLOCKED_COUNTRIES).
app.get("/api/geo", geoHandler);
// Milestone 2: rates for showing amounts in the visitor's currency.
app.get("/api/fx", fxHandler);
// The developer API (keys and /v1 data) also runs here, so the website needs no second server.
app.use("/api/developer", developerRouter);
// Quick Rounds chart prices for Pi, which the browser can't read from the exchanges itself.
app.use("/api/quick-rounds/candles", createQuickRoundsCandlesRouter());

app.get("/", (_req, res) => {
  res.json({ name: "Asset Oracle API", status: "online", message: "Real-world truth, on-chain." });
});
app.use("/api/health", healthRouter);
app.use("/api/admin/chains", chainAdminRouter);
// Share cards: stored by signed-in wallets (PNG body), each with its own page to download or share for 10 days.
app.use("/api/share-cards", shareCardsApiRouter);
app.use("/s", shareCardPagesRouter);
app.use(unknownPathHandler);
app.use(errorHandler);

const STARTUP_RETRY_MS = 30_000;

async function startServer(): Promise<void> {
  startupAttempted();
  try {
    assertNetworkReady();
    await initializeMarketStore();
    await initializeValidatorEvidenceStore();
    await initializeMarketEvidenceStore();
    await initializeMarketResolutionVerificationStore();
    await database.query(`
      CREATE TABLE IF NOT EXISTS market_lifecycle_transactions (
        id BIGSERIAL PRIMARY KEY,
        chain_id INTEGER NOT NULL CHECK (chain_id = ${NETWORK.chainId}),
        manager_address TEXT NOT NULL,
        market_id TEXT NOT NULL,
        transaction_type TEXT NOT NULL,
        transaction_hash TEXT NOT NULL,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // A batch transaction can finalise many markets: the hash is unique per market.
    await database.query("CREATE UNIQUE INDEX IF NOT EXISTS market_lifecycle_transactions_hash_market_idx ON market_lifecycle_transactions (transaction_hash, market_id)");
    await initializeMarketGenerationStore();
    await initializeReleaseCalendarStore();
    await initializeReleaseScheduleStore();
    await initializeResponsiblePlayStore();
    await initializeWalletAuth();
    await initializeReferralStore();
    await initializeProfileStore();
    await initializeNotificationReadStore();
    await initializePointsStore();
    // Mainnet only: testnet points carried over (all-time, not seasons). Never stops the server from starting.
    await applyTestnetPointsCarryover().catch((error) => console.error("Testnet points carryover skipped:", error instanceof Error ? error.message : "Unknown error"));
    // Mainnet only: then keep them in step with testnet every few minutes (TESTNET_POINTS_SYNC=off stops it).
    startTestnetPointsSync();
    await initializeSubmissionQuoteStore();
    await initializePaidSubmissionStore();
    await initializeTelegramLinkStore();
    await initializeApiKeyStore();
    await initializeAgentCreditStore();
    await initializeVerifyStore();
    await initializeDataFeedStore();
    await initializeShareCardStore();
    await initializeEngagementStore();
    await initializeOwlletStore();
    await initializeSecurityEventStore();
    logOwlletReadiness();

    try {
      const decimals = await loadFeeTokenDecimals();
      console.log(`${NETWORK.feeToken.symbol} fee token verified on ${NETWORK.label}: ${decimals} decimals.`);
    } catch (error) {
      // Paid submissions stay disabled (fail closed) until decimals are known.
      console.error(`${NETWORK.feeToken.symbol} fee token could not be verified on-chain:`, error instanceof Error ? error.message : "Unknown error");
    }

    startupReady = true;
    startupSucceeded();
    console.log("Backend initialization complete; API routes are ready.");

    if (process.env.ONCHAIN_STATS_INDEXER_ENABLED === "true") {
      try {
        await initializeOnchainStatsIndexer();
      } catch (error) {
        console.error("On-chain dashboard statistics indexer could not start:", error instanceof Error ? error.message : "Unknown error");
      }
    } else {
      console.log("On-chain dashboard statistics indexer is disabled; dashboard volume and event metrics remain unavailable.");
    }

    if (process.env.EVM_CHAIN_INDEXER_ENABLED === "true" || process.env.ASSET_CHAIN_INDEXER_ENABLED === "true") {
      try {
        await initializeAssetChainIndexer();
      } catch (error) {
        console.error("Full Asset Chain indexer could not start:", error instanceof Error ? error.message : "Unknown error");
      }
    } else {
      console.log("Multi-chain EVM indexer is disabled until EVM_CHAIN_INDEXER_ENABLED=true (or the legacy Asset Chain flag) is configured.");
    }
  } catch (error) {
    // Stay up and retry instead of exiting: a restart loop hides the reason, while /api/health shows it.
    startupFailed(error);
    console.error(`Start-up failed (attempt ${startupState().attempts}); retrying in ${STARTUP_RETRY_MS / 1000} seconds:`, startupState().problem);
    setTimeout(() => { void startServer(); }, STARTUP_RETRY_MS).unref();
  }
}

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Asset Oracle API port ${PORT} bound; initialization is running (${NETWORK.label}, chain ${NETWORK.chainId}).`);
  console.log(postQuantumTlsLine());
});
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

void startServer();

// Tell the admin group when the bot service stops working (its own alarm stops with it).
startBotQuietWatch();

// Keep a bot service on a free plan awake (it sleeps after 15 minutes with no visits). Off unless BOT_KEEPALIVE_URL is set.
startBotKeepAwake();

// Security page: save the blocked-request counts every minute, and tell the admin group when an hour jumps.
setInterval(() => { void flushSecurityEvents(); }, 60_000).unref();
setInterval(() => { void checkSecurityEventSpike(); }, 15 * 60_000).unref();

// Owner's fees page: keep reading new fee events from every chain in the background, so the page is ready when opened.
// PLATFORM_FEES_BACKGROUND=off stops it (the page then reads them when opened).
if (process.env.PLATFORM_FEES_BACKGROUND?.trim().toLowerCase() !== "off") {
  setTimeout(() => { void scanPlatformFees(); }, 60_000).unref();
  setInterval(() => { void scanPlatformFees(); }, 10 * 60_000).unref();
}
