import { Router } from "express";
import { includesFinished, shownInPublicList } from "../services/publicListWindow.js";
import { proposalChecks } from "../services/supportDesk.js";
import { marketInfluence } from "../services/influenceableMarkets.js";
import { knownMissingLogos, marketLogoUrls } from "../services/logoPlaceholder.js";
import { managerScope } from "../services/currentContract.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { database } from "../config/database.js";
import { createPublicClient, getAddress, http, isAddress, parseEventLogs } from "viem";
import { z } from "zod";
import { marketProposalSchema, manualMarketProposalSchema } from "../services/marketValidation.js";
import { regionalReading } from "../services/regionalReadings.js";
import { getTrackRecord } from "../services/trackRecord.js";
import { checkAnnouncement, listAnnouncements, postAnnouncement, removeAnnouncement } from "../services/announcements.js";
import { getReferenceOdds, setReferenceLink } from "../services/referenceOdds.js";
import { getValidatorProfiles } from "../services/validatorProfiles.js";
import { getFeeRules, getTreasuryReport } from "../services/treasuryFees.js";
import { getPlatformFeesReport } from "../services/platformFees.js";
import { getWalletRole, getWalletRoleDetails, isAdminWallet, isMarketCreatorWallet } from "../services/adminAuth.js";
import {
  createMarketProposal,
  updateOwnedMarketProposal,
  getMarketProposal,
  MAX_PUBLISHED_MARKETS, listPublishedMarkets, listPublishedMarketsForChain, listMarketsAwaitingResult,
  listMarketProposals,
  listApprovedMarketProposalsForEvidence,
  listMarketProposalsByWallet,
  recordOnchainPublication,
  createAutomatedMarketProposal,
  decideAutomatedMarketProposal,
  listAutomatedMarketProposals,
  setHeadlineMarket,
} from "../services/marketStore.js";
import {
  bearerToken,
  createWalletNonce,
  createWalletSession,
  verifyWalletSession,
  verifyWalletSignature,
  revokeWalletSession,
} from "../services/walletAuth.js";
import { verifyPublicationEvidence } from "../services/publicationVerification.js";
import { getOwnerHealth } from "../services/ownerHealth.js";
import { getOwnerSecurity } from "../services/ownerSecurity.js";
import { getSecurityEventSummary } from "../services/securityEvents.js";
import { createPaidSubmissionQuote } from "../services/paidSubmissionQuote.js";
import { getPaidSubmissionConfig } from "../services/paidSubmissionConfig.js";
import { NETWORK, getPaymentConfirmations, getRpcUrl, proposalFeeAtomic } from "../config/network.js";
import { EVM_CHAINS, createEvmPublicClient } from "../config/chainRegistry.js";
import { resolveMarketPublicationChain } from "../services/marketPublicationChain.js";
import { recordMarketChainPublication } from "../services/marketChainPublicationStore.js";
import { persistSubmissionQuote } from "../services/submissionQuoteStore.js";
import { decideMarketProposalAtomically, markPaidSubmissionPublishedForProposal } from "../services/paidSubmissionStore.js";
import { decidePaidMarketProposalAtomically } from "../services/decidePaidMarketProposal.js";
import { getPaidProposalEscrowContext } from "../services/paidProposalEscrowContext.js";
import { readEscrowPayment } from "../services/proposalEscrowPayment.js";
import { verifyEscrowDecision } from "../services/verifyEscrowDecision.js";
import { verifyPaidProposalEscrowConfig } from "../services/verifyPaidProposalEscrowConfig.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { listAcceptedFootballTeamIdentity } from "../services/marketEvidenceStore.js";
import { getMarketAssetIdentity } from "../services/marketAssetIdentity.js";
import { evidencePayloadForRecord } from "../services/marketResolutionVerification.js";
import { getMarketTrend, isAllowedAssetClawToken, listAllowedAssetClawTokens, parseTrendRequest } from "../services/marketTrends.js";
import { followAssetClawPrices, getAssetClawLiveChart } from "../services/assetClawLive.js";
import { fetchAssetClawPlan } from "../services/assetClaw.js";
import { assetClawStreamHealthy } from "../services/assetClawStream.js";
import { getMarketOfTheDay } from "../services/marketOfTheDay.js";
import { oddsHistory } from "../services/crowdOdds.js";
import { getMarketActivity } from "../services/marketActivity.js";
import { resolveVerifyChain } from "../services/verifyChain.js";
import { getPublishedMarketByOnchainId, getPublishedMarketByOnchainIdForChain } from "../services/marketStore.js";

const marketsRouter = Router();

function constantTimeEqual(actual: string, expected: string): boolean {
  const a = createHash("sha256").update(actual).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

const walletAuthSchema = z.object({
  address: z.string().refine(isAddress, "Invalid wallet address"),
  message: z.string().min(1),
  signature: z.string().regex(/^0x[0-9a-fA-F]+$/, "Invalid signature"),
  chainId: z.number().int().positive().optional(),
});

marketsRouter.post("/auth/nonce", async (req, res, next) => {
  try {
    const result = z.object({
      address: z.string().refine(isAddress, "Invalid wallet address"),
      chainId: z.number().int().positive().optional(),
    }).safeParse(req.body);

    if (!result.success) {
      return res.status(400).json({
        error: "A valid wallet address is required",
      });
    }

    const chain = resolveVerifyChain({ body: req.body, header: req.header("x-chain-id") });
    const { nonce, message } = await createWalletNonce(result.data.address, req.header("origin"), chain.chainId);
    return res.status(200).json({ nonce, message });
  } catch (error) {
    return next(error);
  }
});

marketsRouter.post("/auth/session", async (req, res, next) => {
  try {
    const result = walletAuthSchema.safeParse(req.body);
    if (!result.success) return res.status(400).json({ error: "Valid wallet authentication is required" });
    const { address, message, signature } = result.data;
    if (!await verifyWalletSignature(address, signature as `0x${string}`, message, result.data.chainId)) return res.status(401).json({ error: "Wallet verification failed. Request a new nonce and sign again." });
    const role = getWalletRole(address);
    // Wallets with admin powers in the app get short sessions (12 hours).
    const session = await createWalletSession(address, { privileged: role !== "USER", chainId: result.data.chainId ?? NETWORK.chainId });
    return res.status(201).json({ address, token: session.token, expiresAt: session.expiresAt, role });
  } catch (error) { return next(error); }
});

marketsRouter.post("/auth/revoke", async (req, res, next) => {
  try {
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address is required" });
    const token = sessionToken(req);
    if (!token) return res.status(401).json({ error: "Wallet session token is required." });
    const revoked = await revokeWalletSession(token, parsed.data.address);
    return res.status(200).json({
      revoked,
      message: revoked ? "Wallet session revoked." : "Wallet session was already absent.",
    });
  } catch (error) { return next(error); }
});

function sessionToken(req: import("express").Request): string {
  return bearerToken(req.header("authorization"));
}

marketsRouter.post("/proposals/session", async (req, res, next) => {
  try {
    const parsed = z.object({
      address: z.string().refine(isAddress, "Invalid wallet address"),
      proposal: manualMarketProposalSchema,
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address and proposal are required." });
    const { address, proposal } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isMarketCreatorWallet(address)) return res.status(403).json({ error: "Only configured market creators can submit market proposals." });
    const stored = await createMarketProposal(proposal, address);
    return res.status(201).json({ message: "Market proposal submitted for approval.", proposal: stored });
  } catch (error) { return next(error); }
});

// Owner: pin or unpin a live market as a headline (shown first on the Markets page; at most 5 at once).
marketsRouter.post("/admin/proposals/:id/headline/session", async (req, res, next) => {
  try {
    const id = z.string().uuid().safeParse(req.params.id);
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address"), pinned: z.boolean() }).safeParse(req.body);
    if (!id.success || !parsed.success) return res.status(400).json({ error: "A valid market, wallet and pinned flag are required." });
    const { address, pinned } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the owner wallet can choose headline markets." });
    const market = await setHeadlineMarket(id.data, pinned);
    if (!market) return res.status(409).json({ error: pinned ? "Only a live market that is still open can be a headline." : "Market not found." });
    // The public list cache lasts 15 seconds, so the change shows almost at once.
    return res.status(200).json({ message: pinned ? "Pinned as a headline market." : "Removed from the headline markets.", market });
  } catch (error) { return next(error); }
});

// Public: the owner's announcements, newest first (the site's notification bell, Announcements tab).
marketsRouter.get("/public/announcements", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "public, max-age=60");
    return res.json({ announcements: await listAnnouncements() });
  } catch (error) { return next(error); }
});

