/**
 * SolidityScan review (13 Dec 2026), S1: since Markets V6, anyone holding a position can move part of it to another
 * wallet while a market is open (`transferPosition`). Only current validators are refused. A validator seat
 * replacement is announced 48 hours ahead (deep audit D6), so the incoming wallet is public, and someone can gift it a
 * tiny position in chosen markets. Once seated, Verify refuses that validator's vote on those markets
 * (`ValidatorHasPosition`). The other four seats still decide them, so no money is at risk, but one vote is lost.
 *
 * Until the next contract version refuses transfers to a pending validator, the bot checks every wallet with an
 * announced seat change against the markets that may still need votes, and tells the admin group about each position
 * it holds, once per wallet and market. The check reads the contract (`hasPosition`), so it also catches a position
 * the incoming validator staked themselves, which blocks their vote the same way.
 */
import { escapeHtml } from "./botDigests.js";
import type { PendingSeatChange } from "./seatChangeAlerts.js";

export type PendingValidatorPosition = {
  seat: number;
  replacement: string;
  effectiveAtMs: number;
  marketId: string;
  question: string;
};

/**
 * A market can still need votes until its dispute round ends: up to 7 days of challenge window and 7 days of dispute
 * timeout after Verify's 48-hour vote. Markets that closed longer ago than this are not checked.
 */
export const VOTE_WINDOW_DAYS = 18;
/** At most this many markets are read per pass, newest first, so one pass stays short. */
export const MAX_MARKETS_CHECKED = 300;

const short = (wallet: string) => `${wallet.slice(0, 6)}…${wallet.slice(-4)}`;
const validWallet = (wallet: string) => /^0x[0-9a-fA-F]{40}$/.test(wallet);

/** Pure: the alert key, so each wallet and market is reported once. */
export function pendingValidatorPositionKey(finding: PendingValidatorPosition, chainId: number, manager: string): string {
  return `pending-validator-position:${chainId}:${manager.toLowerCase()}:${finding.replacement.toLowerCase()}:${finding.marketId}`;
}

/** Pure: the admin group's message for the positions found in one pass (all for the same chain). */
export function pendingValidatorPositionText(findings: readonly PendingValidatorPosition[]): string {
  const first = findings[0];
  const seats = [...new Set(findings.map((finding) => finding.seat))].sort((a, b) => a - b);
  const wallets = [...new Set(findings.map((finding) => finding.replacement.toLowerCase()))];
  const lines = findings.map((finding) =>
    `• #${escapeHtml(finding.marketId)} (seat ${finding.seat}, <code>${short(finding.replacement)}</code>): <i>${escapeHtml(finding.question.slice(0, 120))}</i>`);
  return [
    "<b>🪑 INCOMING VALIDATOR HOLDS A POSITION</b>",
    wallets.length === 1
      ? `The wallet announced for seat ${first.seat} on Asset Oracle Verify, <code>${short(first.replacement)}</code>, holds a position in ${findings.length === 1 ? "this market" : `these ${findings.length} markets`}:`
      : `Wallets announced for seats ${seats.join(", ")} on Asset Oracle Verify hold positions in these markets:`,
    ...lines,
    "",
    "Once seated, that validator can't vote on these markets. The other four seats still decide them, so no money is at risk.",
    "If the wallet didn't stake there itself, someone gave it the position, which only happens to block its vote. If more seats are affected or a market looks targeted, the owner can cancel the seat replacement on Verify and announce a fresh wallet.",
    ...wallets.map((wallet) => `Wallet in full: <code>${wallet}</code>`),
  ].join("\n");
}

type Query = <T>(sql: string, values: unknown[]) => Promise<{ rows: T[] }>;
type SendDigest = (
  items: PendingValidatorPosition[],
  keyOf: (item: PendingValidatorPosition) => string,
  build: (group: PendingValidatorPosition[]) => string,
  audience: "admin",
) => Promise<number>;

/**
 * One pass for one chain's market contract. Does nothing (and reads nothing) when no seat change is announced. Reads
 * the markets published on this contract that are open or closed within the vote window, asks the contract whether
 * each incoming wallet holds a position, and posts the new findings to the admin group. A failed read skips only that
 * market, which is checked again on the next pass.
 */
export async function sendPendingValidatorPositionAlerts(
  changes: readonly PendingSeatChange[],
  scope: { chainId: number; manager: string; key: (key: string) => string; label: (html: string) => string },
  deps: {
    query: Query;
    hasPosition: (marketId: string, wallet: string) => Promise<boolean>;
    sendDigest: SendDigest;
    ownerTagLine: () => string;
  },
): Promise<number> {
  const incoming = changes.filter((change) => validWallet(change.replacement));
  if (incoming.length === 0) return 0;
  const manager = scope.manager.toLowerCase();
  const markets = await deps.query<{ market_id: string; question: string }>(
    `SELECT cp.market_id::text AS market_id, p.question
       FROM market_chain_publications cp
       JOIN market_proposals p ON p.id = cp.proposal_id
      WHERE cp.chain_id = $1 AND lower(cp.manager_address) = $2
        AND p."closesAt" > NOW() - ($3::int * INTERVAL '1 day')
      ORDER BY cp.published_at DESC LIMIT $4`,
    [scope.chainId, manager, VOTE_WINDOW_DAYS, MAX_MARKETS_CHECKED],
  );

  const findings: PendingValidatorPosition[] = [];
  for (const change of incoming) {
    for (const market of markets.rows) {
      let held = false;
      try { held = await deps.hasPosition(market.market_id, change.replacement); } catch { continue; }
      if (held) {
        findings.push({ seat: change.seat, replacement: change.replacement, effectiveAtMs: change.effectiveAtMs, marketId: market.market_id, question: market.question ?? "" });
      }
    }
  }
  if (findings.length === 0) return 0;

  const tag = deps.ownerTagLine();
  return deps.sendDigest(
    findings,
    (finding) => scope.key(pendingValidatorPositionKey(finding, scope.chainId, manager)),
    (group) => {
      const text = scope.label(pendingValidatorPositionText(group));
      return tag ? `${text}\n${tag}` : text;
    },
    "admin",
  );
}
