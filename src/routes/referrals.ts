import { Router } from "express";
import { isAddress, createPublicClient, http, parseAbiItem, getAddress, decodeEventLog } from "viem";
import { z } from "zod";
import { database } from "../config/database.js";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { isAdminWallet } from "../services/adminAuth.js";
import { referralExclusion, refreshKnownValidators } from "../services/referralEligibility.js";
import { createReferralCodeValue, fingerprintIp } from "../services/referralStore.js";
import { getPointsSummary, seasonOf, TIERS } from "../services/pointsStore.js";
import { pointsLeaderboard, referralLeaderboard, totalLeaderboard } from "../services/leaderboards.js";
import { testnetPointsExport } from "../services/testnetCarryover.js";
import { adjustPoints, DAILY_CAP } from "../services/pointsEngine.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { isStakeAfterReferralAttribution } from "../services/referralQualification.js";
import { clientIp } from "../services/clientOrigin.js";
import { attributeReferral, getProfile, hasPredicted, ReferralError, referrerOf, shareCodeOf } from "../services/profileStore.js";
import { referrerWindow } from "../services/profileRules.js";
import { BOARD_CATEGORIES, BOARD_PERIODS, pointsBoard, type BoardCategory, type BoardPeriod } from "../services/pointsBoard.js";

const referralsRouter = Router();
const rpcUrl = getRpcUrl();
const managerAddress = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS;
const stakedEvent = parseAbiItem("event Staked(uint256 indexed marketId, address indexed user, bool yesSide, uint256 grossAmount, uint256 fee, uint256 netAmount)");

/**
 * Points v2: a referral earns its points (20) when the invited wallet's first prediction settles (pointsEngine.ts),
 * not when it is made. Referrals already credited under the old rule (5) keep their points.
 */
async function awardQualifiedReferralPoints(_invitedWallet: string, _transactionHash: string): Promise<void> {
  return;
}


function sessionToken(req: import("express").Request): string {
  return bearerToken(req.header("authorization"));
}

/**
 * Public: a wallet's existing referral link code, so it shows on any device without signing.
 * The code is meant to be shared, so it is not secret. Never creates one.
 */
referralsRouter.get("/code/:address", async (req, res, next) => {
  try {
    const address = String(req.params.address ?? "");
    if (!isAddress(address)) return res.status(400).json({ error: "A valid wallet address is required" });
    if (referralExclusion(address)) return res.status(404).json({ error: "No referral link." });
    // The personal code (CHIDI) when the wallet has one, else its original link code.
    const code = await shareCodeOf(address);
    if (!code) return res.status(404).json({ error: "No referral link yet." });
    return res.json({ code });
  } catch (error) { return next(error); }
});

referralsRouter.post("/code/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address is required" });
    const { address } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    const excluded = referralExclusion(address);
    if (excluded) return res.status(403).json({ error: excluded });
    const wallet = address.toLowerCase();
    const existingCode = await shareCodeOf(wallet);
    if (existingCode) return res.json({ code: existingCode });
    const code = createReferralCodeValue();
    const inserted = await database.query<{ code: string }>("INSERT INTO referral_codes (code, owner_wallet) VALUES ($1, $2) ON CONFLICT (owner_wallet) DO UPDATE SET owner_wallet = EXCLUDED.owner_wallet RETURNING code", [code, wallet]);
    return res.status(201).json({ code: inserted.rows[0].code });
  } catch (error) { return next(error); }
});

