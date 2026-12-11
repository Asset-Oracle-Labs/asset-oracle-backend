import express from "express";
import { resolveVerifyChain } from "../services/verifyChain.js";
import { isVerifyRequestId, isVerifyStatus, maxOpenRequests, parseDisputeRequest, parseVerifyRequest, publicVerifyRequest, verifyAccess } from "../services/verifyRequests.js";
import { cancelVerifyRequest, createVerifyRequest, getApiKeyWallet, getVerifyRequest, listVerifyRequests } from "../services/verifyStore.js";
import { fileDispute, getDispute, listVotes } from "../services/verifyResolutionStore.js";
import { attestVerifyResult, verifySignerInfo } from "../services/verifySigner.js";
import { partnerCallbackSecret } from "../services/verifyAttestation.js";

/**
 * Asset Oracle Verify pilot API, mounted at /v1/verify inside the developer API's key-protected /v1 router, so every
 * request has already passed requireApiKey (and its rate limits) before it reaches here.
 */
const verifyRouter = express.Router();

// Resolve the requested chain from the server-side allowlist before checking partner access.
verifyRouter.use((req, res, next) => {
  try {
    res.locals.verifyChain = resolveVerifyChain({ query: req.query, body: req.body, header: req.header("x-chain-id") });
    return next();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid chain selection.";
    return res.status(400).json({ error: message, code: "INVALID_CHAIN_SELECTION" });
  }
});

// Pilot access: Verify switched on, the selected network, and a key whose wallet is an enrolled partner.
verifyRouter.use(async (_req, res, next) => {
  try {
    const keyId = typeof res.locals.apiKeyId === "string" ? res.locals.apiKeyId : "";
    const wallet = keyId ? await getApiKeyWallet(keyId) : null;
    const access = verifyAccess({ network: res.locals.verifyChain.chain.environment, wallet });
    if (!access.ok) return res.status(access.status).json({ error: access.error, code: access.code });
    res.locals.partnerWallet = wallet;
    return next();
  } catch (error) {
    return next(error);
  }
});

// The Verify signing address and EIP-712 format, so partners can check signed results.
verifyRouter.get("/signer", (_req, res) => res.json(verifySignerInfo(res.locals.verifyChain.chainId)));

// This partner's callback secret, for checking the X-Asset-Oracle-Signature header on callbacks.
verifyRouter.get("/callback-secret", (_req, res) => {
  const master = process.env.VERIFY_CALLBACK_SECRET?.trim() ?? "";
  if (master.length < 32) return res.status(503).json({ error: "Callbacks are not enabled yet.", code: "CALLBACKS_DISABLED" });
  return res.json({ secret: partnerCallbackSecret(master, res.locals.partnerWallet), header: "X-Asset-Oracle-Signature", format: "t=<unix seconds>,v1=<hex HMAC-SHA256 of `${t}.${raw body}`>" });
});

verifyRouter.post("/requests", async (req, res, next) => {
  try {
    const parsed = parseVerifyRequest(req.body);
    if (!parsed.ok) return res.status(400).json({ error: "The request is not valid.", code: "INVALID_REQUEST", issues: parsed.issues });
    const result = await createVerifyRequest({
      wallet: res.locals.partnerWallet, keyId: res.locals.apiKeyId, maxOpen: maxOpenRequests(), chainId: res.locals.verifyChain.chainId, request: parsed.value,
    });
    if ("duplicate" in result) {
      return res.status(409).json({ error: "A request with this externalId already exists.", code: "DUPLICATE_EXTERNAL_ID", id: result.id });
    }
    if ("limit" in result) {
      return res.status(429).json({ error: `You already have ${result.max} open requests. Wait for some to finish or cancel one.`, code: "OPEN_LIMIT" });
    }
    return res.status(201).json(publicVerifyRequest(result.created));
  } catch (error) {
    return next(error);
  }
});

verifyRouter.get("/requests", async (req, res, next) => {
  try {
    const status = typeof req.query.status === "string" && req.query.status ? req.query.status.toUpperCase() : undefined;
    if (status !== undefined && !isVerifyStatus(status)) {
      return res.status(400).json({ error: "Unknown status filter.", code: "INVALID_REQUEST" });
    }
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const rows = await listVerifyRequests(res.locals.partnerWallet, { status, limit, chainId: res.locals.verifyChain.chainId });
    return res.json({ count: rows.length, requests: rows.map((row) => publicVerifyRequest(row)) });
  } catch (error) {
    return next(error);
  }
});

verifyRouter.get("/requests/:id", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!isVerifyRequestId(id)) return res.status(400).json({ error: "Invalid request ID.", code: "INVALID_REQUEST" });
    const row = await getVerifyRequest(res.locals.partnerWallet, id, res.locals.verifyChain.chainId);
    if (!row) return res.status(404).json({ error: "Request not found.", code: "NOT_FOUND" });
    const [votes, dispute] = await Promise.all([listVotes([row.id]), getDispute(row.id)]);
    return res.json({ ...publicVerifyRequest(row, { votes: votes.get(row.id) ?? [], dispute }), attestation: await attestVerifyResult(row) });
  } catch (error) {
    return next(error);
  }
});

verifyRouter.post("/requests/:id/cancel", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!isVerifyRequestId(id)) return res.status(400).json({ error: "Invalid request ID.", code: "INVALID_REQUEST" });
    const result = await cancelVerifyRequest(res.locals.partnerWallet, id, res.locals.verifyChain.chainId);
    if (result === "not_found") return res.status(404).json({ error: "Request not found.", code: "NOT_FOUND" });
    if (result === "not_cancellable") {
      return res.status(409).json({ error: "Only a request that has not started evidence collection can be cancelled.", code: "NOT_CANCELLABLE" });
    }
    return res.json(publicVerifyRequest(result));
  } catch (error) {
    return next(error);
  }
});

// The partner challenges a proposed result: once, before its challenge window ends. Validators then vote again.
verifyRouter.post("/requests/:id/dispute", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!isVerifyRequestId(id)) return res.status(400).json({ error: "Invalid request ID.", code: "INVALID_REQUEST" });
    const parsed = parseDisputeRequest(req.body);
    if (!parsed.ok) return res.status(400).json({ error: "The dispute is not valid.", code: "INVALID_REQUEST", issues: parsed.issues });
    const result = await fileDispute({ wallet: res.locals.partnerWallet, requestId: id, chainId: res.locals.verifyChain.chainId, reason: parsed.reason, evidenceUrl: parsed.evidenceUrl });
    if (!result.ok) return res.status(result.status).json({ error: result.error, code: result.code });
    const dispute = await getDispute(id);
    return res.status(201).json(publicVerifyRequest(result.row, { dispute }));
  } catch (error) {
    return next(error);
  }
});

export default verifyRouter;
