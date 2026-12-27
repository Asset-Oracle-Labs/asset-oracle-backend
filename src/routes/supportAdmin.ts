import { Router, type Request, type Response } from "express";
import { getAddress, isAddress } from "viem";
import { z } from "zod";
import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { isAdminWallet, isRegionalCreatorWallet } from "../services/adminAuth.js";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { listMarketProposals } from "../services/marketStore.js";
import { notifyOnce } from "../services/telegramNotifier.js";
import { adminCard, shortAddress } from "../services/adminMessages.js";
import { MCP_TOOLS } from "../mcp/tools.js";
import { mcpSiteUrl } from "./mcp.js";
import { ToolError } from "../mcp/protocol.js";
import { actionChain, readMarket } from "../mcp/common.js";
import { getEnabledEvmChains } from "../config/chainRegistry.js";
import {
  closeMarketFlag, closeSupportCase, createMarketFlag, createSupportCase, explainMarketState, flagsForMarket, FLAG_REASONS,
  listMarketFlags, listSupportCases, PRECHECK_VERDICTS, precheckView, proposalChecks, quickRoundsHistory, saveProposalCheck,
} from "../services/supportDesk.js";
import {
  FORBES_REAL_TIME_URL, isWealthPerson, lineText, saveWealthLine, validLine, WEALTH_PEOPLE, wealthLinesForWeek, wealthWeekState,
  type WealthPersonKey,
} from "../services/wealthLines.js";
import { otherNetworkName, pushWealthLinesToPeer, saveMessage, syncSecretMatches, WEALTH_SYNC_HEADER, wealthSyncConfig } from "../services/wealthLinesSync.js";

/**
 * Support Admin page API (owner's request, 12 Dec 2026). Every call needs a verified wallet session, and the wallet
 * must be the Support admin (REGIONAL_CREATOR_WALLET_ADDRESSES) or the owner. Closing a flag or a case is the owner's.
 * Nothing here moves money, approves or settles markets, touches validators, contracts, fees or the admin wallet list.
 */
const router = Router();

const walletSchema = z.string().refine(isAddress, "Invalid wallet address");
const marketIdSchema = z.string().regex(/^[1-9][0-9]{0,18}$/, "Use the market's number, such as 42.");
const chainIdSchema = z.number().int().positive().optional();
const textSchema = (min: number, max: number) => z.string().trim().min(min).max(max);

/** Strips markup so stored notes can be shown and sent to Telegram safely. */
export const cleanText = (text: string) => text.replace(/[<>]/g, "").replace(/\s+/g, " ").trim();

/** Pure: whether a wallet may use the Support Admin page, and whether it is the owner. */
export function supportAccess(address: string, checks = { isOwner: isAdminWallet, isSupport: isRegionalCreatorWallet }): { allowed: boolean; owner: boolean } {
  if (!isAddress(address)) return { allowed: false, owner: false };
  const owner = checks.isOwner(address);
  return { allowed: owner || checks.isSupport(address), owner };
}

type Access = { wallet: string; owner: boolean };

/** Verifies the session and the role; answers the request and returns null when either fails. */
async function authorize(req: Request, res: Response, options: { ownerOnly?: boolean } = {}): Promise<Access | null> {
  const parsed = walletSchema.safeParse(req.body?.address);
  if (!parsed.success) { res.status(400).json({ error: "A valid wallet address is required." }); return null; }
  if (!await verifyWalletSession(bearerToken(req.header("authorization")), parsed.data)) {
    res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    return null;
  }
  const access = supportAccess(parsed.data);
  if (!access.allowed) { res.status(403).json({ error: "Only the Support admin or the owner can use this." }); return null; }
  if (options.ownerOnly && !access.owner) { res.status(403).json({ error: "Only the owner can close this." }); return null; }
  return { wallet: getAddress(parsed.data).toLowerCase(), owner: access.owner };
}

const fail = (res: Response, error: unknown, fallback: string) => {
  if (error instanceof ToolError) return res.status(400).json({ error: error.message });
  return res.status(502).json({ error: fallback });
};

