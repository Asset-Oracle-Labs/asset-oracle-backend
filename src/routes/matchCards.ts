import { Router } from "express";
import { NETWORK } from "../config/network.js";
import { FACTS_RETRY_MS, MAX_FACTS_ATTEMPTS, matchCardSettings } from "../services/matchCardKeeper.js";
import { getMatchCard, initializeMatchCardStore, listMatchCards, type MatchCardRow, type MatchCardStatus } from "../services/matchCardStore.js";

/**
 * Match cards (owner, 26 Dec 2026): the cards the site shows, with each card's tabs, rows and the contract question
 * every answer button stands for. A card's detail adds, once the game is over, the provider's suggested result for
 * each question and the Verify question ids, so validators can vote. Slips themselves are read from the contract.
 * Mounted at /api/match-cards. Empty until MATCH_CARDS_ADDRESS is set.
 */
const router = Router();

/**
 * Where a card's result stands for validators (owner, 29 Dec 2026), so Verify only asks for votes once there is
 * something to vote on: "waiting" until the bot has read the game's result (it starts at resolveAfter and retries every
 * 30 minutes), "read" once it has, and "by-hand" when the provider never showed a result and validators check the
 * game themselves. byHandFrom is when the bot's last try is due.
 */
export function resultCheck(row: Pick<MatchCardRow, "suggested" | "facts_attempts" | "resolve_after">) {
  const resolveAfter = new Date(row.resolve_after).getTime();
  const byHandFrom = new Date(resolveAfter + (MAX_FACTS_ATTEMPTS - 1) * FACTS_RETRY_MS).toISOString();
  const state = row.suggested ? "read" : row.facts_attempts >= MAX_FACTS_ATTEMPTS ? "by-hand" : "waiting";
  return { resultCheck: state, resolveAfter: new Date(resolveAfter).toISOString(), byHandFrom };
}
let ready: Promise<void> | null = null;

function publicCard(row: MatchCardRow, detail: boolean) {
  return {
    id: row.id,
    cardId: row.onchain_card_id,
    contract: row.contract,
    chainId: row.chain_id,
    sport: row.sport,
    title: row.title,
    home: "home" in row.event ? row.event.home : null,
    away: "away" in row.event ? row.event.away : null,
    homeCrest: "homeCrest" in row.event ? row.event.homeCrest ?? null : null,
    awayCrest: "awayCrest" in row.event ? row.event.awayCrest ?? null : null,
    competition: "competition" in row.event ? row.event.competition ?? null : null,
    lockTime: new Date(row.lock_time).toISOString(),
    status: row.status,
    questionCount: row.layout.questions.length,
    tabs: row.layout.tabs,
    rows: row.layout.rows,
    ...(detail ? {
      questions: row.layout.questions.map((q, index) => ({ index, text: q.text, rules: q.rules, group: q.group, suggested: row.suggested?.[index] ?? null, verifyQuestionId: row.verify_question_ids?.[String(index)] ?? null })),
      resultRead: Boolean(row.suggested),
      ...resultCheck(row),
    } : {}),
  };
}

const LISTS: Record<string, MatchCardStatus[]> = { open: ["OPEN"], live: ["RESOLVING"], ended: ["SETTLING", "REFUNDING", "DONE"] };

router.get("/", async (req, res, next) => {
  try {
    const contract = matchCardSettings().contract;
    if (!contract) return res.json({ enabled: false, cards: [] });
    ready ??= initializeMatchCardStore();
    await ready;
    const which = LISTS[String(req.query.status ?? "open")] ?? LISTS.open!;
    const rows = await listMatchCards(NETWORK.chainId, contract, which, 500);
    res.setHeader("Cache-Control", "public, max-age=15");
    return res.json({ enabled: true, contract, chainId: NETWORK.chainId, cards: rows.map((row) => publicCard(row, false)) });
  } catch (error) {
    return next(error);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    const contract = matchCardSettings().contract;
    if (!contract) return res.status(404).json({ error: "Match cards are not available yet.", code: "NOT_FOUND" });
    ready ??= initializeMatchCardStore();
    await ready;
    const row = await getMatchCard(NETWORK.chainId, contract, String(req.params.id));
    if (!row || row.status === "PENDING" || row.status === "FAILED") return res.status(404).json({ error: "Card not found.", code: "NOT_FOUND" });
    res.setHeader("Cache-Control", "public, max-age=15");
    return res.json(publicCard(row, true));
  } catch (error) {
    return next(error);
  }
});

/**
 * A card's team crest, passed through so the site can draw it on a downloadable slip (owner, 26 Dec 2026). A canvas
 * can only be saved when every picture on it came with CORS headers, which the providers' image hosts don't send.
 * Only the crest stored on the card is fetched (https, a provider's image host), images only, at most 512 KB.
 */
const CREST_LIMIT = 512 * 1024;
/** The image hosts the sports providers use for crests. Any other host gets no crest, and the slip shows initials. */
const CREST_HOSTS = /^(crests\.football-data\.org|upload\.wikimedia\.org|media\.api-sports\.io|([a-z0-9-]+\.)*highlightly\.net)$/i;

export function crestUrlAllowed(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 300) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port && CREST_HOSTS.test(url.hostname);
  } catch {
    return false;
  }
}

router.get("/:id/crest/:side", async (req, res, next) => {
  try {
    const contract = matchCardSettings().contract;
    const side = req.params.side;
    if (!contract || (side !== "home" && side !== "away")) return res.status(404).json({ error: "Not found.", code: "NOT_FOUND" });
    ready ??= initializeMatchCardStore();
    await ready;
    const row = await getMatchCard(NETWORK.chainId, contract, String(req.params.id));
    const event = row?.event as Record<string, unknown> | undefined;
    const source = event?.[side === "home" ? "homeCrest" : "awayCrest"];
    if (!row || !crestUrlAllowed(source)) return res.status(404).json({ error: "No crest.", code: "NOT_FOUND" });
    const response = await fetch(source, { redirect: "error", signal: AbortSignal.timeout(8_000) });
    const type = response.headers.get("content-type") ?? "";
    if (!response.ok || !/^image\/(png|jpeg|webp|gif|svg\+xml)\b/i.test(type)) return res.status(404).json({ error: "No crest.", code: "NOT_FOUND" });
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > CREST_LIMIT) return res.status(404).json({ error: "No crest.", code: "NOT_FOUND" });
    res.setHeader("Content-Type", type.split(";")[0]!);
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    // An SVG crest is only ever drawn as a picture; don't let it run as a page.
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.send(body);
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "TypeError")) return res.status(404).json({ error: "No crest.", code: "NOT_FOUND" });
    return next(error);
  }
});

export default router;
