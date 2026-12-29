import { Router, type Request } from "express";
import { getAddress, isAddress } from "viem";
import { z } from "zod";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { VIEW_ONLY_WALLET_ERROR, isAdminWallet, isRegionalCreatorWallet, isViewOnlyWallet } from "../services/adminAuth.js";
import { cleanComment } from "../services/engagementRules.js";
import {
  addComment, approveCompetition, competitionReview, getCompetition, listComments, listWatch, moderationQueue, placePracticePick, practiceSummary,
  predictorLeaderboard, reportComment, setCommentHidden, setCompetition, setWatch, topUpPractice, walletStats,
} from "../services/engagementStore.js";
import { EARLY_TESTER_MIN_SETTLED, listEarlyTesters } from "../services/earlyTesters.js";
import { NETWORK } from "../config/network.js";
import { matchCardSettings } from "../services/matchCardKeeper.js";
import { matchCardExists } from "../services/matchCardStore.js";
import { postApprovedWinners } from "../services/engagementJobs.js";
import { walletNotifications } from "../services/walletNotifications.js";
import { cleanSeenKeys, getNotificationReads, markNotificationsSeen, type NotificationReads } from "../services/notificationReads.js";

/**
 * Milestone 5 engagement API. Reading is public (comments, stats, leaderboards, competition, practice records);
 * anything that writes needs a verified wallet session, and moderation needs the owner or a Support admin wallet.
 * One exception: marking the bell as opened needs no sign-in, like reading it (see notificationReads.ts).
 */
const engagementRouter = Router();

const address = z.string().refine(isAddress, "Invalid wallet address");
const marketId = z.string().regex(/^[1-9][0-9]{0,30}$/, "Invalid market");
const lower = (value: string) => getAddress(value).toLowerCase();

/** The signed-in wallet (lowercase) or null after answering the request with the reason. */
async function signedIn(req: Request, res: import("express").Response): Promise<string | null> {
  const parsed = address.safeParse(req.body?.address);
  if (!parsed.success) { res.status(400).json({ error: "A valid wallet address is required." }); return null; }
  if (!await verifyWalletSession(bearerToken(req.header("authorization")), parsed.data)) {
    res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    return null;
  }
  return lower(parsed.data);
}

const isModerator = (wallet: string) => isAdminWallet(wallet) || isRegionalCreatorWallet(wallet);
const fail = (res: import("express").Response, error: unknown, fallback: string) =>
  res.status(400).json({ error: error instanceof Error && error.message.length < 160 ? error.message : fallback });

// ---------------------------------------------------------------- watchlist

engagementRouter.post("/watchlist/session", async (req, res, next) => {
  try {
    const wallet = await signedIn(req, res); if (!wallet) return;
    return res.json({ watchlist: await listWatch(wallet) });
  } catch (error) { return next(error); }
});