function tool(name: string) {
  const found = MCP_TOOLS.find((item) => item.name === name);
  if (!found) throw new ToolError("This lookup isn't available on this network.");
  return found;
}
const toolContext = () => ({ siteUrl: mcpSiteUrl(), rawTransactions: false, now: Date.now() });

/** The chains a lookup can use here: mainnet's enabled mainnet chains, or testnet's one chain. */
function lookupChains() {
  return getEnabledEvmChains()
    .filter((chain) => chain.chainId === NETWORK.chainId || (NETWORK.name === "mainnet" && chain.environment === "mainnet"))
    .map((chain) => ({ chainId: chain.chainId, name: chain.name, default: chain.chainId === NETWORK.chainId }));
}

/** Who is asking, and which chains the lookups cover. */
router.post("/access/session", async (req, res) => {
  const access = await authorize(req, res); if (!access) return;
  return res.json({ network: NETWORK.name, owner: access.owner, chains: lookupChains(), flagReasons: FLAG_REASONS, verdicts: PRECHECK_VERDICTS });
});

// ---------------------------------------------------------------- help users (look only)

const lookupSchema = z.object({ wallet: walletSchema, chainId: chainIdSchema });

/** 3. A wallet's stakes, wins, claims and refunds on one chain, to answer "where is my money?". */
router.post("/wallet/session", async (req, res) => {
  const access = await authorize(req, res); if (!access) return;
  const parsed = lookupSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter the user's wallet address." });
  try {
    const { chain, manager } = actionChain(parsed.data.chainId);
    const wallet = getAddress(parsed.data.wallet);
    const positions = await tool("get_wallet_positions").run({ wallet, chainId: chain.chainId }, toolContext());
    const history = await database.query<{ event_name: string; market_id: string; amount: string | null; at: Date; tx_hash: string }>(
      `SELECT event_name, market_id::text, gross_amount::text AS amount, block_timestamp AS at, tx_hash
         FROM onchain_stats_events
        WHERE chain_id = $1 AND manager_address = $2 AND wallet_address = $3 AND event_name IN ('Staked', 'Claimed', 'Refunded')
        ORDER BY block_timestamp DESC LIMIT 60`,
      [chain.chainId, manager.toLowerCase(), wallet.toLowerCase()],
    ).then((result) => result.rows.map((row) => ({ kind: row.event_name, marketId: row.market_id, rawAmount: row.amount, at: new Date(row.at).toISOString(), txHash: row.tx_hash })))
      .catch(() => null);
    return res.json({ chainId: chain.chainId, chainName: chain.name, ...positions, history, historyNote: history === null ? "The on-chain history index isn't available right now." : undefined });
  } catch (error) { return fail(res, error, "Couldn't read this wallet just now. Try again in a minute."); }
});