// Owner: post an announcement, or take one down with removeId.
marketsRouter.post("/admin/announcements/session", async (req, res, next) => {
  try {
    const parsed = z.object({
      address: z.string().refine(isAddress, "Invalid wallet address"),
      title: z.string().max(200).optional(), body: z.string().max(1000).optional(), removeId: z.number().int().positive().optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet and announcement are required." });
    const { address, title, body, removeId } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the owner wallet can post announcements." });
    if (removeId) {
      const removed = await removeAnnouncement(removeId);
      return removed ? res.json({ message: "Announcement removed." }) : res.status(404).json({ error: "Announcement not found." });
    }
    const checked = checkAnnouncement(title ?? "", body ?? "");
    if (!checked.ok) return res.status(400).json({ error: checked.error });
    const announcement = await postAnnouncement(checked.title, checked.body, address);
    return res.status(201).json({ message: "Announcement posted.", announcement });
  } catch (error) { return next(error); }
});

// Owner: link a market to the same question on Polymarket (shown as "For reference" on its page), or unlink it.
marketsRouter.post("/admin/proposals/:id/reference-odds/session", async (req, res, next) => {
  try {
    const id = z.string().uuid().safeParse(req.params.id);
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address"), url: z.string().max(500).nullable() }).safeParse(req.body);
    if (!id.success || !parsed.success) return res.status(400).json({ error: "A valid market, wallet and link are required." });
    const { address, url } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the owner wallet can set reference odds." });
    const result = await setReferenceLink(id.data, url, address);
    if (!result.ok) return res.status(400).json({ error: result.error });
    return res.status(200).json({ message: url ? "Reference odds linked." : "Reference odds removed.", reference: result.odds });
  } catch (error) { return next(error); }
});

// Public: a market's reference odds from Polymarket, or null when none is linked or it can't be read right now.
marketsRouter.get("/public/:id/reference-odds", async (req, res, next) => {
  try {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ error: "Invalid market." });
    res.set("Cache-Control", "public, max-age=120");
    return res.json({ reference: await getReferenceOdds(id.data) });
  } catch (error) { return next(error); }
});

marketsRouter.put("/proposals/:id/session", async (req, res, next) => {
  try {
    const idResult = z.string().uuid().safeParse(req.params.id);
    const parsed = z.object({
      address: z.string().refine(isAddress, "Invalid wallet address"),
      proposal: manualMarketProposalSchema,
    }).safeParse(req.body);
    if (!idResult.success || !parsed.success) {
      return res.status(400).json({ error: "A valid proposal ID, wallet address, and updated proposal are required." });
    }
    const { address, proposal: input } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) {
      return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    }
    if (!isMarketCreatorWallet(address)) {
      return res.status(403).json({ error: "Only configured market creators can edit proposals." });
    }
    const updated = await updateOwnedMarketProposal(idResult.data, address, input);
    if (!updated) {
      const existing = await getMarketProposal(idResult.data);
      if (!existing) return res.status(404).json({ error: "Market proposal not found." });
      if (existing.walletAddress?.toLowerCase() !== address.toLowerCase()) {
        return res.status(403).json({ error: "You can only edit proposals submitted by your connected wallet." });
      }
      if (existing.onchainTxHash || existing.onchainMarketId) {
        return res.status(409).json({ error: "This proposal already has an on-chain market and cannot be edited." });
      }
      return res.status(409).json({ error: "This proposal cannot be edited. Refresh your proposals and try again." });
    }
    return res.status(200).json({
      message: "Proposal updated and resubmitted for approval.",
      proposal: updated,
    });
  } catch (error) {
    return next(error);
  }
});

marketsRouter.post("/proposals/mine/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address is required" });
    const { address } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    const proposals = await listMarketProposalsByWallet(address);
    return res.status(200).json({ proposals, count: proposals.length });
  } catch (error) { return next(error); }
});

marketsRouter.post("/admin/proposals/list/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid admin wallet address is required" });
    const { address } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address) && !isMarketCreatorWallet(address)) return res.status(403).json({ error: "Only the configured owner or market creator wallets can review proposals." });
    // Deep audit D5: each proposal says whether its number can be moved by a player; only the owner approves those.
    const listed = await listMarketProposals();
    // The Support admin's pre-check (Looks good / Needs work, with a note), shown to the reviewer; it decides nothing.
    const checks = await proposalChecks(listed.filter((proposal) => proposal.status === "PENDING_APPROVAL").map((proposal) => proposal.id)).catch(() => new Map());
    const proposals = listed.map((proposal) => ({ ...proposal, influence: marketInfluence(proposal.resolutionRule), supportCheck: checks.get(proposal.id) ?? null }));
    return res.status(200).json({ proposals, count: proposals.length });
  } catch (error) { return next(error); }
});

// Owner health page: bot runs, paused data providers, queues, developer API use and the bot wallet's gas.
marketsRouter.post("/admin/health/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid owner wallet address is required." });
    const { address } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the owner wallet can see the health page." });
    return res.status(200).json(await getOwnerHealth());
  } catch (error) { return next(error); }
});

// Owner security page (Admin → Settings → Security): audit findings and, per chain, owners, pauses, agent gateways,
// pending changes, disputes, Quick Rounds prices and rewards weeks. Read-only; owner wallet only.
marketsRouter.post("/admin/security/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid owner wallet address is required." });
    const { address } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the owner wallet can see the security page." });
    res.setHeader("Cache-Control", "no-store");
    // Blocked scans and attacks on this backend (owner, 23 Dec 2026). A failed read leaves the rest of the page.
    const attacks = await getSecurityEventSummary().catch((error) => {
      console.warn("Security page: blocked-request counts unavailable:", error instanceof Error ? error.message.slice(0, 120) : "unknown error");
      return null;
    });
    return res.status(200).json({ ...await getOwnerSecurity(), attacks });
  } catch (error) { return next(error); }
});

marketsRouter.post("/admin/evidence/proposals/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid owner wallet address is required." });
    const { address } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) {
      return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    }
    if (!isAdminWallet(address)) {
      return res.status(403).json({ error: "Only the configured owner wallet can load proposals for provider evidence collection." });
    }
    const proposals = await listApprovedMarketProposalsForEvidence();
    return res.status(200).json({ proposals, count: proposals.length });
  } catch (error) { return next(error); }
});

