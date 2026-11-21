import { Router, type RequestHandler } from "express";
import { getAddress, isAddress } from "viem";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { isVerifyValidator, verifyValidators, verifyVotesToDecide } from "../services/verifyValidatorSet.js";
import { publicVerifyRequest, isVerifyRequestId } from "../services/verifyRequests.js";
import { isVerifyOutcome } from "../services/verifyResolution.js";
import { listRequestsForValidators, listVotes, recordValidatorVote } from "../services/verifyResolutionStore.js";

/**
 * Asset Oracle Verify: the validators' side (pilot). Validators sign in with their wallet as for market evidence
 * (Authorization: Bearer <session>, X-Wallet-Address), see partner questions and vote on them.
 * Mounted at /api/verify-validators on the main backend.
 */
const router = Router();

const validatorOnly: RequestHandler = async (req, res, next) => {
  try {
    if (process.env.VERIFY_ENABLED !== "true") {
      return res.status(503).json({ error: "Asset Oracle Verify is not available yet.", code: "VERIFY_DISABLED" });
    }
    const address = (req.header("x-wallet-address") ?? "").trim();
    if (!isAddress(address) || !await verifyWalletSession(bearerToken(req.header("authorization")), address)) {
      return res.status(401).json({ error: "Wallet session expired. Verify your wallet again.", code: "SIGN_IN" });
    }
    if (!isVerifyValidator(address)) {
      return res.status(403).json({ error: "Only configured validators can review partner questions.", code: "NOT_A_VALIDATOR" });
    }
    res.locals.validator = getAddress(address);
    return next();
  } catch (error) {
    return next(error);
  }
};

// Public: whether an address is one of Verify's validators, so the website can show it the Verify page.
// Validator addresses are not secret (votes are recorded under them); access still needs a signed wallet session.
router.get("/check/:address", (req, res) => {
  const address = String(req.params.address);
  if (!isAddress(address)) return res.status(400).json({ error: "Invalid address.", code: "INVALID_REQUEST" });
  return res.json({ enabled: process.env.VERIFY_ENABLED === "true", validator: isVerifyValidator(address) });
});

router.use(validatorOnly);

router.get("/requests", async (req, res, next) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const items = await listRequestsForValidators(limit);
    const me = String(res.locals.validator).toLowerCase();
    const validatorCount = verifyValidators().length;
    return res.json({
      validators: validatorCount,
      votesToDecide: verifyVotesToDecide(validatorCount),
      count: items.length,
      requests: items.map(({ row, votes, dispute }) => {
        const round = row.status === "DISPUTED" ? "dispute" : "resolution";
        return {
          ...publicVerifyRequest(row, { votes, dispute }),
          youVoted: votes.some((vote) => vote.round === round && vote.validator_address.toLowerCase() === me),
        };
      }),
    });
  } catch (error) {
    return next(error);
  }
});

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

router.post("/requests/:id/votes", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!isVerifyRequestId(id)) return res.status(400).json({ error: "Invalid request ID.", code: "INVALID_REQUEST" });
    const outcome = typeof req.body?.outcome === "string" ? req.body.outcome.trim().toUpperCase() : "";
    if (!isVerifyOutcome(outcome)) return res.status(400).json({ error: "Choose YES, NO or INVALID.", code: "INVALID_REQUEST" });
    if (!isHttpUrl(req.body?.sourceUrl)) return res.status(400).json({ error: "Add the link to the source you checked.", code: "INVALID_REQUEST" });
    const result = await recordValidatorVote({ requestId: id, validator: res.locals.validator, outcome, sourceUrl: req.body.sourceUrl.trim() });
    if (!result.ok) return res.status(result.status).json({ error: result.error, code: result.code });
    const votes = await listVotes([id]);
    return res.status(201).json({ decided: result.decided, request: publicVerifyRequest(result.row, { votes: votes.get(id) ?? [] }) });
  } catch (error) {
    return next(error);
  }
});

export default router;
