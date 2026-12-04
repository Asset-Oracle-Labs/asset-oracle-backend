import { Router, type Request } from "express";
import { isAddress } from "viem";
import { z } from "zod";
import { isAdminWallet, isRegionalCreatorWallet } from "../services/adminAuth.js";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { RELEASE_EVENTS } from "../services/officialReleaseCalendar.js";
import { checkReleaseSchedule, checkReleaseSubmission } from "../services/releaseSubmissionRules.js";
import { createReleaseSchedule, decideReleaseSchedule, describeSchedule, listReleaseSchedulesBy, listReleaseSchedulesForReview } from "../services/releaseSchedules.js";
import {
  countPendingReleaseSubmissions,
  createReleaseSubmission,
  decideReleaseSubmission,
  listReleaseSubmissionsBy,
  listReleaseSubmissionsForReview,
} from "../services/releaseCalendarStore.js";
import { notifyOnce } from "../services/telegramNotifier.js";
import { adminCard, shortAddress } from "../services/adminMessages.js";
import { formatShortLagos } from "../services/botDigests.js";

/**
 * Release dates for the official calendar, submitted on the site. Regional creators submit Regional events (CBN, NBS,
 * GSS, KNBS, Stats SA); the owner wallet approves or rejects every submission. Approved dates join the calendar the
 * market generator reads.
 */
const router = Router();
const addressSchema = z.string().refine(isAddress, "Invalid wallet address");
const MAX_PENDING_PER_WALLET = 20;

const token = (req: Request) => bearerToken(req.header("authorization"));
const clean = (text: string) => text.replace(/[<>&]/g, "").slice(0, 200);

/** The events a wallet may submit, for the form. */
router.post("/events/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: addressSchema }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address is required." });
    const { address } = parsed.data;
    if (!await verifyWalletSession(token(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    const owner = isAdminWallet(address);
    if (!owner && !isRegionalCreatorWallet(address)) return res.status(403).json({ error: "Only Regional creators and the owner can submit release dates." });
    const events = Object.entries(RELEASE_EVENTS)
      .filter(([, rule]) => owner || rule.regional)
      .map(([event, rule]) => ({ event, officialSites: rule.hosts, needsObservationDate: !rule.observationIsReleaseDay, canRepeat: rule.observationIsReleaseDay }));
    return res.status(200).json({ events });
  } catch (error) { return next(error); }
});

