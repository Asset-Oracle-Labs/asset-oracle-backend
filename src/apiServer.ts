import express from "express";
import cors from "cors";
import helmet from "helmet";
import { z } from "zod";
import { isAddress } from "viem";
import { database } from "./config/database.js";
import { NETWORK, getAllowedOrigins } from "./config/network.js";
import { createRateLimiter } from "./middleware/rateLimit.js";
import { createSharedRateLimiter } from "./middleware/sharedRateLimit.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { requireApiKey } from "./middleware/apiKeyAuth.js";
import { initializeMarketStore, listPublishedMarkets, getPublishedMarketByOnchainId } from "./services/marketStore.js";
import { managerScope } from "./services/currentContract.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "./config/assetOracle.js";
import { initializeMarketResolutionVerificationStore } from "./services/marketResolutionVerification.js";
import { bearerToken, initializeWalletAuth, createWalletNonce, createWalletSession, verifyWalletSession, verifyWalletSignature, revokeWalletSession } from "./services/walletAuth.js";
import { FREE_PLAN, createApiKey, initializeApiKeyStore, listApiKeys, revokeApiKey } from "./services/apiKeys.js";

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
app.set("trust proxy", 1);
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
developerRouter.get("/v1", (_req, res) => res.json({
  version: "v1", network: NETWORK.label, auth: "Send your key as the X-API-Key header.",
  limits: { perMinute: FREE_PLAN.perMinute, perDay: FREE_PLAN.dailyLimit },
  endpoints: ["GET /v1/markets?category=&limit=", "GET /v1/markets/:id", "GET /v1/markets/:id/result"],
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
    const r = z.object({ address: addr }).safeParse(req.body);
    if (!r.success) return res.status(400).json({ error: "A valid wallet address is required" });
    const { nonce, message } = await createWalletNonce(r.data.address, req.header("origin"));
    return res.json({ nonce, message });
  } catch (e) { return next(e); }
});

developerRouter.post("/keys/session", keyAuth, async (req, res, next) => {
  try {
    const r = z.object({ address: addr, message: z.string().min(1), signature: z.string().regex(/^0x[0-9a-fA-F]+$/) }).safeParse(req.body);
    if (!r.success) return res.status(400).json({ error: "Valid wallet authentication is required" });
    if (!await verifyWalletSignature(r.data.address, r.data.signature as `0x${string}`, r.data.message)) {
      return res.status(401).json({ error: "Wallet verification failed. Request a new nonce and sign again." });
    }
    const session = await createWalletSession(r.data.address);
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
    if (!isAddress(address) || !token || !await verifyWalletSession(token, address)) {
      return res.status(401).json({ error: "Wallet session is not valid." });
    }
    await revokeWalletSession(token, address);
    return res.json({ revoked: true });
  } catch (e) { return next(e); }
});

developerRouter.get("/keys", keyAuth, walletSession, async (_req, res, next) => {
  try { res.json({ plan: FREE_PLAN, keys: await listApiKeys(res.locals.wallet) }); } catch (e) { next(e); }
});
developerRouter.post("/keys", keyAuth, walletSession, async (req, res, next) => {
  try {
    const label = typeof req.body?.label === "string" ? req.body.label.trim() : "";
    const made = await createApiKey(res.locals.wallet, label);
    if (!made) return res.status(409).json({ error: `You already have ${FREE_PLAN.maxKeysPerWallet} active keys. Revoke one first.` });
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

function publicMarket(m: Awaited<ReturnType<typeof listPublishedMarkets>>[number]) {
  return {
    id: m.onchainMarketId, question: m.question, description: m.description, category: m.category,
    closesAt: m.closesAt, resolvesAt: m.resolvesAt, createdAt: m.submittedAt,
    contract: { chainId: m.onchainChainId, manager: m.onchainManagerAddress, transaction: m.onchainTxHash },
  };
}

v1.get("/markets", async (req, res, next) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const category = typeof req.query.category === "string" ? req.query.category.toLowerCase() : "";
    const rows = await listPublishedMarkets({ limit, ...(category ? { category } : {}) });
    res.json({ count: rows.length, markets: rows.map(publicMarket) });
  } catch (e) { next(e); }
});

v1.get("/markets/:id", async (req, res, next) => {
  try {
    if (!/^[1-9][0-9]{0,77}$/.test(req.params.id)) return res.status(400).json({ error: "Invalid market ID." });
    const market = await getPublishedMarketByOnchainId(req.params.id);
    return market ? res.json(publicMarket(market)) : res.status(404).json({ error: "Market not found." });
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

developerRouter.use("/v1", v1);

app.use(developerRouter);
app.use((_req, res) => res.status(404).json({ error: "Endpoint not found" }));
app.use(errorHandler);

async function start(): Promise<void> {
  await initializeMarketStore();
  await initializeMarketResolutionVerificationStore();
  await initializeWalletAuth();
  await initializeApiKeyStore();
  const port = Number(process.env.PORT) || 3000;
  const server = app.listen(port, "0.0.0.0", () => console.log(`Asset Oracle developer API on port ${port} (${NETWORK.label})`));
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
}

if (process.argv[1] && /apiServer\.(js|ts)$/.test(process.argv[1])) {
  start().catch((error) => { console.error("Developer API failed to start:", error instanceof Error ? error.message : error); process.exit(1); });
}