referralsRouter.get("/me/session", async (req, res, next) => {
  try {
    const address = req.query.address;
    if (typeof address !== "string" || !isAddress(address)) return res.status(400).json({ error: "A valid wallet address is required" });
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    const wallet = address.toLowerCase();
    const [codeResult, countsResult, rankResult, referralPointsResult, allPointsResult] = await Promise.all([
      database.query<{ code: string }>("SELECT code FROM referral_codes WHERE owner_wallet = $1", [wallet]),
      database.query<{ status: string; total: string }>("SELECT status, COUNT(*)::text AS total FROM referral_attributions WHERE referrer_wallet = $1 GROUP BY status", [wallet]),
      database.query<{ rank: string }>("WITH leaderboard AS (SELECT referrer_wallet, RANK() OVER (ORDER BY COUNT(*) DESC, referrer_wallet ASC) AS rank FROM referral_attributions WHERE status = 'QUALIFIED' GROUP BY referrer_wallet) SELECT rank::text AS rank FROM leaderboard WHERE referrer_wallet = $1", [wallet]),
      database.query<{ points: string }>("SELECT COALESCE(SUM(points), 0)::text AS points FROM leaderboard_point_events WHERE lower(wallet_address::text) = $1 AND event_type IN ('QUALIFIED_REFERRAL', 'REFERRAL_SETTLED', 'REFERRAL_REAL', 'REFERRAL_TENTH')", [wallet]),
      database.query<{ points: string }>("SELECT COALESCE(SUM(points), 0)::text AS points FROM leaderboard_point_events WHERE lower(wallet_address::text) = $1", [wallet]),
    ]);
    const counts = Object.fromEntries(countsResult.rows.map((row) => [row.status, Number(row.total)]));
    const [profile, referrer, predicted, shareCode] = await Promise.all([getProfile(wallet), referrerOf(wallet), hasPredicted(wallet), shareCodeOf(wallet)]);
    const window = referrerWindow({ joinedAt: profile?.createdAt ?? null, hasPredicted: predicted });
    const canAddReferrer = !referralExclusion(wallet) && !referrer && window.open;
    return res.json({
      address: wallet,
      code: shareCode ?? codeResult.rows[0]?.code ?? null,
      username: profile?.username ?? null,
      referredBy: referrer ? { username: referrer.username, code: referrer.code, wallet: referrer.wallet } : null,
      canAddReferrer,
      addReferrerUntil: canAddReferrer && window.open ? window.until.toISOString() : null,
      addReferrerClosedReason: !referrer && !window.open ? window.reason : null,
      verifiedReferrals: counts.QUALIFIED ?? 0,
      pendingReferrals: counts.PENDING_PREDICTION ?? 0,
      flaggedReferrals: counts.FLAGGED ?? 0,
      leaderboardRank: rankResult.rows[0] ? Number(rankResult.rows[0].rank) : null,
      referralPoints: Number(referralPointsResult.rows[0]?.points ?? 0),
      totalPoints: Number(allPointsResult.rows[0]?.points ?? 0),
      rewardsEarned: null,
      rewardsAvailable: false,
    });
  } catch (error) { return next(error); }
});