marketsRouter.post("/admin/proposals/:id/escrow-context/session", async (req, res, next) => {
  try {
    const idResult = z.string().uuid().safeParse(req.params.id);
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
    if (!idResult.success || !parsed.success) return res.status(400).json({ error: "A valid proposal ID and reviewer wallet are required." });
    const { address } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address) && !isMarketCreatorWallet(address)) return res.status(403).json({ error: "Only authorised proposal reviewers can access escrow review details." });

    const paidEscrow = await getPaidProposalEscrowContext(idResult.data);
    if (!paidEscrow) return res.status(200).json({ requiresEscrow: false });
    if (paidEscrow.status !== "PAID_PENDING_REVIEW") {
      return res.status(409).json({ error: "Paid proposal is not awaiting an escrow decision.", status: paidEscrow.status });
    }
    const config = getPaidSubmissionConfig();
    const adminAddress = process.env.ADMIN_WALLET_ADDRESS?.trim();
    if (!config.enabled || !config.escrowAddress || !config.treasuryAddress || !adminAddress || !isAddress(adminAddress)) {
      return res.status(503).json({ error: "Proposal escrow is not fully configured.", disabledReasons: config.disabledReasons });
    }
    await verifyPaidProposalEscrowConfig({
      rpcUrl: config.rpcUrl, chainId: config.chainId, escrowAddress: config.escrowAddress,
      usdcAddress: config.token.address, treasuryAddress: config.treasuryAddress, adminAddress,
      tokenSymbol: config.token.symbol, expectedTokenDecimals: config.token.decimals!, reviewerAddress: address,
    });
    // The key the decision takes: the proposal ID's hash on the live escrow, paymentKey(payer, id) on escrow V2. Only
    // the entry the proposer paid counts (AUD-I5).
    const payment = await readEscrowPayment(createPublicClient({ transport: http(config.rpcUrl) }), config.escrowAddress as `0x${string}`,
      paidEscrow.payer, paidEscrow.proposalIdHash as `0x${string}`);
    if (payment.decision !== 1) return res.status(409).json({ error: "The proposer's fee isn't waiting for a decision in the escrow.", decision: payment.decision });
    return res.status(200).json({
      requiresEscrow: true,
      escrowAddress: config.escrowAddress,
      proposalIdHash: paidEscrow.proposalIdHash,
      paymentKey: payment.key,
      payer: paidEscrow.payer,
      amountAtomic: proposalFeeAtomic(config.token.decimals!).toString(),
      tokenAddress: config.token.address,
      tokenSymbol: config.token.symbol,
      treasuryAddress: config.treasuryAddress,
    });
  } catch (error) { return next(error); }
});

marketsRouter.post("/admin/proposals/:id/decision/session", async (req, res, next) => {
  try {
    const idResult = z.string().uuid().safeParse(req.params.id);
    const parsed = z.object({
      address: z.string().refine(isAddress, "Invalid wallet address"),
      status: z.enum(["APPROVED", "REJECTED"]),
      transactionHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
    }).safeParse(req.body);
    if (!idResult.success || !parsed.success) return res.status(400).json({ error: "A valid proposal ID, wallet address, and decision are required." });
    const { address, status, transactionHash } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address) && !isMarketCreatorWallet(address)) return res.status(403).json({ error: "Only configured admin or market creator wallets can decide proposals." });
    // Regional creator proposals: the bot only pre-checks them; the final decision belongs to the owner wallet.
    if (!isAdminWallet(address)) {
      const target = await getMarketProposal(idResult.data);
      if (target?.reviewPath === "BOT") return res.status(403).json({ error: "Only the owner wallet can approve or reject Regional creator proposals." });
      // Deep audit D5: a market on a number a player can move (deposits, page views, a token's own trading, a thin
      // price) is approved by the owner wallet only. Market creators can still reject it.
      if (status === "APPROVED" && target && marketInfluence(target.resolutionRule)) {
        return res.status(403).json({ error: "Only the owner wallet can approve this market: a player could move the number it settles on." });
      }
    }

    const paidEscrow = await getPaidProposalEscrowContext(idResult.data);
    if (paidEscrow) {
      if (paidEscrow.status !== "PAID_PENDING_REVIEW") return res.status(409).json({ error: "Paid proposal is not awaiting an admin decision.", status: paidEscrow.status });
      if (!transactionHash) return res.status(400).json({ error: "A confirmed escrow decision transaction hash is required for paid proposals." });
      const config = getPaidSubmissionConfig();
      const confirmations = getPaymentConfirmations();
      if (!config.enabled || !config.escrowAddress || !Number.isSafeInteger(confirmations) || confirmations < 1) {
        return res.status(503).json({ error: "Paid proposal decisions are disabled until escrow configuration is verified.", disabledReasons: config.disabledReasons });
      }
      const adminAddress = process.env.ADMIN_WALLET_ADDRESS?.trim();
      if (!adminAddress || !isAddress(adminAddress) || !config.treasuryAddress || !config.escrowAddress) {
        return res.status(503).json({ error: "Verified admin, Treasury and proposal escrow configuration is required." });
      }
      await verifyPaidProposalEscrowConfig({
        rpcUrl: config.rpcUrl, chainId: config.chainId, escrowAddress: config.escrowAddress,
        usdcAddress: config.token.address, treasuryAddress: config.treasuryAddress, adminAddress, reviewerAddress: address,
      tokenSymbol: config.token.symbol, expectedTokenDecimals: config.token.decimals!,
      });
      await verifyEscrowDecision({
        rpcUrl: config.rpcUrl, expectedChainId: config.chainId, minimumConfirmations: confirmations,
        transactionHash, authenticatedReviewer: address, escrowAddress: config.escrowAddress,
        proposalIdHash: paidEscrow.proposalIdHash, expectedPayer: paidEscrow.payer,
        expectedTreasury: config.treasuryAddress!, decision: status,
        expectedAmountAtomic: proposalFeeAtomic(config.token.decimals!),
      });
    }

    const decision = paidEscrow && transactionHash
      ? await decidePaidMarketProposalAtomically({ proposalId: idResult.data, decision: status, decisionTxHash: transactionHash })
      : await decideMarketProposalAtomically({ proposalId: idResult.data, decision: status });
    if (decision === "NOT_FOUND") return res.status(404).json({ error: "Market proposal not found." });
    if (decision === "CONFLICT") {
      const existing = await getMarketProposal(idResult.data);
      return res.status(409).json({ error: "Only pending proposals with confirmed payment can receive a decision.", status: existing?.status ?? null });
    }
    const proposal = await getMarketProposal(idResult.data);
    if (!proposal) return res.status(500).json({ error: "Decision was recorded but the proposal could not be reloaded." });
    return res.status(200).json({ message: `Market proposal ${status.toLowerCase()}.`, proposal });
  } catch (error) { return next(error); }
});

// Public role preview lets the UI show the connected wallet's configured role immediately.
 // This endpoint only reports the public role allowlist; protected actions still require a verified session.
marketsRouter.post("/auth/role/public", (req, res) => {
  const result = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
  if (!result.success) return res.status(400).json({ error: "A valid wallet address is required." });
  const { address } = result.data;
  return res.status(200).json({
    address,
    ...getWalletRoleDetails(address),
  });
});

// Return authoritative role and permissions using the already verified wallet session.
marketsRouter.post("/auth/role/session", async (req, res, next) => {
  try {
    const result = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
    if (!result.success) return res.status(400).json({ error: "A valid wallet address is required." });
    const { address } = result.data;
    if (!await verifyWalletSession(sessionToken(req), address)) {
      return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    }
    return res.status(200).json({
    address,
    ...getWalletRoleDetails(address),
  });
  } catch (error) {
    return next(error);
  }
});