engagementRouter.post("/watchlist/toggle/session", async (req, res) => {
  const wallet = await signedIn(req, res); if (!wallet) return;
  const parsed = z.object({ marketId, watch: z.boolean() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose a market." });
  try {
    await setWatch(wallet, parsed.data.marketId, parsed.data.watch);
    return res.json({ ok: true });
  } catch (error) { return fail(res, error, "Could not update your watchlist."); }
});

// ---------------------------------------------------------------- comments

engagementRouter.get("/comments/:marketId", async (req, res, next) => {
  try {
    const parsed = marketId.safeParse(req.params.marketId);
    if (!parsed.success) return res.status(400).json({ error: "Invalid market." });
    res.set("Cache-Control", "public, max-age=10");
    return res.json({ comments: await listComments(parsed.data) });
  } catch (error) { return next(error); }
});

// Match cards (owner, 26 Dec 2026): each card has its own comments, under the card's number on the cards contract.
engagementRouter.get("/comments/card/:cardId", async (req, res, next) => {
  try {
    const parsed = marketId.safeParse(req.params.cardId);
    const cards = matchCardSettings().contract;
    if (!parsed.success || !cards) return res.status(400).json({ error: "Invalid card." });
    res.set("Cache-Control", "public, max-age=10");
    return res.json({ comments: await listComments(parsed.data, cards) });
  } catch (error) { return next(error); }
});

engagementRouter.post("/comments/session", async (req, res) => {
  const wallet = await signedIn(req, res); if (!wallet) return;
  const cards = matchCardSettings().contract;
  const card = req.body?.cardId !== undefined ? marketId.safeParse(req.body.cardId) : null;
  if (card && (!card.success || !cards)) return res.status(400).json({ error: "Choose a card." });
  const market = card ? card : marketId.safeParse(req.body?.marketId);
  if (!market.success) return res.status(400).json({ error: "Choose a market." });
  const body = cleanComment(req.body?.body);
  if ("error" in body) return res.status(400).json({ error: body.error });
  try {
    const scope = card && cards ? { manager: cards, exists: (id: string) => matchCardExists(NETWORK.chainId, cards, id) } : undefined;
    return res.status(201).json(await addComment(wallet, market.data, body.text, scope));
  } catch (error) { return fail(res, error, "Could not post your comment."); }
});

engagementRouter.post("/comments/:id/report/session", async (req, res) => {
  const wallet = await signedIn(req, res); if (!wallet) return;
  if (!/^\d{1,18}$/.test(req.params.id)) return res.status(400).json({ error: "Invalid comment." });
  try { await reportComment(wallet, req.params.id); return res.json({ ok: true }); } catch (error) { return fail(res, error, "Could not report this comment."); }
});

engagementRouter.post("/comments/:id/hide/session", async (req, res) => {
  const wallet = await signedIn(req, res); if (!wallet) return;
  if (!isModerator(wallet)) return res.status(403).json({ error: "Only the owner or a Support admin can hide comments." });
  if (!/^\d{1,18}$/.test(req.params.id)) return res.status(400).json({ error: "Invalid comment." });
  try { await setCommentHidden(wallet, req.params.id, req.body?.hidden !== false); return res.json({ ok: true }); } catch (error) { return fail(res, error, "Could not update this comment."); }
});

engagementRouter.post("/moderation/session", async (req, res, next) => {
  try {
    const wallet = await signedIn(req, res); if (!wallet) return;
    if (!isModerator(wallet)) return res.status(403).json({ error: "Only the owner or a Support admin can moderate comments." });
    return res.json({ comments: await moderationQueue(matchCardSettings().contract) });
  } catch (error) { return next(error); }
});

// ---------------------------------------------------------------- stats, leaderboards, competition

engagementRouter.get("/early-testers", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "public, max-age=300");
    const wallets = await listEarlyTesters();
    return res.json({ network: NETWORK.name, minimumSettled: EARLY_TESTER_MIN_SETTLED, count: wallets.length, wallets });
  } catch (error) { return next(error); }
});

engagementRouter.get("/stats/:address", async (req, res, next) => {
  try {
    const parsed = address.safeParse(req.params.address);
    if (!parsed.success) return res.status(400).json({ error: "Invalid wallet address." });
    res.set("Cache-Control", "public, max-age=60");
    return res.json(await walletStats(lower(parsed.data)));
  } catch (error) { return next(error); }
});

// The bell: results, payouts, refunds and points for one wallet, and what the wallet has already seen there.
// Public data, so no sign-in. Not cached, so opening the bell on one device clears it on the next refresh elsewhere.
engagementRouter.get("/notifications/:address", async (req, res, next) => {
  try {
    const parsed = address.safeParse(req.params.address);
    if (!parsed.success) return res.status(400).json({ error: "Invalid wallet address." });
    const wallet = lower(parsed.data);
    const [feed, seen] = await Promise.all([
      walletNotifications(wallet),
      getNotificationReads(wallet).catch((): NotificationReads | null => null),
    ]);
    res.set("Cache-Control", "private, no-cache");
    return res.json({ ...feed, seen });
  } catch (error) { return next(error); }
});