referralsRouter.post("/attribute", async (req, res, next) => {
  try {
    const parsed = z.object({
      address: z.string().refine(isAddress, "Invalid wallet address"),
      referralCode: z.string().trim().min(1).max(32).regex(/^[A-Za-z0-9_-]+$/),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Valid wallet address and referral code are required" });
    const { address, referralCode } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    try {
      // Same rules for a link, the setup page and the Referrals page box (services/profileStore.ts).
      const result = await attributeReferral({ invited: address, code: referralCode, ipHash: fingerprintIp(clientIp(req)) });
      if (!result.created) return res.status(200).json({ status: result.status, message: "Referral attribution already exists" });
      return res.status(201).json({
        status: "PENDING_PREDICTION",
        ipSignalRecorded: Boolean(fingerprintIp(clientIp(req))),
        reviewFlagged: result.reviewFlagged,
        message: "Referral attributed. It will count only after the invited wallet completes its first confirmed prediction.",
      });
    } catch (error) {
      if (error instanceof ReferralError) return res.status(error.status).json({ error: error.message });
      throw error;
    }
  } catch (error) { return next(error); }
});


referralsRouter.post("/qualify/session", async (req, res, next) => {
  try {
    const parsed = z.object({
      address: z.string().refine(isAddress, "Invalid wallet address"),
      transactionHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address and transaction hash are required." });
    const { address, transactionHash } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!managerAddress || !isAddress(managerAddress)) return res.status(503).json({ error: "Referral prediction verification is not enabled until the verified market manager address is configured." });

    const client = createPublicClient({ transport: http(rpcUrl) });
    if (await client.getChainId() !== NETWORK.chainId) {
      return res.status(503).json({ error: `Referral verification RPC is not ${NETWORK.label}.` });
    }
    const receipt = await client.getTransactionReceipt({ hash: transactionHash as `0x${string}` });
    if (receipt.status !== "success") return res.status(400).json({ error: "Prediction transaction did not succeed." });
    const matchingLogs = receipt.logs.filter((log) => log.address.toLowerCase() === managerAddress.toLowerCase()).flatMap((log) => {
      try {
        const decoded = decodeEventLog({ abi: [stakedEvent], data: log.data, topics: log.topics });
        return decoded.eventName === "Staked" ? [decoded.args] : [];
      } catch { return []; }
    });
    const wallet = address.toLowerCase();
    if (!matchingLogs.some((log) => getAddress(log.user).toLowerCase() === wallet)) {
      return res.status(400).json({ error: "Transaction does not contain a verified stake by this wallet on the configured market manager." });
    }
    const transaction = await client.getTransaction({ hash: transactionHash as `0x${string}` });
    if (transaction.from.toLowerCase() !== wallet) {
      return res.status(400).json({ error: "The stake transaction must be sent by the referred wallet." });
    }
    const block = await client.getBlock({ blockNumber: receipt.blockNumber });
    const attribution = await database.query<{ status: string; attributed_at: Date | string; first_prediction_tx: string | null }>(
      "SELECT status, attributed_at, first_prediction_tx FROM referral_attributions WHERE invited_wallet = $1",
      [wallet],
    );
    const existingAttribution = attribution.rows[0];
    if (!existingAttribution) return res.status(404).json({ error: "No referral attribution exists for this wallet." });
    if (existingAttribution.status !== "PENDING_PREDICTION" || existingAttribution.first_prediction_tx) {
      return res.status(409).json({ error: "This referral has already been processed or is not eligible for qualification.", status: existingAttribution.status });
    }
    if (!isStakeAfterReferralAttribution(block.timestamp, existingAttribution.attributed_at)) {
      return res.status(400).json({ error: "The qualifying stake must be confirmed after the referral attribution." });
    }
    const updated = await database.query(
      `UPDATE referral_attributions
       SET status = CASE WHEN ip_shared_flag THEN 'FLAGGED' ELSE 'QUALIFIED' END,
           first_prediction_tx = $1, qualified_at = NOW()
       WHERE invited_wallet = $2 AND status = 'PENDING_PREDICTION'
         AND first_prediction_tx IS NULL
       RETURNING status`,
      [transactionHash.toLowerCase(), wallet],
    );
    if ((updated.rowCount ?? 0) === 0) {
      const already = await database.query<{ status: string }>("SELECT status FROM referral_attributions WHERE invited_wallet = $1", [wallet]);
      if (!already.rows[0]) return res.status(404).json({ error: "No referral attribution exists for this wallet." });
      return res.status(409).json({ error: "This referral has already been processed or is not eligible for qualification.", status: already.rows[0].status });
    }
    const qualifiedStatus = (updated.rows[0] as { status: string }).status;
    if (qualifiedStatus === "QUALIFIED") await awardQualifiedReferralPoints(wallet, transactionHash);
    return res.json({ status: qualifiedStatus, message: "First prediction verified. Referral record updated." });
  } catch (error) {
    if (error instanceof Error && /TransactionReceiptNotFound|could not be found/i.test(error.message)) return res.status(409).json({ error: "Prediction transaction is not confirmed yet." });
    return next(error);
  }
});

referralsRouter.post("/review/queue/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid owner wallet address is required." });
    const { address } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the configured owner wallet can review flagged referrals." });
    const result = await database.query<{
      invited_wallet: string; referrer_wallet: string; first_prediction_tx: string; qualified_at: string | null;
    }>(
      `SELECT invited_wallet, referrer_wallet, first_prediction_tx, qualified_at
       FROM referral_attributions
       WHERE status = 'FLAGGED' AND first_prediction_tx IS NOT NULL
       ORDER BY qualified_at DESC NULLS LAST LIMIT 200`,
    );
    return res.json({ flaggedReferrals: result.rows.map((row) => ({
      invitedWallet: row.invited_wallet,
      referrerWallet: row.referrer_wallet,
      firstPredictionTransaction: row.first_prediction_tx,
      flaggedAt: row.qualified_at,
    })) });
  } catch (error) { return next(error); }
});