// Paid-submission quote endpoint. The network's fee token (USDC on testnet, USDT on mainnet) is the sole accepted token.
marketsRouter.post("/paid-submissions/quote", async (req, res, next) => {
  try {
    const parsed = z.object({
      token: z.enum(["USDC", "USDT"]),
      address: z.string().refine(isAddress, "Invalid wallet address"),
    }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "A supported token and wallet address are required." });
    }
    const { token, address } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) {
      return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    }
    if (isMarketCreatorWallet(address)) {
      return res.status(403).json({ error: "Market makers submit proposals for free and do not need a paid submission quote." });
    }
    const config = getPaidSubmissionConfig();
    if (!config.enabled) {
      return res.status(503).json({
        error: `${config.token.symbol} proposal payments are not enabled until the ${config.token.symbol} contract and treasury are verified.`,
        network: config.network,
        chainId: config.chainId,
        disabledReasons: config.disabledReasons,
      });
    }
    const adminAddress = process.env.ADMIN_WALLET_ADDRESS?.trim();
    if (!adminAddress || !isAddress(adminAddress) || !config.escrowAddress || !config.treasuryAddress) {
      return res.status(503).json({ error: "Verified admin, Treasury and proposal escrow configuration is required." });
    }
    await verifyPaidProposalEscrowConfig({
      rpcUrl: config.rpcUrl, chainId: config.chainId, escrowAddress: config.escrowAddress,
      usdcAddress: config.token.address, treasuryAddress: config.treasuryAddress, adminAddress,
      tokenSymbol: config.token.symbol, expectedTokenDecimals: config.token.decimals!,
    });
    if (token !== config.token.symbol) {
      return res.status(400).json({ error: `Only ${config.token.symbol} is accepted for proposal fees on ${NETWORK.label}.` });
    }
    const quote = createPaidSubmissionQuote({ token, config });
    const quoteId = await persistSubmissionQuote({ walletAddress: address, quote });
    return res.status(201).json({
      quoteId,
      network: quote.network,
      chainId: quote.chainId,
      token: quote.token,
      tokenAddress: quote.tokenAddress,
      tokenDecimals: quote.tokenDecimals,
      amountAtomic: quote.amountAtomic,
      usdValue: quote.usdValue,
      issuedAtMs: quote.issuedAtMs,
      expiresAtMs: quote.expiresAtMs,
      rateSource: quote.rateSource,
    });
  } catch (error) {
    return next(error);
  }
});


marketsRouter.post("/proposals/validate", (req, res) => {
  const result = manualMarketProposalSchema.safeParse(req.body);

  if (!result.success) {
    return res.status(400).json({
      valid: false,
      errors: result.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
  }

  return res.status(200).json({
    valid: true,
    message: "Market proposal passed structural validation.",
    proposal: result.data,
    status: "PENDING_APPROVAL",
    persisted: false,
  });
});

// API workers submit generated markets through this server-to-server endpoint.
// The API key is configured only on the backend; ingested markets always start private.
marketsRouter.post("/automated/ingest", async (req, res, next) => {
  try {
    const configuredKey = process.env.AUTOMATED_MARKET_INGEST_API_KEY?.trim();
    if (!configuredKey || configuredKey.length < 32) {
      return res.status(503).json({ error: "Automated market ingestion is not configured." });
    }
    if (!constantTimeEqual(req.header("authorization") ?? "", `Bearer ${configuredKey}`)) {
      return res.status(401).json({ error: "Automated market ingestion authorization failed." });
    }
    const parsed = marketProposalSchema.safeParse(req.body?.proposal ?? req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "A valid API-generated market is required.",
        details: parsed.error.issues.map(issue => ({ field: issue.path.join("."), message: issue.message })),
      });
    }
    const proposal = await createAutomatedMarketProposal(parsed.data);
    return res.status(201).json({
      message: "Automated market ingested privately and is awaiting approval.",
      proposal,
    });
  } catch (error) {
    return next(error);
  }
});



marketsRouter.post("/automated/private/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address is required." });
    const { address } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) {
      return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    }
    if (!isMarketCreatorWallet(address)) {
      return res.status(403).json({ error: "Only the platform owner and configured market makers can view private automated markets." });
    }
    const proposals = await listAutomatedMarketProposals();
    return res.status(200).json({ proposals, count: proposals.length });
  } catch (error) {
    return next(error);
  }
});

// Any ONE of the owner or either configured market maker can approve/reject
// automated proposals. The shared manual-proposal decision route uses the same allowlist.
marketsRouter.post("/automated/:id/decision/session", async (req, res, next) => {
  try {
    const idResult = z.string().uuid().safeParse(req.params.id);
    const parsed = z.object({
      address: z.string().refine(isAddress, "Invalid wallet address"),
      status: z.enum(["APPROVED", "REJECTED"]),
    }).safeParse(req.body);
    if (!idResult.success || !parsed.success) {
      return res.status(400).json({ error: "A valid automated market ID, wallet address, and decision are required." });
    }
    const { address, status } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) {
      return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    }
    if (!isMarketCreatorWallet(address)) {
      return res.status(403).json({ error: "Only the platform owner or either configured market maker can decide an automated market." });
    }
    const proposal = await decideAutomatedMarketProposal(idResult.data, status);
    if (!proposal) {
      return res.status(409).json({ error: "Automated market was not found or is no longer awaiting approval." });
    }
    return res.status(200).json({
      message: status === "APPROVED"
        ? `Automated market approved. It will become public after confirmed ${NETWORK.name === "testnet" ? "testnet" : "on-chain"} publication.`
        : "Automated market rejected and kept private.",
      proposal,
    });
  } catch (error) {
    return next(error);
  }
});

// A market that is settled or cancelled never changes again, so its status is read once per process.
const FINAL_LIFECYCLE_CACHE = new Map<string, string>();

/**
 * The public market list, shared by every visitor (15 Dec 2026: users on slower connections saw the app hang while
 * each visit re-read hundreds of markets from the chain). A list younger than PUBLIC_LIST_FRESH_MS is served as is; an
 * older one (up to PUBLIC_LIST_STALE_MS) is served at once while one refresh runs in the background; visitors arriving
 * during a refresh wait for that same refresh instead of starting their own.
 */
const PUBLIC_LIST_FRESH_MS = 20_000;
const PUBLIC_LIST_STALE_MS = 5 * 60_000;
type PublicList = { status: number; body: unknown };
const publicListCache = new Map<string, { at: number; value: PublicList }>();
const publicListInFlight = new Map<string, Promise<PublicList>>();

export function publicListAction(cachedAt: number | null, now: number): "fresh" | "stale" | "build" {
  if (cachedAt === null) return "build";
  const age = now - cachedAt;
  if (age < PUBLIC_LIST_FRESH_MS) return "fresh";
  if (age < PUBLIC_LIST_STALE_MS) return "stale";
  return "build";
}

function refreshPublicList(key: string, build: () => Promise<PublicList>): Promise<PublicList> {
  const running = publicListInFlight.get(key);
  if (running) return running;
  const work = build()
    .then((value) => {
      if (value.status === 200) publicListCache.set(key, { at: Date.now(), value });
      return value;
    })
    .finally(() => publicListInFlight.delete(key));
  publicListInFlight.set(key, work);
  return work;
}

/** Runs `work` over `items` with at most `limit` at a time, keeping the order of the results. */
async function mapWithConcurrency<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