router.post("/submissions/session", async (req, res, next) => {
  try {
    const parsed = z.object({
      address: addressSchema,
      entry: z.object({
        event: z.string().max(80),
        at: z.string().max(40),
        period: z.string().max(60),
        observationDate: z.string().max(10).optional(),
        source: z.string().max(500),
        note: z.string().max(300).optional(),
      }),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address and release date are required." });
    const { address, entry } = parsed.data;
    if (!await verifyWalletSession(token(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    const owner = isAdminWallet(address);
    if (!owner && !isRegionalCreatorWallet(address)) return res.status(403).json({ error: "Only Regional creators and the owner can submit release dates." });
    const checked = checkReleaseSubmission(entry, { isOwner: owner });
    if (!checked.ok) return res.status(400).json({ error: checked.error });
    if (!owner && await countPendingReleaseSubmissions(address) >= MAX_PENDING_PER_WALLET) {
      return res.status(429).json({ error: `You already have ${MAX_PENDING_PER_WALLET} dates waiting for approval.` });
    }
    // The owner's own date needs no review: it is approved as it is added.
    const stored = await createReleaseSubmission({ ...checked.entry, submittedBy: address }, { approved: owner });
    if (stored === "DUPLICATE") return res.status(409).json({ error: "This event already has a date at that time (waiting or approved)." });
    if (owner) return res.status(201).json({ message: "Date added and approved. It is in the calendar now.", submission: stored });
    const releaseAt = new Date(stored.at).getTime();
    await notifyOnce(`release-date:${stored.id}`, adminCard({
      icon: "🗓️", title: "Release date waiting for your approval",
      facts: [
        ["Event", clean(stored.event)],
        ["Period", clean(stored.period)],
        ["Release (Lagos)", Number.isFinite(releaseAt) ? formatShortLagos(releaseAt) : String(stored.at)],
        ["Submitted by", shortAddress(address)],
        ["Source", clean(stored.source)],
      ],
      action: "Approve or reject it in Admin → Release dates.",
    }), "admin")
      .catch(() => undefined);
    return res.status(201).json({ message: "Date submitted. It goes into the calendar once the owner approves it.", submission: stored });
  } catch (error) { return next(error); }
});

router.post("/submissions/mine/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: addressSchema }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address is required." });
    const { address } = parsed.data;
    if (!await verifyWalletSession(token(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    return res.status(200).json({ submissions: await listReleaseSubmissionsBy(address) });
  } catch (error) { return next(error); }
});

router.post("/submissions/review/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: addressSchema }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address is required." });
    const { address } = parsed.data;
    if (!await verifyWalletSession(token(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the owner wallet can review release dates." });
    return res.status(200).json({ submissions: await listReleaseSubmissionsForReview() });
  } catch (error) { return next(error); }
});

router.post("/submissions/:id/decision/session", async (req, res, next) => {
  try {
    const id = z.string().uuid().safeParse(req.params.id);
    const parsed = z.object({
      address: addressSchema,
      status: z.enum(["APPROVED", "REJECTED"]),
      note: z.string().trim().max(300).optional(),
    }).safeParse(req.body);
    if (!id.success || !parsed.success) return res.status(400).json({ error: "A valid submission, wallet and decision are required." });
    const { address, status, note } = parsed.data;
    if (!await verifyWalletSession(token(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the owner wallet can approve or reject release dates." });
    if (status === "REJECTED" && !note) return res.status(400).json({ error: "Add a short reason when rejecting, so the submitter can fix it." });
    const decided = await decideReleaseSubmission(id.data, status, note ?? null);
    if (!decided) return res.status(409).json({ error: "This date was already decided, or its release time has passed." });
    return res.status(200).json({ message: `Release date ${status.toLowerCase()}.`, submission: decided });
  } catch (error) { return next(error); }
});

// ---------- Repeating schedules: set once, approved once ----------

router.post("/schedules/session", async (req, res, next) => {
  try {
    const parsed = z.object({
      address: addressSchema,
      schedule: z.object({
        event: z.string().max(80), kind: z.string().max(10),
        weekday: z.number().int().optional(), monthDay: z.number().int().optional(),
        timeLagos: z.string().max(5), source: z.string().max(500), note: z.string().max(300).optional(),
      }),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address and schedule are required." });
    const { address, schedule } = parsed.data;
    if (!await verifyWalletSession(token(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    const owner = isAdminWallet(address);
    if (!owner && !isRegionalCreatorWallet(address)) return res.status(403).json({ error: "Only Regional creators and the owner can set release schedules." });
    const checked = checkReleaseSchedule(schedule, { isOwner: owner });
    if (!checked.ok) return res.status(400).json({ error: checked.error });
    // The owner's own schedule needs no review: it is approved as it is added.
    const stored = await createReleaseSchedule({ ...checked.schedule, submittedBy: address }, { approved: owner });
    if (stored === "DUPLICATE") return res.status(409).json({ error: "This event already has a schedule (waiting or approved). Ask the owner to stop it first." });
    if (owner) return res.status(201).json({ message: "Schedule added and approved. The bot opens a market before every release from now on.", schedule: stored });
    await notifyOnce(`release-schedule:${stored.id}`, adminCard({
      icon: "🔁", title: "Repeating schedule waiting for your approval",
      facts: [
        ["Event", clean(stored.event)],
        ["Repeats", describeSchedule(stored)],
        ["Submitted by", shortAddress(address)],
        ["Source", clean(stored.source)],
      ],
      action: "Approve or reject it in Admin → Release dates.",
    }), "admin")
      .catch(() => undefined);
    return res.status(201).json({ message: "Schedule submitted. Markets start once the owner approves it.", schedule: stored });
  } catch (error) { return next(error); }
});

router.post("/schedules/mine/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: addressSchema }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address is required." });
    const { address } = parsed.data;
    if (!await verifyWalletSession(token(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    return res.status(200).json({ schedules: await listReleaseSchedulesBy(address) });
  } catch (error) { return next(error); }
});

router.post("/schedules/review/session", async (req, res, next) => {
  try {
    const parsed = z.object({ address: addressSchema }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid wallet address is required." });
    const { address } = parsed.data;
    if (!await verifyWalletSession(token(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the owner wallet can review schedules." });
    return res.status(200).json({ schedules: await listReleaseSchedulesForReview() });
  } catch (error) { return next(error); }
});

router.post("/schedules/:id/decision/session", async (req, res, next) => {
  try {
    const id = z.string().uuid().safeParse(req.params.id);
    const parsed = z.object({
      address: addressSchema,
      status: z.enum(["APPROVED", "REJECTED", "STOPPED"]),
      note: z.string().trim().max(300).optional(),
    }).safeParse(req.body);
    if (!id.success || !parsed.success) return res.status(400).json({ error: "A valid schedule, wallet and decision are required." });
    const { address, status, note } = parsed.data;
    if (!await verifyWalletSession(token(req), address)) return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the owner wallet can approve, reject or stop schedules." });
    if (status === "REJECTED" && !note) return res.status(400).json({ error: "Add a short reason when rejecting, so the submitter can fix it." });
    const decided = await decideReleaseSchedule(id.data, status, note ?? null);
    if (!decided) return res.status(409).json({ error: status === "STOPPED" ? "Only an approved schedule can be stopped." : "This schedule was already decided." });
    return res.status(200).json({ message: `Schedule ${status.toLowerCase()}.`, schedule: decided });
  } catch (error) { return next(error); }
});

export default router;