referralsRouter.post("/review/session", async (req, res, next) => {
  try {
    const parsed = z.object({
      address: z.string().refine(isAddress, "Invalid wallet address"),
      invitedWallet: z.string().refine(isAddress, "Invalid invited wallet address"),
      decision: z.enum(["APPROVE", "KEEP_FLAGGED"]),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Valid owner address, invited wallet, and review decision are required." });
    const { address, invitedWallet, decision } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the configured owner wallet can review flagged referrals." });
    if (decision === "KEEP_FLAGGED") {
      const stillFlagged = await database.query(
        "SELECT 1 FROM referral_attributions WHERE invited_wallet = $1 AND status = 'FLAGGED' AND first_prediction_tx IS NOT NULL",
        [invitedWallet.toLowerCase()],
      );
      if (!stillFlagged.rowCount) return res.status(409).json({ error: "No stake-verified flagged referral is awaiting review." });
      return res.json({ status: "FLAGGED", message: "Referral remains flagged and excluded from the leaderboard." });
    }
    const updated = await database.query(
      `UPDATE referral_attributions SET status = 'QUALIFIED'
       WHERE invited_wallet = $1 AND status = 'FLAGGED' AND first_prediction_tx IS NOT NULL
       RETURNING invited_wallet, first_prediction_tx`,
      [invitedWallet.toLowerCase()],
    );
    if (!updated.rowCount) return res.status(409).json({ error: "No stake-verified flagged referral is awaiting approval." });
    const approved = updated.rows[0] as { invited_wallet: string; first_prediction_tx: string };
    await awardQualifiedReferralPoints(approved.invited_wallet, approved.first_prediction_tx);
    return res.json({ status: "QUALIFIED", message: "Referral approved, awarded 5 points, and included in the all-time leaderboard." });
  } catch (error) { return next(error); }
});

/** Testnet only: every wallet's all-time testnet points, read by mainnet every few minutes (testnetCarryover.ts). */
referralsRouter.get("/points-export", async (_req, res, next) => {
  try {
    const body = await testnetPointsExport();
    if (!body) return res.status(404).json({ error: "Only the testnet backend publishes its points list." });
    res.setHeader("Cache-Control", "public, max-age=60");
    return res.json(body);
  } catch (error) { return next(error); }
});

referralsRouter.get("/points-leaderboard", async (req, res, next) => {
  try {
    // ?season=current (this month, Lagos time) or YYYY-MM for a season board; anything else is all-time.
    const raw = typeof req.query.season === "string" ? req.query.season.trim() : "";
    const season = raw === "current" ? seasonOf(Date.now()) : /^\d{4}-\d{2}$/.test(raw) ? raw : undefined;
    return res.json({ period: season ? "SEASON" : "ALL_TIME", season: season ?? null, leaderboard: await pointsLeaderboard(season) });
  } catch (error) { return next(error); }
});

/**
 * The Leaderboard page: ?period=week|season|all, ?category=all|referral|onchain (or a market category: crypto|sports|rwa|economics|weather), and an optional
 * ?wallet= whose own row comes back as `you` even outside the top 100. Public, like the other boards.
 */
referralsRouter.get("/points-board", async (req, res, next) => {
  try {
    const period = String(req.query.period ?? "week");
    const category = String(req.query.category ?? "all");
    const wallet = typeof req.query.wallet === "string" ? req.query.wallet : undefined;
    if (!(BOARD_PERIODS as readonly string[]).includes(period)) return res.status(400).json({ error: "period must be week, season or all" });
    if (!(BOARD_CATEGORIES as readonly string[]).includes(category)) return res.status(400).json({ error: "Unknown category" });
    if (wallet !== undefined && !isAddress(wallet)) return res.status(400).json({ error: "wallet must be a wallet address" });
    return res.json(await pointsBoard(period as BoardPeriod, category as BoardCategory, wallet));
  } catch (error) { return next(error); }
});

/** One wallet's points: all-time, this season, tier, booster, and points per kind of activity. Public, like the board. */
referralsRouter.get("/points/:address", async (req, res, next) => {
  try {
    await refreshKnownValidators();
    const address = req.params.address;
    if (typeof address !== "string" || !isAddress(address)) return res.status(400).json({ error: "A valid wallet address is required" });
    return res.json({ ...(await getPointsSummary(address)), dailyCap: DAILY_CAP, tiers: TIERS });
  } catch (error) { return next(error); }
});

/** Owner only: add or remove points for a wallet (for abuse), with a reason. */
referralsRouter.post("/points/adjust/session", async (req, res, next) => {
  try {
    const { address, wallet, points, reason } = req.body ?? {};
    if (typeof address !== "string" || !isAddress(address)) return res.status(400).json({ error: "A valid wallet address is required" });
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the owner wallet can change points." });
    if (typeof wallet !== "string" || !isAddress(wallet)) return res.status(400).json({ error: "Enter the wallet whose points you are changing." });
    await adjustPoints({ wallet, points: Number(points), reason: String(reason ?? ""), by: address });
    return res.json({ ok: true, summary: await getPointsSummary(wallet) });
  } catch (error) {
    if (error instanceof Error && /Points must|reason|valid wallet/.test(error.message)) return res.status(400).json({ error: error.message });
    return next(error);
  }
});

referralsRouter.get("/referral-leaderboard", async (_req, res, next) => {
  try {
    return res.json({ period: "ALL_TIME", leaderboard: await referralLeaderboard() });
  } catch (error) { return next(error); }
});

referralsRouter.get("/total-leaderboard", async (_req, res, next) => {
  try {
    return res.json({ period: "ALL_TIME", leaderboard: await totalLeaderboard() });
  } catch (error) { return next(error); }
});

export default referralsRouter;
