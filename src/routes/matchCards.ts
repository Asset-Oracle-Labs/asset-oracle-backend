import { Router } from "express";
import { NETWORK } from "../config/network.js";
import { matchCardSettings } from "../services/matchCardKeeper.js";
import { getMatchCard, initializeMatchCardStore, listMatchCards, type MatchCardRow, type MatchCardStatus } from "../services/matchCardStore.js";

/**
 * Match cards (owner, 26 Dec 2026): the cards the site shows, with each card's tabs, rows and the contract question
 * every answer button stands for. A card's detail adds, once the game is over, the provider's suggested result for
 * each question and the Verify question ids, so validators can vote. Slips themselves are read from the contract.
 * Mounted at /api/match-cards. Empty until MATCH_CARDS_ADDRESS is set.
 */
const router = Router();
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
    const rows = await listMatchCards(NETWORK.chainId, contract, which, 50);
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

export default router;