// The last day of a market's data for its card's chart, when the market was saved without one. Cached on the server.
marketsRouter.get("/public/trend", async (req, res, next) => {
  try {
    const request = parseTrendRequest(req.query as Record<string, unknown>);
    if (!request) return res.status(400).json({ error: "Unknown chart." });
    const trend = await getMarketTrend(request);
    res.set("Cache-Control", trend ? "public, max-age=600" : "public, max-age=120");
    return res.json(trend ?? { trend: null, change24h: null });
  } catch (error) {
    return next(error);
  }
});

// Owner's request (14 Dec 2026): an AssetClaw token card's live chart, one price every 30 seconds over the last hour,
// like the crypto cards. Only tokens our own AssetClaw markets use. Prices come from AssetClaw's live stream, or are
// read at most every 30 seconds when the stream is down.
marketsRouter.get("/public/live", async (req, res, next) => {
  try {
    const request = parseTrendRequest(req.query as Record<string, unknown>);
    if (!request || request.source !== "assetclaw") return res.status(400).json({ error: "Unknown chart." });
    if (!(await isAllowedAssetClawToken(request.token))) {
      res.set("Cache-Control", "public, max-age=120");
      return res.json({ trend: null, change: null });
    }
    // One open AssetClaw price stream for all our tokens, opened when a card first asks.
    followAssetClawPrices(await listAllowedAssetClawTokens());
    const chart = await getAssetClawLiveChart(request.token);
    res.set("Cache-Control", chart ? "public, max-age=15" : "public, max-age=60");
    return res.json(chart ?? { trend: null, change: null });
  } catch (error) {
    return next(error);
  }
});

// Owner's request (14 Dec 2026): our AssetClaw key's plan and limits (never the key), and whether the price stream is open.
marketsRouter.get("/public/assetclaw-plan", async (_req, res, next) => {
  try {
    const plan = await fetchAssetClawPlan();
    res.set("Cache-Control", "public, max-age=300");
    return res.json({ ...(plan ?? { plan: null, planId: null, perMin: null, perDay: null }), priceStreamOpen: assetClawStreamHealthy() });
  } catch (error) {
    return next(error);
  }
});

// Owner's request (11 Dec 2026): most active markets first. Per on-chain market id: stakes, stakes in the last 24
// hours, the last stake time and visible comments, for the chosen chain (same chain rules as /public). Public.
marketsRouter.get("/public/activity", async (req, res, next) => {
  try {
    const publicationChain = resolveMarketPublicationChain({
      requestedChainId: req.query.chainId,
      network: NETWORK,
      legacyManager: CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS,
      legacyRpcUrl: getRpcUrl(),
      legacyExplorerUrl: process.env.ASSET_CHAIN_EXPLORER_URL || NETWORK.explorerUrl,
      chains: EVM_CHAINS,
    });
    if (!publicationChain) {
      return res.status(400).json({ error: "Unsupported or unconfigured mainnet chainId.", code: "UNSUPPORTED_CHAIN" });
    }
    const markets = await getMarketActivity(publicationChain.chainId, publicationChain.managerAddress, {
      withComments: publicationChain.chainId === NETWORK.chainId,
    });
    res.set("Cache-Control", "public, max-age=60");
    return res.json({ chainId: publicationChain.chainId, manager: publicationChain.managerAddress.toLowerCase(), markets });
  } catch (error) {
    return next(error);
  }
});

// Regional cards: the latest reading for up to 40 Regional markets (display only; cached 20 minutes per market).
marketsRouter.get("/public/regional-readings", async (req, res, next) => {
  try {
    const ids = String(req.query.ids ?? "").split(",").map((id) => id.trim()).filter((id) => /^[A-Za-z0-9_-]{1,80}$/.test(id)).slice(0, 40);
    const entries = await Promise.all(ids.map(async (id) => [id, await regionalReading(id)] as const));
    res.set("Cache-Control", "public, max-age=300");
    return res.json({ readings: Object.fromEntries(entries.filter(([, reading]) => reading)) });
  } catch (error) {
    return next(error);
  }
});

// Closed markets on the current contract with no result recorded yet. Public: the same facts are on-chain.
marketsRouter.get("/public/awaiting-result", async (req, res, next) => {
  try {
    const requested = typeof req.query.manager === "string" && isAddress(req.query.manager.trim()) ? req.query.manager.trim() : null;
    const manager = requested ?? (CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS || null);
    const requestedChainId = typeof req.query.chainId === "string" ? Number(req.query.chainId) : NETWORK.chainId;
    if (!Number.isSafeInteger(requestedChainId) || requestedChainId <= 0) {
      return res.status(400).json({ error: "Invalid chainId." });
    }
    const markets = await listMarketsAwaitingResult({ manager, chainId: requestedChainId });
    res.set("Cache-Control", "public, max-age=30");
    return res.json({ manager, markets });
  } catch (error) {
    return next(error);
  }
});

// Milestone 3: today's headline market (owner's pin today, otherwise picked by importance). Public, cached 5 minutes.
marketsRouter.get("/market-of-the-day", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "public, max-age=60");
    return res.json({ market: await getMarketOfTheDay() });
  } catch (error) {
    return next(error);
  }
});

// Milestone 4 track record: every settled market, how often the crowd was right, votes and disputes. Public.
// ?category=Crypto and ?month=2026-12 filter the list; the headline numbers always cover every settled market.
marketsRouter.get("/track-record", async (req, res, next) => {
  try {
    const category = typeof req.query.category === "string" ? req.query.category.trim().slice(0, 40) : undefined;
    const month = typeof req.query.month === "string" ? req.query.month.trim() : undefined;
    const disputedOnly = req.query.disputes === "1" || req.query.disputes === "true";
    res.set("Cache-Control", "public, max-age=60");
    return res.json(await getTrackRecord({ category: category || undefined, month, disputedOnly }));
  } catch (error) {
    return next(error);
  }
});

// Milestone 4 validator profiles: each Verify seat's votes, participation, agreement and speed. Public.
marketsRouter.get("/validator-profiles", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "public, max-age=120");
    return res.json(await getValidatorProfiles());
  } catch (error) {
    return next(error);
  }
});

// Milestone 4 fees, public part (owner's decision): the fee rules and the contract, treasury and pool addresses only.
marketsRouter.get("/treasury", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "public, max-age=300");
    return res.json(await getFeeRules());
  } catch (error) {
    return next(error);
  }
});

// Owner only: fees earned (all-time and 30 days), the split, and recent fee payments.
marketsRouter.post("/admin/treasury/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid owner wallet address is required." });
    const { address } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the owner wallet can see fees earned." });
    return res.status(200).json(await getTreasuryReport());
  } catch (error) { return next(error); }
});

// Owner only: every fee the platform charges on this network (each chain), and the wallets it went to, half hidden.
marketsRouter.post("/admin/platform-fees/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: z.string().refine(isAddress, "Invalid wallet address") }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid owner wallet address is required." });
    const { address } = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the owner wallet can see platform fees." });
    res.set("Cache-Control", "no-store");
    return res.status(200).json(await getPlatformFeesReport());
  } catch (error) { return next(error); }
});

