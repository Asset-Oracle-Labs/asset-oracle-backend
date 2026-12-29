import { decodeEventLog, getAddress, type Address, type Hex } from "viem";
import { NETWORK } from "../config/network.js";
import * as realStore from "./matchCardStore.js";
import type { MatchCardRow } from "./matchCardStore.js";
import { CARD_SOURCES, cardFromCandidate, nbaCards, pickCards, readCardFacts, suggestedOutcomes } from "./matchCardGenerator.js";

/**
 * Match cards housekeeping (owner, 26 Dec 2026), testnet first. The bot wallet is the card creator: it opens cards and
 * adds their questions, and nudges the steps anyone may call (close, read results, tally, pay). It never holds or
 * receives players' money: every payout goes from the contract to the slip's owner.
 *
 * Each run: open new cards (from games the market generator already found, plus NBA games from Highlightly), put
 * pending cards on chain, close cards at lock time (which asks Verify about every picked question), read each finished
 * game's result once for validators' suggestions, end Verify voting left without a majority after 48 hours, and once
 * results are final, tally and pay. Off unless MATCH_CARDS_ADDRESS is set. On mainnet (owner, 27 Dec 2026) it must be
 * the contract deployed on 27 Dec, and nothing is sent until Verify V2 accepts it as a requester (the owner's timelock
 * step), so no card can be opened that couldn't be closed.
 */

/** Match Cards on Asset Chain mainnet, deployed 27 Dec 2026 by run 52101264344 with 2% / 5% fees. */
export const MAINNET_MATCH_CARDS = "0x54803aA3becB20c677FB20188eB9292032D3e914";

const HOUR = 3_600_000;
const MAX_TX_PER_RUN = 40;
const QUESTIONS_PER_TX = 25;
const ASK_PER_TX = 40;
const TALLY_PER_TX = 100;
const SPORTS_CHALLENGE_SECONDS = 4n * 3600n;
const VOTING_PERIOD_MS = 48 * HOUR;
const SAFETY_TIMEOUT_MS = 30 * 24 * HOUR;
export const FACTS_RETRY_MS = 30 * 60_000;
export const MAX_FACTS_ATTEMPTS = 24;

export type MatchCardSettings = { contract: Address | null; maxLive: number; generateEveryMs: number; minLeadMs: number };

/**
 * How many cards may be open at once. No limit by default (owner, 27 Dec 2026: busy sports days should get every
 * game; validators batch their results). MATCH_CARDS_MAX_LIVE can still set a cap, any whole number, and 0 pauses new
 * cards; "unlimited", "none" or nothing means no cap.
 */
export function maxLiveCards(value: string | undefined): number {
  const text = value?.trim().toLowerCase() ?? "";
  if (text === "" || text === "unlimited" || text === "none") return Number.POSITIVE_INFINITY;
  const n = Number(text);
  return Number.isInteger(n) && n >= 0 ? n : Number.POSITIVE_INFINITY;
}

export function matchCardSettings(env: NodeJS.ProcessEnv = process.env, network: string = NETWORK.name): MatchCardSettings {
  const value = env.MATCH_CARDS_ADDRESS?.trim();
  const valid = value && /^0x[0-9a-fA-F]{40}$/.test(value) ? getAddress(value) : null;
  // Testnet takes any address; mainnet only the contract it was deployed with, so a typo can't point the bot elsewhere.
  const contract = network === "testnet" ? valid : network === "mainnet" && valid === getAddress(MAINNET_MATCH_CARDS) ? valid : null;
  const number = (key: string, fallback: number, low: number, high: number) => {
    const n = Number(env[key]);
    return Number.isFinite(n) && n >= low && n <= high ? n : fallback;
  };
  return {
    contract,
    maxLive: maxLiveCards(env.MATCH_CARDS_MAX_LIVE),
    generateEveryMs: number("MATCH_CARDS_GENERATE_EVERY_HOURS", 6, 1, 48) * HOUR,
    minLeadMs: number("MATCH_CARDS_MIN_LEAD_HOURS", 3, 1, 24) * HOUR,
  };
}

/** AssetOracleMatchCards Status: NONE, OPEN, RESOLVING, TALLYING, SETTLED, REFUNDABLE, CANCELLED. */
export const CARD_STATUS = { NONE: 0, OPEN: 1, RESOLVING: 2, TALLYING: 3, SETTLED: 4, REFUNDABLE: 5, CANCELLED: 6 } as const;
/** AssetOracleVerify Status: NONE, VOTING, PROPOSED, DISPUTED, FINAL. */
const VERIFY_VOTING = 1;

