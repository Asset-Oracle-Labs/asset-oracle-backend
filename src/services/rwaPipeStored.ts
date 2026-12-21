import { createHash } from "node:crypto";
import type { DataSourceResult } from "./dataProviders.js";
import { dataHistory } from "./dataFeedStore.js";
import { RWAPIPE_METRICS, STORED_BRACKET_MAX_MS, pickStoredBracket, storedFeedFor, type RwaPipeFundReading } from "./rwaPipe.js";

/**
 * Kept apart from rwaPipe.ts because it reads the database: rwaPipe.ts stays importable by pure code and its tests.
 */
/** Evidence from the bot's stored readings for a missed live window, or null when they do not settle the value. */
export async function rwaPipeStoredEvidence(symbol: string, metric: string, observationMs: number): Promise<DataSourceResult<RwaPipeFundReading> | null> {
  if (!(RWAPIPE_METRICS as readonly string[]).includes(metric)) return null;
  const feedId = storedFeedFor(symbol, metric);
  if (!feedId) return null;
  const history = await dataHistory(feedId, new Date(observationMs - STORED_BRACKET_MAX_MS), new Date(observationMs + STORED_BRACKET_MAX_MS), 200);
  const bracket = pickStoredBracket(history.map((row) => ({
    value: row.value, observed_at: row.observedAt, retrieved_at: row.retrievedAt, source_url: row.sourceUrl, content_hash: row.contentHash,
  })), observationMs);
  if (!bracket) return null;
  const value = bracket.before.value;
  const data: RwaPipeFundReading = {
    symbol: symbol.toUpperCase(),
    chains: [],
    total_tvl: metric === "total_tvl" ? value : null,
    tvl_change_24h: metric === "tvl_change_24h" ? value : null,
    apy: metric === "apy" ? value : null,
    stored_readings: { feed_id: feedId, ...bracket },
  };
  return {
    provider: "rwapipe",
    sourceUrl: bracket.after.source_url,
    retrievedAt: bracket.after.retrieved_at,
    contentHash: createHash("sha256").update(JSON.stringify({ version: "rwapipe-stored-bracket-v1", feedId, ...bracket })).digest("hex"),
    data,
  };
}