// Milestone 3 market page: the crowd's YES share over the last 14 days (hourly points, at most 400), for the odds chart.
marketsRouter.get("/onchain/:id/odds-history", async (req, res, next) => {
  try {
    const id = req.params.id;
    if (!/^[1-9][0-9]{0,77}$/.test(id)) return res.status(400).json({ error: "Invalid market ID." });
    const publicationChain = resolveMarketPublicationChain({
      requestedChainId: req.query.chainId,
      network: NETWORK,
      legacyManager: CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS,
      legacyRpcUrl: getRpcUrl(),
      legacyExplorerUrl: process.env.ASSET_CHAIN_EXPLORER_URL || NETWORK.explorerUrl,
      chains: EVM_CHAINS,
    });
    if (!publicationChain) {
      return res.status(400).json({ error: "Unsupported or unconfigured mainnet chainId.", code: "UNSUPPORTED_CHAIN" });
    }
    const market = publicationChain.source === "registry"
      ? await getPublishedMarketByOnchainIdForChain({ chainId: publicationChain.chainId, marketId: id })
      : await getPublishedMarketByOnchainId(id);
    if (!market?.onchainManagerAddress) return res.status(404).json({ error: "Market not found." });
    const to = new Date();
    const from = new Date(to.getTime() - 14 * 86_400_000);
    res.set("Cache-Control", "public, max-age=300");
    return res.json({
      chainId: publicationChain.chainId,
      points: await oddsHistory(market.onchainManagerAddress, id, from, to, 1000, publicationChain.chainId),
    });
  } catch (error) {
    return next(error);
  }
});

marketsRouter.get("/public", async (req, res, next) => {
  // Whether this request asks for finished markets of every age too (?include=finished).
  const wholeList = includesFinished(req.query.include);
  try {
    const key = `public:${String(req.query.chainId ?? "")}:${wholeList ? "all" : "recent"}`;
    const cached = publicListCache.get(key) ?? null;
    const action = publicListAction(cached?.at ?? null, Date.now());
    if (action !== "build" && cached) {
      if (action === "stale") void refreshPublicList(key, buildPublicList).catch(() => undefined);
      res.set("Cache-Control", "public, max-age=15");
      return res.status(cached.value.status).json(cached.value.body);
    }
    const built = await refreshPublicList(key, buildPublicList);
    if (built.status === 200) res.set("Cache-Control", "public, max-age=15");
    return res.status(built.status).json(built.body);
  } catch (error) {
    return next(error);
  }

  async function buildPublicList(): Promise<PublicList> {
    // Omitted chainId preserves the existing single-network catalogue. Explicit selection is
    // resolved only through the server registry and uses chain-scoped publication rows.
    const publicationChain = resolveMarketPublicationChain({
      requestedChainId: req.query.chainId,
      network: NETWORK,
      legacyManager: CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS,
      legacyRpcUrl: getRpcUrl(),
      legacyExplorerUrl: process.env.ASSET_CHAIN_EXPLORER_URL || NETWORK.explorerUrl,
      chains: EVM_CHAINS,
    });
    if (!publicationChain) {
      return { status: 400, body: { error: "Unsupported or unconfigured mainnet chainId.", code: "UNSUPPORTED_CHAIN" } };
    }
    // Every published market (up to the store's safety ceiling). On-chain reads stay light: a market
    // in a final state is read once and remembered, and the rest are read 10 at a time.
    const markets = publicationChain.source === "registry"
      ? await listPublishedMarketsForChain({ chainId: publicationChain.chainId, limit: MAX_PUBLISHED_MARKETS })
      : await listPublishedMarkets({ limit: MAX_PUBLISHED_MARKETS });
    const client = publicationChain.source === "registry"
      ? createEvmPublicClient(publicationChain.chainId)
      : createPublicClient({ transport: http(publicationChain.rpcUrls[0]) });
    const chainId = await client.getChainId();
    if (chainId !== publicationChain.chainId) {
      return { status: 503, body: { error: `Configured RPC does not report chainId ${publicationChain.chainId}.` } };
    }

    const lifecycleNames = ["OPEN", "CLOSED", "DISPUTED", "SETTLED", "REFUNDABLE", "CANCELLED", "ARBITRATION"] as const;
    // Finished markets more than a week past their close leave the default list (owner, 29 Dec 2026). Ones already
    // known to be final are left out before any work is done on them.
    const builtAt = Date.now();
    const listChainId = publicationChain.chainId;
    const knownFinalOf = (market: (typeof markets)[number]) => market.onchainMarketId && market.onchainManagerAddress
      ? FINAL_LIFECYCLE_CACHE.get(`${listChainId}:${market.onchainManagerAddress.toLowerCase()}:${market.onchainMarketId}`) ?? null
      : null;
    const listed = wholeList
      ? markets
      : markets.filter((market) => shownInPublicList({ closesAt: market.closesAt, onchainLifecycleStatus: knownFinalOf(market) }, builtAt));
    const acceptedTeamIdentity = await listAcceptedFootballTeamIdentity(listed.map((market) => market.id));
    const readMarkets = await mapWithConcurrency(listed, 10, async (market) => {
      const rule = market.resolutionRule as typeof market.resolutionRule & {
        query?: { coinId?: string; protocol?: string; rwaSlug?: string; cmcSlug?: string; search?: string };
      };
      // Economics markets use FRED and exchange-rate data, never DeFiLlama protocols or coins,
      // so they get no protocol or coin logo; the app draws its own icon for them.
      const isEconomics = (market as { category?: string }).category === "Economics";
      const assetIdentity = isEconomics ? null : await getMarketAssetIdentity({
        coinId: rule.query?.coinId,
        protocol: rule.query?.protocol,
        rwaSlug: rule.query?.rwaSlug,
        cmcSlug: rule.query?.cmcSlug,
        marketText: `${market.question} ${market.description ?? ""} ${rule.query?.search ?? ""}`,
      });
      // Keep publication approval separate from the live contract lifecycle.
      // If an individual read fails, return null rather than guessing a status.
      if (!market.onchainMarketId || !market.onchainManagerAddress ||
          !isAddress(market.onchainManagerAddress) ||
          getAddress(market.onchainManagerAddress) !== getAddress(publicationChain.managerAddress)) {
        return { ...market, onchainLifecycleStatus: null, teamIdentity: acceptedTeamIdentity.get(market.id) ?? null, assetIdentity };
      }
      const finalKey = `${publicationChain.chainId}:${market.onchainManagerAddress.toLowerCase()}:${market.onchainMarketId}`;
      const knownFinal = FINAL_LIFECYCLE_CACHE.get(finalKey);
      if (knownFinal) {
        return { ...market, onchainLifecycleStatus: knownFinal, teamIdentity: acceptedTeamIdentity.get(market.id) ?? null, assetIdentity };
      }
      try {
        const onchain = await client.readContract({
          address: getAddress(market.onchainManagerAddress),
          abi: marketTypeAbi,
          functionName: "getMarket",
          args: [BigInt(market.onchainMarketId)],
        });
        const status = lifecycleNames[Number(onchain.status)] ?? "UNKNOWN";
        // Settled, cancelled and refundable markets never change status again, so each is read once.
        if (status === "SETTLED" || status === "CANCELLED" || status === "REFUNDABLE") FINAL_LIFECYCLE_CACHE.set(finalKey, status);
        return {
          ...market,
          onchainLifecycleStatus: status,
          teamIdentity: acceptedTeamIdentity.get(market.id) ?? null,
          assetIdentity,
        };
      } catch {
        return { ...market, onchainLifecycleStatus: null, teamIdentity: acceptedTeamIdentity.get(market.id) ?? null, assetIdentity };
      }
    });

    const marketsWithLifecycle = wholeList ? readMarkets : readMarkets.filter((market) => shownInPublicList(market, builtAt));

    return {
      status: 200,
      body: {
        ...(publicationChain.source === "registry" ? { chainId: publicationChain.chainId } : {}),
        // Deep audit D1: markets whose number a player can move carry a label and low stake caps.
        // Team logo links known to be API-Sports' grey "image not available" picture or gone: the site shows the
        // team's initials for them (owner, 19 Dec 2026). New links are checked in the background for the next list.
        markets: marketsWithLifecycle.map((market) => {
          const missingLogos = [...knownMissingLogos(marketLogoUrls(market.resolutionRule))];
          return { ...market, influence: marketInfluence(market.resolutionRule), ...(missingLogos.length ? { missingLogos } : {}) };
        }),
        count: marketsWithLifecycle.length,
      },
    };
  }
});