const cardTuple = { type: "tuple", components: [
  { name: "creator", type: "address" }, { name: "token", type: "address" }, { name: "lockTime", type: "uint64" }, { name: "challengePeriod", type: "uint64" },
  { name: "status", type: "uint8" }, { name: "questionCount", type: "uint8" }, { name: "askCursor", type: "uint8" }, { name: "askedCount", type: "uint8" },
  { name: "finalCount", type: "uint8" }, { name: "noWinners", type: "bool" }, { name: "pickedMask", type: "uint128" }, { name: "yesMask", type: "uint128" },
  { name: "invalidMask", type: "uint128" }, { name: "minStake", type: "uint256" }, { name: "disputeBond", type: "uint256" }, { name: "totalStaked", type: "uint256" },
  { name: "heldTradingFee", type: "uint256" }, { name: "wallets", type: "uint256" },
] } as const;

const verifyRequesterAbi = [
  { type: "function", name: "isRequester", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
] as const;

export const matchCardsAbi = [
  { type: "function", name: "verify", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "isCardCreator", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "tokenEnabled", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "getCard", stateMutability: "view", inputs: [{ name: "cardId", type: "uint256" }], outputs: [cardTuple] },
  { type: "function", name: "getQuestion", stateMutability: "view", inputs: [{ name: "cardId", type: "uint256" }, { name: "index", type: "uint256" }], outputs: [{ type: "tuple", components: [
    { name: "textHash", type: "bytes32" }, { name: "group", type: "uint8" }, { name: "outcome", type: "uint8" }, { name: "verifyQuestionId", type: "uint256" }] }] },
  { type: "function", name: "getTally", stateMutability: "view", inputs: [{ name: "cardId", type: "uint256" }], outputs: [{ type: "tuple", components: [
    { name: "tallied", type: "uint256" }, { name: "paidCount", type: "uint256" }, { name: "winningStake", type: "uint256" }, { name: "winningWeight", type: "uint256" },
    { name: "refundStake", type: "uint256" }, { name: "losingPot", type: "uint256" }, { name: "settlementFee", type: "uint256" }, { name: "distributable", type: "uint256" },
    { name: "paidOut", type: "uint256" }, { name: "validatorFee", type: "uint256" }, { name: "validatorPoints", type: "uint256" }] }] },
  { type: "function", name: "cardSlipCount", stateMutability: "view", inputs: [{ name: "cardId", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "slipsOf", stateMutability: "view", inputs: [{ name: "cardId", type: "uint256" }], outputs: [{ type: "uint256[]" }] },
  { type: "function", name: "slips", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [
    { name: "owner", type: "address" }, { name: "pickedMask", type: "uint128" }, { name: "yesPickMask", type: "uint128" }, { name: "result", type: "uint8" },
    { name: "paid", type: "bool" }, { name: "cardId", type: "uint256" }, { name: "stake", type: "uint256" }, { name: "tradingFee", type: "uint256" }] },
  { type: "function", name: "payoutOf", stateMutability: "view", inputs: [{ name: "slipId", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "createCard", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }, { name: "lockTime", type: "uint64" }, { name: "challengePeriod", type: "uint64" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "addQuestions", stateMutability: "nonpayable", inputs: [
    { name: "cardId", type: "uint256" }, { name: "questionTexts", type: "string[]" }, { name: "rules", type: "string[]" }, { name: "sources", type: "string[]" }, { name: "groups", type: "uint8[]" }], outputs: [] },
  { type: "function", name: "closeCard", stateMutability: "nonpayable", inputs: [{ name: "cardId", type: "uint256" }, { name: "maxAsk", type: "uint256" }], outputs: [] },
  { type: "function", name: "resolveQuestions", stateMutability: "nonpayable", inputs: [{ name: "cardId", type: "uint256" }, { name: "maxCount", type: "uint256" }], outputs: [] },
  { type: "function", name: "tally", stateMutability: "nonpayable", inputs: [{ name: "cardId", type: "uint256" }, { name: "maxCount", type: "uint256" }], outputs: [] },
  { type: "function", name: "distribute", stateMutability: "nonpayable", inputs: [{ name: "cardId", type: "uint256" }, { name: "startIndex", type: "uint256" }, { name: "maxCount", type: "uint256" }], outputs: [] },
  { type: "function", name: "refundTimedOut", stateMutability: "nonpayable", inputs: [{ name: "cardId", type: "uint256" }], outputs: [] },
  { type: "event", name: "CardCreated", inputs: [
    { name: "cardId", type: "uint256", indexed: true }, { name: "creator", type: "address", indexed: true }, { name: "token", type: "address", indexed: true }, { name: "lockTime", type: "uint64", indexed: false }] },
] as const;

const verifyAbi = [
  { type: "function", name: "getQuestion", stateMutability: "view", inputs: [{ name: "questionId", type: "uint256" }], outputs: [{ type: "tuple", components: [
    { name: "requester", type: "address" }, { name: "ref", type: "uint256" }, { name: "challengePeriod", type: "uint64" }, { name: "askedAt", type: "uint64" },
    { name: "proposedAt", type: "uint64" }, { name: "disputeFiledAt", type: "uint64" }, { name: "finalizedAt", type: "uint64" }, { name: "status", type: "uint8" },
    { name: "outcome", type: "uint8" }, { name: "decidedBy", type: "uint8" }, { name: "disputed", type: "bool" }, { name: "challengedOutcome", type: "uint8" },
    { name: "evidenceHash", type: "bytes32" }, { name: "disputeEvidenceHash", type: "bytes32" }] }] },
  { type: "function", name: "expireVoting", stateMutability: "nonpayable", inputs: [{ name: "questionId", type: "uint256" }], outputs: [] },
] as const;

export type CardState = { status: number; questionCount: number; askCursor: number; pickedMask: bigint; askedCount?: number; finalCount?: number };

/** AssetOracleVerify Status values the keeper needs. */
const VERIFY_STATUS = { VOTING: 1, PROPOSED: 2, DISPUTED: 3, FINAL: 4 } as const;
/** Verify's DISPUTE_TIMEOUT (7 days, the same on Verify and Verify V2). */
const DISPUTE_TIMEOUT_SECONDS = 7 * 24 * 3600;

export type VerifyQuestionState = { status: number; proposedAt: bigint; challengePeriod: bigint; disputeFiledAt: bigint };

/**
 * Pure (owner, 29 Dec 2026): how many of a card's Verify questions resolveQuestions could take now: final, or a
 * proposed result past its challenge window, or a dispute past its timeout. The contract doesn't refuse a call that
 * takes nothing, so the keeper used to pay for one every two minutes for every card waiting on votes (about 0.45 RWA
 * a day on testnet). It now sends only when this is more than the card has already taken (finalCount).
 */
export function resolvableCount(questions: readonly (VerifyQuestionState | null)[], nowMs: number): number {
  const now = BigInt(Math.floor(nowMs / 1000));
  return questions.filter((q) => q && (
    Number(q.status) === VERIFY_STATUS.FINAL
    || (Number(q.status) === VERIFY_STATUS.PROPOSED && now >= BigInt(q.proposedAt) + BigInt(q.challengePeriod))
    || (Number(q.status) === VERIFY_STATUS.DISPUTED && BigInt(q.disputeFiledAt) > 0n && now >= BigInt(q.disputeFiledAt) + BigInt(DISPUTE_TIMEOUT_SECONDS))
  )).length;
}

/** Pure: the question indexes a card's slips picked (the ones Verify is asked about). */
export function pickedIndexes(mask: bigint, count: number): number[] {
  const list: number[] = [];
  for (let i = 0; i < count; i++) if ((mask >> BigInt(i)) & 1n) list.push(i);
  return list;
}

/** Pure: what the database row should say for a card's on-chain status. */
export function rowStatusFor(chainStatus: number): MatchCardRow["status"] | null {
  if (chainStatus === CARD_STATUS.OPEN) return "OPEN";
  if (chainStatus === CARD_STATUS.RESOLVING || chainStatus === CARD_STATUS.TALLYING) return "RESOLVING";
  if (chainStatus === CARD_STATUS.SETTLED) return "SETTLING";
  if (chainStatus === CARD_STATUS.REFUNDABLE) return "REFUNDING";
  if (chainStatus === CARD_STATUS.CANCELLED) return "REFUNDING";
  return null;
}

type Clients = {
  publicClient: { readContract: (args: never) => Promise<unknown>; simulateContract: (args: never) => Promise<unknown> };
  walletClient: { writeContract: (args: never) => Promise<Hex> };
  waitForReceipt: (hash: Hex) => Promise<unknown>;
  account: Address;
  token: Address;
  chainId: number;
};

/** What the keeper reads and writes besides the chain (the database and the providers); tests pass their own. */
export type MatchCardDeps = {
  countLiveMatchCards: typeof realStore.countLiveMatchCards;
  cardedMatches: typeof realStore.cardedMatches;
  lastMatchCardAddedAt: typeof realStore.lastMatchCardAddedAt;
  upcomingCandidateGames: typeof realStore.upcomingCandidateGames;
  insertMatchCards: typeof realStore.insertMatchCards;
  listMatchCards: typeof realStore.listMatchCards;
  updateMatchCard: typeof realStore.updateMatchCard;
  nbaCards: typeof nbaCards;
  readCardFacts: typeof readCardFacts;
};
const realDeps: MatchCardDeps = { ...realStore, nbaCards, readCardFacts };

export type MatchCardRunSummary = { waitingForVerify?: boolean; added: number; created: number; questions: number; closed: number; facts: number; expired: number; resolved: number; tallied: number; paid: number; done: number; errors: string[] };

const shortReason = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/0x[0-9a-fA-F]{8,}/g, "0x…").replace(/\s+/g, " ").slice(0, 200);

/** Runs every chore; a failure on one card is recorded on it and the run goes on. */
export async function runMatchCardKeeper(clients: Clients, settings: MatchCardSettings = matchCardSettings(), nowMs = Date.now(), deps: MatchCardDeps = realDeps): Promise<MatchCardRunSummary> {
  const { countLiveMatchCards, insertMatchCards, lastMatchCardAddedAt, listMatchCards, updateMatchCard, upcomingCandidateGames } = deps;
  const summary: MatchCardRunSummary = { added: 0, created: 0, questions: 0, closed: 0, facts: 0, expired: 0, resolved: 0, tallied: 0, paid: 0, done: 0, errors: [] };
  const contract = settings.contract;
  if (!contract) return summary;
  const read = clients.publicClient.readContract as unknown as (args: object) => Promise<unknown>;
  const simulate = clients.publicClient.simulateContract as unknown as (args: object) => Promise<unknown>;
  const write = clients.walletClient.writeContract as unknown as (args: object) => Promise<Hex>;
  let sent = 0;
  /** Sends a call only when a dry run passes; returns its receipt, or null when not sent. */
  const send = async (address: Address, abi: unknown, functionName: string, args: unknown[]): Promise<unknown | null> => {
    if (sent >= MAX_TX_PER_RUN) return null;
    try {
      await simulate({ address, abi, functionName, args, account: clients.account });
    } catch {
      return null;
    }
    const hash = await write({ address, abi, functionName, args });
    sent++;
    return clients.waitForReceipt(hash);
  };
  const cardOf = async (id: bigint) => {
    const card = await read({ address: contract, abi: matchCardsAbi, functionName: "getCard", args: [id] }) as Record<string, unknown>;
    return {
      status: Number(card.status), questionCount: Number(card.questionCount), askCursor: Number(card.askCursor), pickedMask: BigInt(card.pickedMask as bigint),
      askedCount: Number(card.askedCount ?? 0), finalCount: Number(card.finalCount ?? 0),
    } as CardState;
  };

  const creator = await read({ address: contract, abi: matchCardsAbi, functionName: "isCardCreator", args: [clients.account] }) as boolean;
  const tokenOk = await read({ address: contract, abi: matchCardsAbi, functionName: "tokenEnabled", args: [clients.token] }) as boolean;
  const verify = getAddress(await read({ address: contract, abi: matchCardsAbi, functionName: "verify" }) as string);
  // Until Verify accepts this contract as a requester, closing a card would fail, so nothing is opened or sent.
  if (!(await read({ address: verify, abi: verifyRequesterAbi, functionName: "isRequester", args: [contract] }) as boolean)) {
    summary.waitingForVerify = true;
    return summary;
  }

  // 1. New cards (database only, plus two Highlightly reads for the NBA), spaced by generateEveryMs.
  if (creator && tokenOk) {
    try {
      const live = await countLiveMatchCards(clients.chainId, contract);
      const last = await lastMatchCardAddedAt(clients.chainId, contract);
      if (live < settings.maxLive && (!last || nowMs - last.getTime() >= settings.generateEveryMs)) {
        const found = (await upcomingCandidateGames(Object.keys(CARD_SOURCES), new Date(nowMs + settings.minLeadMs), new Date(nowMs + 36 * HOUR)))
          .map((game) => cardFromCandidate(game.source, game.matchId, game.proposal))
          .filter((card): card is NonNullable<typeof card> => card !== null);
        found.push(...await deps.nbaCards(nowMs));
        summary.added = await insertMatchCards(clients.chainId, contract, pickCards(found, nowMs, settings.maxLive - live, settings.minLeadMs, await deps.cardedMatches(clients.chainId, contract)));
      }
    } catch (error) {
      summary.errors.push(`New cards: ${shortReason(error)}`);
    }
  }

  // 2. Put pending cards on chain and add their questions.
  for (const row of await listMatchCards(clients.chainId, contract, ["PENDING"])) {
    try {
      if (!creator || !tokenOk) break;
      if (!row.onchain_card_id) {
        if (new Date(row.lock_time).getTime() - nowMs < HOUR) {
          await updateMatchCard(row.id, { status: "FAILED", last_error: "Too close to kickoff to open." });
          continue;
        }
        const lock = BigInt(Math.floor(new Date(row.lock_time).getTime() / 1000));
        const receipt = await send(contract, matchCardsAbi, "createCard", [clients.token, lock, SPORTS_CHALLENGE_SECONDS]) as { logs?: Array<{ address: string; data: Hex; topics: Hex[] }> } | null;
        if (!receipt) continue;
        const log = (receipt.logs ?? []).find((entry) => entry.address.toLowerCase() === contract.toLowerCase());
        if (!log) throw new Error("Card created but its id was not found in the receipt.");
        const decoded = decodeEventLog({ abi: matchCardsAbi, eventName: "CardCreated", data: log.data, topics: log.topics as [Hex, ...Hex[]] });
        row.onchain_card_id = (decoded.args as { cardId: bigint }).cardId.toString();
        await updateMatchCard(row.id, { onchain_card_id: row.onchain_card_id, last_error: null });
        summary.created++;
      }
      const questions = row.layout.questions;
      let added = row.questions_added;
      while (added < questions.length) {
        const batch = questions.slice(added, added + QUESTIONS_PER_TX);
        const receipt = await send(contract, matchCardsAbi, "addQuestions", [
          BigInt(row.onchain_card_id), batch.map((q) => q.text), batch.map((q) => q.rules), batch.map(() => row.event.source), batch.map((q) => q.group),
        ]);
        if (!receipt) break;
        added += batch.length;
        summary.questions += batch.length;
        await updateMatchCard(row.id, { questions_added: added });
      }
      if (added >= questions.length) await updateMatchCard(row.id, { status: "OPEN" });
    } catch (error) {
      summary.errors.push(`Card ${row.id}: ${shortReason(error)}`);
      await updateMatchCard(row.id, { last_error: shortReason(error) });
    }
  }

  // 3. Close cards at lock time: Verify is asked about every picked question; refunds if fewer than two wallets played.
  for (const row of await listMatchCards(clients.chainId, contract, ["OPEN"])) {
    if (nowMs < new Date(row.lock_time).getTime()) continue;
    try {
      const id = BigInt(row.onchain_card_id!);
      let state = await cardOf(id);
      while (state.status === CARD_STATUS.OPEN || (state.status === CARD_STATUS.RESOLVING && state.askCursor < state.questionCount)) {
        if (!await send(contract, matchCardsAbi, "closeCard", [id, BigInt(ASK_PER_TX)])) break;
        state = await cardOf(id);
      }
      if (state.status === CARD_STATUS.RESOLVING && state.askCursor >= state.questionCount) {
        const ids: Record<string, string> = {};
        for (const index of pickedIndexes(state.pickedMask, state.questionCount)) {
          const q = await read({ address: contract, abi: matchCardsAbi, functionName: "getQuestion", args: [id, BigInt(index)] }) as { verifyQuestionId: bigint };
          ids[String(index)] = q.verifyQuestionId.toString();
        }
        await updateMatchCard(row.id, { status: "RESOLVING", verify_question_ids: ids, last_error: null });
        summary.closed++;
      } else if (state.status !== CARD_STATUS.OPEN && state.status !== CARD_STATUS.RESOLVING) {
        await updateMatchCard(row.id, { status: rowStatusFor(state.status) ?? "FAILED" });
        summary.closed++;
      }
    } catch (error) {
      summary.errors.push(`Close ${row.id}: ${shortReason(error)}`);
      await updateMatchCard(row.id, { last_error: shortReason(error) });
    }
  }

  // 4. Results: read the game once for validators' suggestions, end voting left undecided, then take final results.
  for (const row of await listMatchCards(clients.chainId, contract, ["RESOLVING"])) {
    try {
      const id = BigInt(row.onchain_card_id!);
      const checkedAt = row.facts_checked_at ? new Date(row.facts_checked_at).getTime() : 0;
      if (!row.suggested && nowMs >= new Date(row.resolve_after).getTime() && row.facts_attempts < MAX_FACTS_ATTEMPTS && nowMs - checkedAt >= FACTS_RETRY_MS) {
        let facts: unknown = null;
        let failure: string | null = null;
        try { facts = await deps.readCardFacts(row.provider, row.provider_match_id); } catch (error) { failure = shortReason(error); }
        await updateMatchCard(row.id, {
          facts_attempts: row.facts_attempts + 1, facts_checked_at: new Date(nowMs),
          ...(facts ? { facts, suggested: suggestedOutcomes(row.event, facts) } : {}),
          last_error: facts ? null : failure ?? "The provider does not show the game as finished yet.",
        });
        if (facts) summary.facts++;
      }
      const ids = Object.values(row.verify_question_ids ?? {});
      if (nowMs >= new Date(row.lock_time).getTime() + VOTING_PERIOD_MS) {
        for (const questionId of ids) {
          const q = await read({ address: verify, abi: verifyAbi, functionName: "getQuestion", args: [BigInt(questionId)] }) as { status: number; askedAt: bigint };
          if (Number(q.status) === VERIFY_VOTING && nowMs >= Number(q.askedAt) * 1000 + VOTING_PERIOD_MS) {
            if (await send(verify, verifyAbi, "expireVoting", [BigInt(questionId)])) summary.expired++;
          }
        }
      }
      let state = await cardOf(id);
      // Read Verify first (free) and pay for resolveQuestions only when it has a new final result to take.
      let worthResolving = false;
      if (state.status === CARD_STATUS.RESOLVING && state.askCursor >= state.questionCount) {
        const states = await Promise.all(ids.map((questionId) => read({ address: verify, abi: verifyAbi, functionName: "getQuestion", args: [BigInt(questionId)] })
          .then((q) => q as VerifyQuestionState).catch(() => null)));
        worthResolving = resolvableCount(states, nowMs) > (state.finalCount ?? 0) || (state.askedCount ?? 0) === (state.finalCount ?? 0);
      }
      if (worthResolving && await send(contract, matchCardsAbi, "resolveQuestions", [id, 128n])) {
        summary.resolved++;
        state = await cardOf(id);
      }
      while (state.status === CARD_STATUS.TALLYING) {
        if (!await send(contract, matchCardsAbi, "tally", [id, BigInt(TALLY_PER_TX)])) break;
        summary.tallied++;
        state = await cardOf(id);
      }
      if (state.status === CARD_STATUS.RESOLVING && nowMs >= new Date(row.lock_time).getTime() + SAFETY_TIMEOUT_MS) {
        await send(contract, matchCardsAbi, "refundTimedOut", [id]);
        state = await cardOf(id);
      }
      const next = rowStatusFor(state.status);
      if (next && next !== "RESOLVING") await updateMatchCard(row.id, { status: next });
    } catch (error) {
      summary.errors.push(`Results ${row.id}: ${shortReason(error)}`);
      await updateMatchCard(row.id, { last_error: shortReason(error) });
    }
  }

  // 5. Pay every slip of settled, refunded or cancelled cards (money goes from the contract to each slip's owner).
  for (const row of await listMatchCards(clients.chainId, contract, ["SETTLING", "REFUNDING"])) {
    try {
      const id = BigInt(row.onchain_card_id!);
      const count = Number(await read({ address: contract, abi: matchCardsAbi, functionName: "cardSlipCount", args: [id] }) as bigint);
      const tally = await read({ address: contract, abi: matchCardsAbi, functionName: "getTally", args: [id] }) as { paidCount: bigint };
      if (Number(tally.paidCount) < count) {
        for (let start = 0; start < count; start += TALLY_PER_TX) {
          if (await send(contract, matchCardsAbi, "distribute", [id, BigInt(start), BigInt(TALLY_PER_TX)])) summary.paid++;
        }
      }
      const after = await read({ address: contract, abi: matchCardsAbi, functionName: "getTally", args: [id] }) as { paidCount: bigint };
      if (Number(after.paidCount) >= count) {
        await updateMatchCard(row.id, { status: "DONE" });
        summary.done++;
      }
    } catch (error) {
      summary.errors.push(`Pay ${row.id}: ${shortReason(error)}`);
      await updateMatchCard(row.id, { last_error: shortReason(error) });
    }
  }
  return summary;
}
