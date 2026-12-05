import { createPublicClient, http, type Address } from "viem";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { activeValidatorAddresses } from "./adminAuth.js";

/**
 * Milestone 4 validator profiles: for each of the five seats on Asset Oracle Verify, how many results the validator
 * voted on, how many it missed, how often it agreed with the final result, and how fast it voted after the market
 * closed. Everything comes from on-chain votes (the event index); only public wallet addresses are shown.
 */

export type ValidatorProfile = {
  seat: number;
  wallet: string;
  votes: number;
  /** Results decided since this validator's first vote. */
  decidedSinceJoined: number;
  participationPercent: number | null;
  agreed: number;
  agreementPercent: number | null;
  /** Median minutes from market close to this validator's vote (settled markets only). */
  medianMinutesToVote: number | null;
  lastVoteAt: string | null;
};

const ROSTER_TTL_MS = 10 * 60_000;
let roster: { wallets: string[]; at: number } | null = null;

const verifyGetter = [{ type: "function", name: "verify", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;
const seatGetter = [{ type: "function", name: "validators", stateMutability: "view", inputs: [{ name: "", type: "uint256" }], outputs: [{ type: "address" }] }] as const;

/** The five seats, read from the Verify contract (cached 10 minutes); falls back to the configured validators. */
async function currentRoster(now = Date.now()): Promise<string[]> {
  if (roster && now - roster.at < ROSTER_TTL_MS) return roster.wallets;
  try {
    const manager = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS as Address;
    const client = createPublicClient({ transport: http(getRpcUrl()) });
    const verify = await client.readContract({ address: manager, abi: verifyGetter, functionName: "verify" });
    if (/^0x0{40}$/i.test(verify)) throw new Error("No Verify contract");
    const wallets: string[] = [];
    for (let seat = 0; seat < 5; seat += 1) {
      wallets.push((await client.readContract({ address: verify, abi: seatGetter, functionName: "validators", args: [BigInt(seat)] })).toLowerCase());
    }
    roster = { wallets, at: now };
  } catch {
    roster = { wallets: activeValidatorAddresses().map((wallet) => wallet.toLowerCase()), at: now };
  }
  return roster.wallets;
}

/** Pure: the median of a list, or null when empty. */
export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function percent(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((Math.min(part, whole) / whole) * 1000) / 10 : null;
}

export async function getValidatorProfiles(): Promise<{ validators: ValidatorProfile[]; updatedAt: string }> {
  const wallets = await currentRoster();
  const chainId = NETWORK.chainId;
  // Each validator's latest vote per question (re-votes after a dispute count once), with the final result.
  const votes = await database.query<{ wallet: string; manager_address: string; question_id: string; outcome: number; voted_at: Date; final_outcome: number | null; closes_at: Date | null }>(
    `WITH latest AS (
       SELECT DISTINCT ON (wallet_address, manager_address, market_id) lower(wallet_address) AS wallet, manager_address, market_id, outcome, block_timestamp
         FROM onchain_stats_events
        WHERE chain_id = $1 AND event_name = 'VoteSubmitted' AND lower(wallet_address) = ANY($2::text[])
        ORDER BY wallet_address, manager_address, market_id, block_number DESC, log_index DESC
     )
     SELECT l.wallet, l.manager_address, l.market_id::text AS question_id, l.outcome, l.block_timestamp AS voted_at,
            r.outcome AS final_outcome, p."closesAt" AS closes_at
       FROM latest l
       LEFT JOIN LATERAL (SELECT outcome FROM onchain_stats_events r WHERE r.chain_id = $1 AND r.event_name = 'ResultFinalized'
                            AND r.manager_address = l.manager_address AND r.market_id = l.market_id ORDER BY block_number DESC LIMIT 1) r ON TRUE
       LEFT JOIN track_record_questions q ON q.chain_id = $1 AND q.manager_address = l.manager_address AND q.question_id = l.market_id
       LEFT JOIN LATERAL (SELECT "closesAt" FROM market_proposals WHERE onchain_chain_id = $1 AND lower(onchain_manager_address) = q.manager_address
                            AND onchain_market_id = q.market_id::text LIMIT 1) p ON TRUE`,
    [chainId, wallets],
  ).catch(async () => database.query<{ wallet: string; manager_address: string; question_id: string; outcome: number; voted_at: Date; final_outcome: number | null; closes_at: Date | null }>(
    // track_record_questions may not exist yet: same query without the close times.
    `WITH latest AS (
       SELECT DISTINCT ON (wallet_address, manager_address, market_id) lower(wallet_address) AS wallet, manager_address, market_id, outcome, block_timestamp
         FROM onchain_stats_events
        WHERE chain_id = $1 AND event_name = 'VoteSubmitted' AND lower(wallet_address) = ANY($2::text[])
        ORDER BY wallet_address, manager_address, market_id, block_number DESC, log_index DESC
     )
     SELECT l.wallet, l.manager_address, l.market_id::text AS question_id, l.outcome, l.block_timestamp AS voted_at,
            r.outcome AS final_outcome, NULL::timestamptz AS closes_at
       FROM latest l
       LEFT JOIN LATERAL (SELECT outcome FROM onchain_stats_events r WHERE r.chain_id = $1 AND r.event_name = 'ResultFinalized'
                            AND r.manager_address = l.manager_address AND r.market_id = l.market_id ORDER BY block_number DESC LIMIT 1) r ON TRUE`,
    [chainId, wallets],
  ));
  const decided = await database.query<{ block_timestamp: Date }>(
    "SELECT block_timestamp FROM onchain_stats_events WHERE chain_id = $1 AND event_name = 'ResultFinalized'",
    [chainId],
  );

  const validators = wallets.map((wallet, index): ValidatorProfile => {
    const mine = votes.rows.filter((vote) => vote.wallet === wallet);
    const first = mine.reduce<number | null>((earliest, vote) => {
      const at = new Date(vote.voted_at).getTime();
      return earliest === null || at < earliest ? at : earliest;
    }, null);
    // Count results decided from shortly before the first vote (a vote can land just after its question's result).
    const decidedSinceJoined = first === null ? 0 : decided.rows.filter((row) => new Date(row.block_timestamp).getTime() >= first - 6 * 3_600_000).length;
    const withFinal = mine.filter((vote) => vote.final_outcome !== null && vote.final_outcome !== undefined);
    const agreed = withFinal.filter((vote) => Number(vote.outcome) === Number(vote.final_outcome)).length;
    const minutes = mine
      .filter((vote) => vote.closes_at)
      .map((vote) => (new Date(vote.voted_at).getTime() - new Date(vote.closes_at!).getTime()) / 60_000)
      .filter((value) => value >= 0);
    const last = mine.reduce<Date | null>((latest, vote) => (!latest || vote.voted_at > latest ? vote.voted_at : latest), null);
    const votedDecided = withFinal.length;
    return {
      seat: index + 1,
      wallet,
      votes: mine.length,
      decidedSinceJoined,
      participationPercent: percent(votedDecided, decidedSinceJoined),
      agreed,
      agreementPercent: percent(agreed, withFinal.length),
      medianMinutesToVote: minutes.length ? Math.round(median(minutes)!) : null,
      lastVoteAt: last ? new Date(last).toISOString() : null,
    };
  });
  return { validators, updatedAt: new Date().toISOString() };
}