marketsRouter.get("/proposals/:id", async (req, res, next) => {
  try {
    const idResult = z.string().uuid().safeParse(req.params.id);
    const addressResult = z.string().refine(isAddress, "Invalid wallet address").safeParse(req.query.address);

    if (!idResult.success) {
      return res.status(400).json({ error: "Invalid proposal ID" });
    }
    if (!addressResult.success) {
      return res.status(400).json({ error: "A valid wallet address is required." });
    }

    const address = addressResult.data;
    if (!await verifyWalletSession(sessionToken(req), address)) {
      return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    }

    const proposal = await getMarketProposal(idResult.data);
    if (!proposal) {
      return res.status(404).json({ error: "Market proposal not found" });
    }

    const isOwner = proposal.walletAddress?.toLowerCase() === address.toLowerCase();
    const canReview = isAdminWallet(address) || isMarketCreatorWallet(address);
    if (!isOwner && !canReview) {
      return res.status(403).json({ error: "You are not authorized to view this proposal." });
    }

    return res.status(200).json({ proposal });
  } catch (error) {
    return next(error);
  }
});


const marketCreatedAbi = [{
  type: "event",
  name: "MarketCreated",
  anonymous: false,
  inputs: [
    { indexed: true, name: "marketId", type: "uint256" },
    { indexed: true, name: "creator", type: "address" },
    { indexed: false, name: "stablecoin", type: "uint8" },
    { indexed: false, name: "closeTime", type: "uint64" },
    { indexed: false, name: "question", type: "string" },
  ],
}] as const;

const marketTypeAbi = [{
  type: "function",
  name: "getMarket",
  stateMutability: "view",
  inputs: [{ name: "marketId", type: "uint256" }],
  outputs: [{
    name: "market",
    type: "tuple",
    components: [
      { name: "id", type: "uint256" },
      { name: "creator", type: "address" },
      { name: "marketType", type: "uint8" },
      { name: "stablecoin", type: "uint8" },
      { name: "question", type: "string" },
      { name: "resolutionRules", type: "string" },
      { name: "evidenceSource", type: "string" },
      { name: "closeTime", type: "uint64" },
      { name: "challengePeriod", type: "uint64" },
      { name: "resolvedAt", type: "uint64" },
      { name: "totalYes", type: "uint256" },
      { name: "totalNo", type: "uint256" },
      { name: "totalStaked", type: "uint256" },
      { name: "outcome", type: "uint8" },
      { name: "status", type: "uint8" },
      { name: "evidenceHash", type: "bytes32" },
    ],
  }],
}] as const;

// Session-authenticated publication recording reuses the wallet verification session.
marketsRouter.post("/admin/proposals/:id/publish/session", async (req, res, next) => {
  try {
    const idResult = z.string().uuid().safeParse(req.params.id);
    const bodyResult = z.object({
      txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
      marketId: z.string().regex(/^[1-9][0-9]*$/),
      address: z.string().refine(isAddress, "Invalid wallet address"),
      chainId: z.number().int().positive().optional(),
    }).safeParse(req.body);
    if (!idResult.success || !bodyResult.success) {
      return res.status(400).json({ error: "A valid proposal ID, transaction hash, market ID, and wallet authentication are required." });
    }

    const { txHash, marketId, address } = bodyResult.data;
    if (!await verifyWalletSession(sessionToken(req), address)) {
      return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    }
    // Manual publication recording is owner-only; the lifecycle bot publishes approved markets itself.
    if (!isAdminWallet(address)) {
      return res.status(403).json({ error: "Only the owner wallet can publish a market." });
    }

    const proposal = await getMarketProposal(idResult.data);
    if (!proposal) return res.status(404).json({ error: "Market proposal not found." });
    if (proposal.status !== "APPROVED") {
      return res.status(409).json({ error: "Only approved proposals can be linked to an on-chain market." });
    }

    const publicationChain = resolveMarketPublicationChain({
      requestedChainId: bodyResult.data.chainId,
      network: NETWORK,
      legacyManager: CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS,
      legacyRpcUrl: getRpcUrl(),
      legacyExplorerUrl: process.env.ASSET_CHAIN_EXPLORER_URL || NETWORK.explorerUrl,
      chains: EVM_CHAINS,
    });
    if (!publicationChain) {
      return res.status(503).json({
        error: bodyResult.data.chainId === undefined
          ? `A verified ${NETWORK.label} manager address and chain configuration are required.`
          : "This mainnet chain is not fully configured for market publication.",
        code: "CHAIN_PUBLICATION_NOT_CONFIGURED",
      });
    }
    const { managerAddress: manager, chainId: expectedChainId } = publicationChain;
    const client = publicationChain.source === "registry"
      ? createEvmPublicClient(expectedChainId)
      : createPublicClient({ transport: http(publicationChain.rpcUrls[0]) });
    const actualChainId = await client.getChainId();
    if (actualChainId !== expectedChainId) {
      return res.status(503).json({ error: `Configured RPC does not report the expected ${NETWORK.label} chain ID.` });
    }

    const receipt = await client.getTransactionReceipt({ hash: txHash as `0x${string}` });
    const transaction = await client.getTransaction({ hash: txHash as `0x${string}` });
    const onchainMarket = await client.readContract({
      address: getAddress(manager),
      abi: marketTypeAbi,
      functionName: "getMarket",
      args: [BigInt(marketId)],
    });
    const expectedMarketType = proposal.origin === "AUTOMATED" ? 1 : 0;
    if (Number(onchainMarket.marketType) !== expectedMarketType) {
      return res.status(400).json({
        error: proposal.origin === "AUTOMATED"
          ? "The on-chain market is not classified as AUTOMATED by the current contract."
          : "The on-chain market is not classified as MANUAL by the current contract.",
      });
    }


    const matching = parseEventLogs({
      abi: marketCreatedAbi,
      logs: receipt.logs.filter((log) => getAddress(log.address) === getAddress(manager)),
      eventName: "MarketCreated",
      strict: false,
    }).find((event) => event.args.marketId?.toString() === marketId);

    const evidenceError = verifyPublicationEvidence({
      expectedChainId,
      actualChainId,
      receiptStatus: receipt.status,
      transactionTo: transaction.to,
      transactionFrom: transaction.from,
      managerAddress: getAddress(manager),
      authenticatedWallet: address,
      marketId,
      eventMarketId: matching?.args.marketId?.toString() ?? null,
      expectedQuestion: proposal.question,
      eventQuestion: matching?.args.question ?? null,
      eventStablecoin: matching?.args.stablecoin === undefined ? null : Number(matching.args.stablecoin),
      eventCloseTime: matching?.args.closeTime ?? null,
      expectedCloseTime: BigInt(Math.floor(Date.parse(proposal.closesAt) / 1000)),
      marketChallengePeriod: Number(onchainMarket.challengePeriod),
      eventCreator: matching?.args.creator ?? null,
    });
    if (evidenceError) {
      const status = evidenceError.startsWith("Configured RPC") ? 503
        : evidenceError.startsWith("Transaction sender") ? 403
        : 400;
      return res.status(status).json({ error: evidenceError });
    }

    const stored = publicationChain.source === "registry"
      ? await recordMarketChainPublication({
          proposalId: proposal.id,
          marketId,
          transactionHash: txHash.toLowerCase(),
          managerAddress: getAddress(manager),
          chainId: actualChainId,
        })
      : await recordOnchainPublication({
          id: proposal.id,
          marketId,
          txHash: txHash.toLowerCase(),
          managerAddress: getAddress(manager),
          chainId: actualChainId,
        });
    if (!stored) {
      return res.status(409).json({ error: "Publication could not be recorded. Confirm the proposal is still approved and has not already been published." });
    }
    await markPaidSubmissionPublishedForProposal({ proposalId: proposal.id, marketId });
    const storedProposal = publicationChain.source === "registry"
      ? { ...proposal, onchainMarketId: marketId, onchainTxHash: txHash.toLowerCase(), onchainManagerAddress: getAddress(manager), onchainChainId: actualChainId, visibility: "PUBLIC" as const }
      : stored;

    return res.status(200).json({
      message: "Verified on-chain publication recorded.",
      proposal: storedProposal,
      publication: {
        marketId,
        txHash: txHash.toLowerCase(),
        managerAddress: getAddress(manager),
        chainId: actualChainId,
        explorerUrl: `${publicationChain.explorerUrl}/tx/${txHash}`,
      },
    });
  } catch (error) {
    if (error instanceof Error && (
      error.message.includes("already has a recorded on-chain publication") ||
      error.message.includes("already recorded for another proposal")
    )) {
      return res.status(409).json({ error: error.message });
    }
    return next(error);
  }
});

