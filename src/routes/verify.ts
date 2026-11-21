import express from "express";
import { NETWORK } from "../config/network.js";
import { isVerifyRequestId, isVerifyStatus, maxOpenRequests, parseVerifyRequest, publicVerifyRequest, verifyAccess } from "../services/verifyRequests.js";
import { cancelVerifyRequest, createVerifyRequest, getApiKeyWallet, getVerifyRequest, listVerifyRequests } from "../services/verifyStore.js";

/**
 * Asset Oracle Verify pilot API, mounted at /v1/verify inside the developer API's key-protected /v1 router, so every
 * request has already passed requireApiKey (and its rate limits) before it reaches here.
 */
const verifyRouter = express.Router();

// Pilot access: Verify switched on, the right network, and a key whose wallet is an enrolled partner.
verifyRouter.use(async (_req, res, next) => {
  try {
    const keyId = typeof res.locals.apiKeyId === "string" ? res.locals.apiKeyId : "";
    const wallet = keyId ? await getApiKeyWallet(keyId) : null;
    const access = verifyAccess({ network: NETWORK.name, wallet });
    if (!access.ok) return res.status(access.status).json({ error: access.error, code: access.code });
    res.locals.partnerWallet = wallet;
    return next();
  } catch (error) {
    return next(error);
  }
});

verifyRouter.post("/requests", async (req, res, next) => {
  try {
    const parsed = parseVerifyRequest(req.body);
    if (!parsed.ok) return res.status(400).json({ error: "The request is not valid.", code: "INVALID_REQUEST", issues: parsed.issues });
    const result = await createVerifyRequest({
      wallet: res.locals.partnerWallet, keyId: res.locals.apiKeyId, maxOpen: maxOpenRequests(), request: parsed.value,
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
    const rows = await listVerifyRequests(res.locals.partnerWallet, { status, limit });
    return res.json({ count: rows.length, requests: rows.map(publicVerifyRequest) });
  } catch (error) {
    return next(error);
  }
});

verifyRouter.get("/requests/:id", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!isVerifyRequestId(id)) return res.status(400).json({ error: "Invalid request ID.", code: "INVALID_REQUEST" });
    const row = await getVerifyRequest(res.locals.partnerWallet, id);
    return row ? res.json(publicVerifyRequest(row)) : res.status(404).json({ error: "Request not found.", code: "NOT_FOUND" });
  } catch (error) {
    return next(error);
  }
});

verifyRouter.post("/requests/:id/cancel", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!isVerifyRequestId(id)) return res.status(400).json({ error: "Invalid request ID.", code: "INVALID_REQUEST" });
    const result = await cancelVerifyRequest(res.locals.partnerWallet, id);
    if (result === "not_found") return res.status(404).json({ error: "Request not found.", code: "NOT_FOUND" });
    if (result === "not_cancellable") {
      return res.status(409).json({ error: "Only a request that has not started evidence collection can be cancelled.", code: "NOT_CANCELLABLE" });
    }
    return res.json(publicVerifyRequest(result));
  } catch (error) {
    return next(error);
  }
});

export default verifyRouter;