/** 4. A market's state and why, plus any open flags on it. */
router.post("/market/session", async (req, res) => {
  const access = await authorize(req, res); if (!access) return;
  const parsed = z.object({ marketId: marketIdSchema, chainId: chainIdSchema }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter the market's number, such as 42." });
  try {
    const { chain, manager } = actionChain(parsed.data.chainId);
    const onchain = await readMarket(chain.chainId, manager, parsed.data.marketId);
    const explanation = explainMarketState({
      status: Number(onchain.status), outcome: Number(onchain.outcome), closeTime: onchain.closeTime, resolvedAt: onchain.resolvedAt,
      challengePeriod: onchain.challengePeriod, totalYes: onchain.totalYes, totalNo: onchain.totalNo,
    }, Date.now());
    const listed = await tool("get_market").run({ marketId: parsed.data.marketId, chainId: chain.chainId }, toolContext()).catch(() => null);
    const flags = await flagsForMarket(chain.chainId, parsed.data.marketId).catch(() => []);
    return res.json({
      chainId: chain.chainId, chainName: chain.name, marketId: parsed.data.marketId, question: onchain.question,
      closesAt: new Date(Number(onchain.closeTime) * 1000).toISOString(),
      resolvedAt: Number(onchain.resolvedAt) > 0 ? new Date(Number(onchain.resolvedAt) * 1000).toISOString() : null,
      evidenceSource: onchain.evidenceSource, ...explanation, market: listed, flags,
    });
  } catch (error) { return fail(res, error, "Couldn't read this market just now. Try again in a minute."); }
});

/** 5. A wallet's newest Quick Rounds bets: each round's result, and whether the payout or refund was taken. */
router.post("/quick-rounds/session", async (req, res) => {
  const access = await authorize(req, res); if (!access) return;
  const parsed = z.object({ wallet: walletSchema }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter the user's wallet address." });
  try { return res.json({ network: NETWORK.name, chainId: NETWORK.chainId, token: NETWORK.feeToken.symbol, ...(await quickRoundsHistory(parsed.data.wallet)) }); }
  catch (error) { return fail(res, error, "Couldn't read Quick Rounds just now. Try again in a minute."); }
});

/** 6. A wallet's points, its referral link, and who referred it. */
router.post("/points/session", async (req, res) => {
  const access = await authorize(req, res); if (!access) return;
  const parsed = z.object({ wallet: walletSchema }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter the user's wallet address." });
  try {
    const wallet = getAddress(parsed.data.wallet);
    const lower = wallet.toLowerCase();
    const [points, referralLink, referredBy, referrals] = await Promise.all([
      tool("get_points").run({ wallet }, toolContext()),
      tool("get_referral_link").run({ wallet }, toolContext()),
      database.query<{ referrer_wallet: string; status: string; attributed_at: Date; qualified_at: Date | null }>(
        "SELECT referrer_wallet, status, attributed_at, qualified_at FROM referral_attributions WHERE invited_wallet = $1", [lower],
      ).then((result) => result.rows[0] ? {
        referrer: result.rows[0].referrer_wallet, status: result.rows[0].status,
        attributedAt: new Date(result.rows[0].attributed_at).toISOString(),
        qualifiedAt: result.rows[0].qualified_at ? new Date(result.rows[0].qualified_at).toISOString() : null,
      } : null).catch(() => null),
      database.query<{ status: string; total: string }>(
        "SELECT status, COUNT(*)::text AS total FROM referral_attributions WHERE referrer_wallet = $1 GROUP BY status", [lower],
      ).then((result) => Object.fromEntries(result.rows.map((row) => [row.status, Number(row.total)]))).catch(() => ({})),
    ]);
    return res.json({ wallet, points, referralLink, referredBy, referrals });
  } catch (error) { return fail(res, error, "Couldn't read points just now. Try again in a minute."); }
});

// ---------------------------------------------------------------- prepare things for the owner

/** 7. Flag a market with a bad source, an unclear question or another problem, with a note for the owner. */
router.post("/flags/session", async (req, res) => {
  const access = await authorize(req, res); if (!access) return;
  const parsed = z.object({ marketId: marketIdSchema, chainId: chainIdSchema, reason: z.enum(FLAG_REASONS), note: textSchema(10, 500) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose a market and a reason, and write a note of 10 to 500 characters." });
  try {
    const { chain, manager } = actionChain(parsed.data.chainId);
    const onchain = await readMarket(chain.chainId, manager, parsed.data.marketId);
    const note = cleanText(parsed.data.note);
    const stored = await createMarketFlag({ chainId: chain.chainId, marketId: parsed.data.marketId, question: cleanText(onchain.question).slice(0, 300), reason: parsed.data.reason, note, flaggedBy: access.wallet });
    if (stored === "TOO_MANY") return res.status(429).json({ error: "There are already 50 open flags from this wallet. Ask the owner to clear some first." });
    if (stored === "DUPLICATE") return res.status(409).json({ error: "This market already has an open flag for that reason." });
    await notifyOnce(`support-flag:${stored.id}`, adminCard({
      icon: "🚩", title: "Support flagged a market",
      facts: [["Market", `#${stored.marketId} on ${chain.name}`], ["Reason", stored.reason.replaceAll("_", " ").toLowerCase()], ["By", shortAddress(access.wallet)]],
      lines: [stored.question ?? "", `Note: ${note}`],
      action: "Check it in Admin → Support inbox.",
    }), "admin").catch(() => undefined);
    return res.status(201).json({ message: "Flag sent to the owner.", flag: stored });
  } catch (error) { return fail(res, error, "Couldn't flag this market just now."); }
});

router.post("/flags/list/session", async (req, res) => {
  const access = await authorize(req, res); if (!access) return;
  try { return res.json({ flags: await listMarketFlags() }); } catch (error) { return fail(res, error, "Couldn't load flags."); }
});

router.post("/flags/:id/close/session", async (req, res) => {
  const access = await authorize(req, res, { ownerOnly: true }); if (!access) return;
  const id = z.string().uuid().safeParse(req.params.id);
  const note = z.string().trim().max(300).optional().safeParse(req.body?.note);
  if (!id.success || !note.success) return res.status(400).json({ error: "Choose a flag; a note can be up to 300 characters." });
  try {
    const closed = await closeMarketFlag(id.data, note.data ? cleanText(note.data) : null);
    if (!closed) return res.status(409).json({ error: "This flag is already closed." });
    return res.json({ message: "Flag closed.", flag: closed });
  } catch (error) { return fail(res, error, "Couldn't close this flag."); }
});

/** 8. User proposals waiting for the owner, with the Support admin's pre-check on each. */
router.post("/proposals/session", async (req, res) => {
  const access = await authorize(req, res); if (!access) return;
  try {
    const waiting = (await listMarketProposals()).filter((proposal) => proposal.status === "PENDING_APPROVAL");
    const checks = await proposalChecks(waiting.map((proposal) => proposal.id));
    return res.json({ proposals: waiting.map((proposal) => ({ ...precheckView(proposal), check: checks.get(proposal.id) ?? null })) });
  } catch (error) { return fail(res, error, "Couldn't load proposals."); }
});

router.post("/proposals/:id/precheck/session", async (req, res) => {
  const access = await authorize(req, res); if (!access) return;
  const id = z.string().uuid().safeParse(req.params.id);
  const parsed = z.object({ verdict: z.enum(PRECHECK_VERDICTS), note: textSchema(10, 500) }).safeParse(req.body);
  if (!id.success || !parsed.success) return res.status(400).json({ error: "Choose Looks good or Needs work, and write a note of 10 to 500 characters." });
  try {
    const proposal = (await listMarketProposals()).find((item) => item.id === id.data);
    if (!proposal || proposal.status !== "PENDING_APPROVAL") return res.status(409).json({ error: "This proposal isn't waiting for the owner any more." });
    const check = await saveProposalCheck({ proposalId: id.data, verdict: parsed.data.verdict, note: cleanText(parsed.data.note), checkedBy: access.wallet });
    if (check.verdict === "LOOKS_GOOD") {
      await notifyOnce(`support-precheck:${id.data}`, adminCard({
        icon: "✅", title: "Support passed a proposal to you",
        facts: [["Category", proposal.category], ["By", shortAddress(access.wallet)]],
        lines: [cleanText(proposal.question).slice(0, 200), `Note: ${check.note}`],
        action: "Approve or reject it in Admin → Normal proposals.",
      }), "admin").catch(() => undefined);
    }
    return res.json({ message: check.verdict === "LOOKS_GOOD" ? "Passed to the owner." : "Saved. The owner sees your note.", check });
  } catch (error) { return fail(res, error, "Couldn't save the pre-check."); }
});

/** 10. Escalate a user's problem to the owner, with the wallet and market attached. */
router.post("/cases/session", async (req, res) => {
  const access = await authorize(req, res); if (!access) return;
  const parsed = z.object({ wallet: walletSchema, marketId: marketIdSchema.optional(), chainId: chainIdSchema, summary: textSchema(10, 1000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter the user's wallet and a summary of 10 to 1000 characters. The market number is optional." });
  try {
    const chain = parsed.data.marketId ? actionChain(parsed.data.chainId).chain : null;
    const summary = cleanText(parsed.data.summary);
    const stored = await createSupportCase({
      userWallet: getAddress(parsed.data.wallet).toLowerCase(), chainId: chain?.chainId ?? null, marketId: parsed.data.marketId ?? null,
      summary, openedBy: access.wallet,
    });
    if (stored === "TOO_MANY") return res.status(429).json({ error: "There are already 50 open cases from this wallet. Ask the owner to clear some first." });
    await notifyOnce(`support-case:${stored.id}`, adminCard({
      icon: "🆘", title: "Support escalated a user problem",
      facts: [["User", shortAddress(stored.userWallet)], ["Market", stored.marketId ? `#${stored.marketId} on ${chain?.name ?? ""}` : "none"], ["By", shortAddress(access.wallet)]],
      lines: [summary.slice(0, 400)],
      action: "Check it in Admin → Support inbox.",
    }), "admin").catch(() => undefined);
    return res.status(201).json({ message: "Sent to the owner.", case: stored });
  } catch (error) { return fail(res, error, "Couldn't send this to the owner."); }
});

router.post("/cases/list/session", async (req, res) => {
  const access = await authorize(req, res); if (!access) return;
  try { return res.json({ cases: await listSupportCases() }); } catch (error) { return fail(res, error, "Couldn't load cases."); }
});

router.post("/cases/:id/close/session", async (req, res) => {
  const access = await authorize(req, res, { ownerOnly: true }); if (!access) return;
  const id = z.string().uuid().safeParse(req.params.id);
  const note = z.string().trim().max(300).optional().safeParse(req.body?.note);
  if (!id.success || !note.success) return res.status(400).json({ error: "Choose a case; a note can be up to 300 characters." });
  try {
    const closed = await closeSupportCase(id.data, note.data ? cleanText(note.data) : null);
    if (!closed) return res.status(409).json({ error: "This case is already closed." });
    return res.json({ message: "Case closed.", case: closed });
  } catch (error) { return fail(res, error, "Couldn't close this case."); }
});

// ---------------------------------------------------------------- Wealth lines (owner, 22 Dec 2026)

/**
 * 10. RWA > Wealth: the Support admin sets each person's net-worth line (billions of US dollars) for the coming week.
 * The markets open on Monday morning (Lagos) from these lines and validators settle them on Friday night from Forbes
 * Real-Time Billionaires. A person left blank gets no market that week.
 */
router.post("/wealth-lines/list/session", async (req, res) => {
  const access = await authorize(req, res); if (!access) return;
  try {
    const state = await wealthWeekState();
    return res.json({ ...state, forbesUrl: FORBES_REAL_TIME_URL });
  } catch (error) { return fail(res, error, "Couldn't load this week's Wealth lines."); }
});

router.post("/wealth-lines/session", async (req, res) => {
  const access = await authorize(req, res); if (!access) return;
  const parsed = z.object({
    week: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    lines: z.array(z.object({ personKey: z.string(), lineBillions: z.union([z.number(), z.string(), z.null()]) })).min(1).max(WEALTH_PEOPLE.length),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Send the week and each person's line in billions of US dollars." });
  const state = await wealthWeekState();
  const week = state.week;
  if (parsed.data.week !== week) return res.status(409).json({ error: `Lines can only be set for the week starting ${week}. Reload the page.` });
  // One press per week (owner, 27 Dec 2026): saved lines stay until that week's markets are made on Monday.
  if (state.locked) return res.status(409).json({ error: `The lines for the week starting ${week} are already saved. Save opens again once that week's markets are made on Monday.` });
  const changes: Array<{ personKey: WealthPersonKey; line: number | null }> = [];
  for (const entry of parsed.data.lines) {
    if (!isWealthPerson(entry.personKey)) return res.status(400).json({ error: "One of the people isn't on the Wealth list." });
    const blank = entry.lineBillions === null || (typeof entry.lineBillions === "string" && entry.lineBillions.trim() === "");
    const line = blank ? null : validLine(entry.lineBillions);
    if (!blank && line === null) return res.status(400).json({ error: "Each line must be a number of billions above 0, with at most two decimals, such as 28.6." });
    changes.push({ personKey: entry.personKey, line });
  }
  try {
    for (const change of changes) await saveWealthLine(week, change.personKey, change.line, access.wallet);
    const lines = await wealthLinesForWeek(week);
    // One save covers both networks (owner, 26 Dec 2026): copy the whole week to the other backend when it's set up.
    const copy = await pushWealthLinesToPeer(week, lines.map((line) => ({ personKey: line.personKey, lineBillions: line.lineBillions })), access.wallet);
    const copyFact: Array<[string, string]> = copy.status === "off" ? [] : [[`Copied to ${otherNetworkName()}`, copy.status === "copied" ? "Yes" : `No: ${copy.reason}`]];
    await notifyOnce(`support-wealth-lines:${week}:${Date.now()}`, adminCard({
      icon: "💰", title: "Support set the Wealth lines",
      facts: [["Network", NETWORK.name], ["Week", week], ["By", shortAddress(access.wallet)], ...copyFact],
      // 25 people (owner, 26 Dec 2026): list the lines set and count the rest, so the card stays short.
      lines: [
        ...lines.flatMap((line) => line.lineBillions === null ? [] : [`${line.name}: ${lineText(line.lineBillions)}`]),
        ...(lines.some((line) => line.lineBillions === null) ? [`No market: ${lines.filter((line) => line.lineBillions === null).length} of ${lines.length} people`] : []),
      ],
      action: "The markets open on Monday morning from these lines.",
    }), "admin").catch(() => undefined);
    const after = await wealthWeekState();
    return res.json({ message: saveMessage(copy), ...after, forbesUrl: FORBES_REAL_TIME_URL, copiedTo: copy.status === "copied" ? otherNetworkName() : null });
  } catch (error) { return fail(res, error, "Couldn't save the Wealth lines."); }
});

/**
 * The other network's backend copies a Support save here (see services/wealthLinesSync.ts). It needs the shared
 * secret, replaces this week's lines with the ones sent (null clears a person) and never copies them on again.
 */
router.post("/wealth-lines/peer-sync", async (req, res) => {
  if (!wealthSyncConfig()) return res.status(404).json({ error: "Copying Wealth lines between networks is off here." });
  if (!syncSecretMatches(req.header(WEALTH_SYNC_HEADER))) return res.status(401).json({ error: "The copy secret doesn't match." });
  const parsed = z.object({
    week: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    from: z.enum(["testnet", "mainnet"]),
    setBy: z.string().min(1).max(100),
    lines: z.array(z.object({ personKey: z.string(), lineBillions: z.union([z.number(), z.null()]) })).min(1).max(WEALTH_PEOPLE.length),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "The copied lines weren't in the expected form." });
  if (parsed.data.from === NETWORK.name) return res.status(400).json({ error: `Both backends say they're ${NETWORK.name}.` });
  const week = (await wealthWeekState()).week;
  if (parsed.data.week !== week) return res.status(409).json({ error: `${NETWORK.name} is setting lines for the week starting ${week}` });
  const changes: Array<{ personKey: WealthPersonKey; line: number | null }> = [];
  for (const entry of parsed.data.lines) {
    if (!isWealthPerson(entry.personKey)) return res.status(400).json({ error: `${entry.personKey.slice(0, 40)} isn't on the Wealth list on ${NETWORK.name}` });
    const line = entry.lineBillions === null ? null : validLine(entry.lineBillions);
    if (entry.lineBillions !== null && line === null) return res.status(400).json({ error: "One of the copied lines isn't a valid number of billions." });
    changes.push({ personKey: entry.personKey, line });
  }
  try {
    const setBy = `${parsed.data.setBy} (${parsed.data.from})`.slice(0, 120);
    for (const change of changes) await saveWealthLine(week, change.personKey, change.line, setBy);
    await notifyOnce(`support-wealth-lines-copy:${week}:${Date.now()}`, adminCard({
      icon: "💰", title: `Wealth lines copied from ${parsed.data.from}`,
      facts: [["Network", NETWORK.name], ["Week", week], ["People with a line", String(changes.filter((change) => change.line !== null).length)]],
      action: "The markets open on Monday morning from these lines.",
    }), "admin").catch(() => undefined);
    return res.json({ copied: changes.length, week });
  } catch (error) { return fail(res, error, "Couldn't save the copied Wealth lines."); }
});

export default router;