marketsRouter.get("/public/:marketId/verification", async (req, res, next) => {
  try {
    const id = req.params.marketId;
    if (!/^[1-9][0-9]*$/.test(id) || id.length > 78) return res.status(400).json({ error: "Invalid market ID." });
    const publicationChain = resolveMarketPublicationChain({
      requestedChainId: req.query.chainId,
      network: NETWORK,
      legacyManager: CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS,
      legacyRpcUrl: getRpcUrl(),
      legacyExplorerUrl: process.env.ASSET_CHAIN_EXPLORER_URL || NETWORK.explorerUrl,
      chains: EVM_CHAINS,
    });
    if (!publicationChain) return res.status(400).json({ error: "Unsupported or unconfigured mainnet chainId.", code: "UNSUPPORTED_CHAIN" });

    const requestedManager = typeof req.query.manager === "string" ? req.query.manager.trim() : undefined;
    if (requestedManager && (!isAddress(requestedManager) || requestedManager.toLowerCase() !== publicationChain.managerAddress.toLowerCase())) {
      return res.status(404).json({ error: "Published market not found." });
    }

    let proposal: { id: string; onchain_manager_address: string; origin: string; resolvesAt: string | Date | null } | undefined;
    if (publicationChain.source === "registry") {
      const market = await getPublishedMarketByOnchainIdForChain({ chainId: publicationChain.chainId, marketId: id });
      if (market?.onchainManagerAddress?.toLowerCase() === publicationChain.managerAddress.toLowerCase()) {
        proposal = { id: market.id, onchain_manager_address: market.onchainManagerAddress, origin: market.origin, resolvesAt: market.resolvesAt };
      }
    } else {
      const scope = managerScope(requestedManager, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS, 3);
      const p = await database.query(
        `SELECT id, onchain_manager_address, origin, "resolvesAt" FROM market_proposals
          WHERE onchain_market_id=$1 AND onchain_chain_id=$2 AND status='APPROVED' AND visibility='PUBLIC'${scope.sql}
          ORDER BY "submittedAt" DESC LIMIT 1`,
        [id, publicationChain.chainId, ...scope.values],
      );
      if (p.rows[0]) proposal = p.rows[0] as typeof proposal;
    }
    if (!proposal) return res.status(404).json({ error: "Published market not found." });

    const results = await Promise.all([
      database.query("SELECT provider, source_url, retrieved_at, metric, observed_value, comparison, target_value, proposed_outcome, evidence_hash, content_hash, status, created_at FROM market_resolution_recommendations WHERE proposal_id=$1", [proposal.id]),
      database.query(
        `SELECT validator_address, outcome, source_url, transaction_hash, recorded_at FROM validator_source_links
          WHERE chain_id=$1 AND manager_address=lower($2) AND market_id=$3 ORDER BY recorded_at ASC`,
        [publicationChain.chainId, proposal.onchain_manager_address, id],
      ),
      database.query(
        `SELECT transaction_type, transaction_hash, recorded_at FROM market_lifecycle_transactions
          WHERE chain_id=$1 AND manager_address=lower($2) AND market_id=$3 ORDER BY recorded_at ASC`,
        [publicationChain.chainId, proposal.onchain_manager_address, id],
      ),
    ]);
    const rec = results[0].rows[0];
    if (!rec) return res.status(200).json({ verification: null, expectedResultBy: proposal.resolvesAt ? new Date(proposal.resolvesAt).toISOString() : null });
    const votes = results[1].rows;
    const txs = results[2].rows;
    const indexedFinal = await database.query<{ tx_hash: string; block_timestamp: Date }>(
      `SELECT tx_hash, block_timestamp FROM onchain_stats_events
        WHERE chain_id=$1 AND manager_address=lower($2) AND market_id=$3 AND event_name='MarketFinalized'
        ORDER BY block_number DESC LIMIT 1`,
      [publicationChain.chainId, proposal.onchain_manager_address, id],
    ).catch(() => ({ rows: [] as Array<{ tx_hash: string; block_timestamp: Date }> }));
    const finalTx = txs.find((x: any) => x.transaction_type === "FINALIZATION")
      || (indexedFinal.rows[0] ? { transaction_hash: indexedFinal.rows[0].tx_hash, recorded_at: indexedFinal.rows[0].block_timestamp } : null);
    const payouts = txs.filter((x: any) => x.transaction_type === "PAYOUT");
    return res.status(200).json({ verification: { provider: rec.provider, sourceUrl: rec.source_url, retrievedAt: new Date(rec.retrieved_at).toISOString(), metric: rec.metric, observedValue: Number(rec.observed_value), comparison: rec.comparison, targetValue: Number(rec.target_value), proposedOutcome: rec.proposed_outcome, evidenceHash: rec.evidence_hash, contentHash: rec.content_hash, evidencePayload: evidencePayloadForRecord(rec), recommendationStatus: rec.status, preparedAt: new Date(rec.created_at).toISOString(), validatorCount: votes.length, validatorThreshold: proposal.origin === "AUTOMATED" ? 1 : 2, validatorConsensus: { yes: votes.filter((x: any) => Number(x.outcome) === 1).length, no: votes.filter((x: any) => Number(x.outcome) === 2).length, invalid: votes.filter((x: any) => Number(x.outcome) === 3).length }, validators: votes.map((x: any) => ({ validatorAddress: x.validator_address, outcome: Number(x.outcome), sourceUrl: x.source_url, transactionHash: x.transaction_hash, recordedAt: new Date(x.recorded_at).toISOString() })), finalizationTransaction: finalTx ? { hash: finalTx.transaction_hash, recordedAt: new Date(finalTx.recorded_at).toISOString() } : null, payoutTransactions: payouts.map((x: any) => ({ hash: x.transaction_hash, recordedAt: new Date(x.recorded_at).toISOString() })), settlementStatus: finalTx ? (payouts.length ? "PAYOUTS_PROCESSING" : "FINALIZED") : "AWAITING_FINALIZATION", explorerBaseUrl: publicationChain.explorerUrl } });
  } catch (error) { return next(error); }
});
export default marketsRouter;