// The bell was opened with these items in it (owner's request, 29 Dec 2026). No sign-in, like reading the bell.
engagementRouter.post("/notifications/:address/seen", async (req, res, next) => {
  try {
    const parsed = address.safeParse(req.params.address);
    if (!parsed.success) return res.status(400).json({ error: "Invalid wallet address." });
    return res.json({ seen: await markNotificationsSeen(lower(parsed.data), cleanSeenKeys(req.body?.keys)) });
  } catch (error) { return next(error); }
});

engagementRouter.get("/leaderboard", async (req, res, next) => {
  try {
    const period = req.query.period === "all" ? "all" : "week";
    const category = typeof req.query.category === "string" && req.query.category.trim() ? req.query.category.trim().slice(0, 40) : undefined;
    res.set("Cache-Control", "public, max-age=60");
    return res.json(await predictorLeaderboard({ period, category }));
  } catch (error) { return next(error); }
});

engagementRouter.get("/competition", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "public, max-age=60");
    return res.json(await getCompetition());
  } catch (error) { return next(error); }
});

/** Owner only: this week's (or next week's) prizes and sponsor. The owner pays prizes by hand. */
engagementRouter.post("/competition/session", async (req, res) => {
  const wallet = await signedIn(req, res); if (!wallet) return;
  if (!isAdminWallet(wallet)) return res.status(403).json({ error: "Only the owner wallet can set prizes." });
  const parsed = z.object({ prizes: z.string().max(300), sponsor: z.string().max(80).default(""), nextWeek: z.boolean().default(false) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Prizes up to 300 characters, sponsor up to 80." });
  try { await setCompetition(wallet, parsed.data); return res.json({ ok: true }); } catch (error) { return fail(res, error, "Could not save the prizes."); }
});

/** Owner only (deep audit D3): last week's top 10 with flags, and whether the winners are approved. */
engagementRouter.post("/competition/review/session", async (req, res) => {
  const wallet = await signedIn(req, res); if (!wallet) return;
  if (!isAdminWallet(wallet)) return res.status(403).json({ error: "Only the owner wallet can review the competition." });
  try { return res.json(await competitionReview()); } catch (error) { return fail(res, error, "Could not load last week's competition."); }
});

/** Owner only (deep audit D3): approve last week's winners; only then are they posted to the main channel. */
engagementRouter.post("/competition/approve/session", async (req, res) => {
  const wallet = await signedIn(req, res); if (!wallet) return;
  if (!isAdminWallet(wallet)) return res.status(403).json({ error: "Only the owner wallet can approve winners." });
  const parsed = z.object({ winners: z.array(address).max(10) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose up to 10 wallets from last week's top 10." });
  try {
    const approved = await approveCompetition(wallet, parsed.data.winners.map(lower));
    const posted = await postApprovedWinners(approved.week).catch(() => false);
    return res.json({ ok: true, ...approved, posted });
  } catch (error) { return fail(res, error, "Could not approve the winners."); }
});

// ---------------------------------------------------------------- practice mode

engagementRouter.get("/practice/:address", async (req, res, next) => {
  try {
    const parsed = address.safeParse(req.params.address);
    if (!parsed.success) return res.status(400).json({ error: "Invalid wallet address." });
    return res.json(await practiceSummary(lower(parsed.data)));
  } catch (error) { return next(error); }
});

engagementRouter.post("/practice/pick/session", async (req, res) => {
  const wallet = await signedIn(req, res); if (!wallet) return;
  if (isViewOnlyWallet(wallet)) return res.status(403).json({ error: VIEW_ONLY_WALLET_ERROR });
  const parsed = z.object({ marketId, yes: z.boolean(), amount: z.number().int() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose a market, a side and an amount." });
  try { return res.json(await placePracticePick(wallet, parsed.data.marketId, parsed.data.yes, parsed.data.amount)); } catch (error) { return fail(res, error, "Could not place your practice pick."); }
});

engagementRouter.post("/practice/top-up/session", async (req, res) => {
  const wallet = await signedIn(req, res); if (!wallet) return;
  if (isViewOnlyWallet(wallet)) return res.status(403).json({ error: VIEW_ONLY_WALLET_ERROR });
  try { return res.json({ balance: await topUpPractice(wallet) }); } catch (error) { return fail(res, error, "Could not top up."); }
});

export default engagementRouter;
