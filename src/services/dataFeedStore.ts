import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { dataFingerprint, dataPayload, type DataReading, type FeedState } from "./dataFeeds.js";

/**
 * Asset Oracle Data storage: every reading of every feed, and the last attempt per feed. Readings are kept for
 * a year. Testnet and mainnet keep separate rows (network column), so a shared database never mixes them.
 */
const NETWORK_NAME = NETWORK.name;
const KEEP_DAYS = 400;

export async function initializeDataFeedStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS data_feed_values (
      id BIGSERIAL PRIMARY KEY,
      network TEXT NOT NULL,
      feed_id TEXT NOT NULL,
      value DOUBLE PRECISION NOT NULL,
      unit TEXT NOT NULL,
      provider TEXT NOT NULL,
      source_url TEXT NOT NULL,
      observed_at TIMESTAMPTZ NOT NULL,
      retrieved_at TIMESTAMPTZ NOT NULL,
      content_hash TEXT NOT NULL,
      fingerprint TEXT NOT NULL CHECK (fingerprint ~ '^0x[0-9a-f]{64}$'),
      UNIQUE (network, feed_id, observed_at)
    )
  `);
  await database.query(`CREATE INDEX IF NOT EXISTS data_feed_values_feed_time_idx ON data_feed_values (network, feed_id, observed_at DESC)`);
  await database.query(`
    CREATE TABLE IF NOT EXISTS data_feed_attempts (
      network TEXT NOT NULL,
      feed_id TEXT NOT NULL,
      last_attempt_at TIMESTAMPTZ NOT NULL,
      last_error TEXT,
      PRIMARY KEY (network, feed_id)
    )
  `);
}

export type StoredDataValue = DataReading & { fingerprint: `0x${string}`; payload: string };

function mapRow(row: {
  feed_id: string; value: number; unit: string; provider: string; source_url: string;
  observed_at: Date | string; retrieved_at: Date | string; content_hash: string; fingerprint: string;
}): StoredDataValue {
  const reading: DataReading = {
    feedId: row.feed_id, value: Number(row.value), unit: row.unit, provider: row.provider, sourceUrl: row.source_url,
    observedAt: new Date(row.observed_at).toISOString(), retrievedAt: new Date(row.retrieved_at).toISOString(),
    contentHash: row.content_hash,
  };
  return { ...reading, fingerprint: row.fingerprint as `0x${string}`, payload: dataPayload(reading) };
}

/** Saves a reading (a second reading for the same observation time is ignored) and clears the feed's last error. */
export async function saveDataReading(reading: DataReading): Promise<boolean> {
  const inserted = await database.query(
    `INSERT INTO data_feed_values (network, feed_id, value, unit, provider, source_url, observed_at, retrieved_at, content_hash, fingerprint)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (network, feed_id, observed_at) DO NOTHING`,
    [NETWORK_NAME, reading.feedId, reading.value, reading.unit, reading.provider, reading.sourceUrl,
      reading.observedAt, reading.retrievedAt, reading.contentHash, dataFingerprint(reading)]);
  await recordDataAttempt(reading.feedId, null);
  return (inserted.rowCount ?? 0) > 0;
}

export async function recordDataAttempt(feedId: string, error: string | null): Promise<void> {
  await database.query(
    `INSERT INTO data_feed_attempts (network, feed_id, last_attempt_at, last_error) VALUES ($1,$2,NOW(),$3)
     ON CONFLICT (network, feed_id) DO UPDATE SET last_attempt_at=NOW(), last_error=EXCLUDED.last_error`,
    [NETWORK_NAME, feedId, error]);
}

/** Per feed: when it was last read successfully and when it was last tried. */
export async function loadFeedStates(): Promise<Map<string, FeedState & { lastError: string | null }>> {
  const result = await database.query(
    `SELECT a.feed_id, a.last_attempt_at, a.last_error,
            (SELECT MAX(v.retrieved_at) FROM data_feed_values v WHERE v.network=a.network AND v.feed_id=a.feed_id) AS last_value_at
     FROM data_feed_attempts a WHERE a.network=$1`, [NETWORK_NAME]);
  const states = new Map<string, FeedState & { lastError: string | null }>();
  for (const row of result.rows as Array<{ feed_id: string; last_attempt_at: Date; last_error: string | null; last_value_at: Date | null }>) {
    states.set(row.feed_id, {
      lastAttemptAt: new Date(row.last_attempt_at).getTime(),
      lastValueAt: row.last_value_at ? new Date(row.last_value_at).getTime() : null,
      lastAttemptFailed: row.last_error !== null,
      lastError: row.last_error,
    });
  }
  return states;
}

/** The newest reading of each feed. */
export async function latestDataValues(): Promise<Map<string, StoredDataValue>> {
  const result = await database.query(
    `SELECT DISTINCT ON (feed_id) feed_id, value, unit, provider, source_url, observed_at, retrieved_at, content_hash, fingerprint
     FROM data_feed_values WHERE network=$1 ORDER BY feed_id, observed_at DESC`, [NETWORK_NAME]);
  return new Map(result.rows.map((row: Parameters<typeof mapRow>[0]) => [row.feed_id, mapRow(row)]));
}

export async function dataHistory(feedId: string, from: Date, to: Date, limit: number): Promise<StoredDataValue[]> {
  const result = await database.query(
    `SELECT feed_id, value, unit, provider, source_url, observed_at, retrieved_at, content_hash, fingerprint
     FROM data_feed_values WHERE network=$1 AND feed_id=$2 AND observed_at BETWEEN $3 AND $4
     ORDER BY observed_at DESC LIMIT $5`, [NETWORK_NAME, feedId, from.toISOString(), to.toISOString(), limit]);
  return result.rows.map(mapRow);
}

export async function pruneOldDataValues(): Promise<number> {
  const result = await database.query(
    `DELETE FROM data_feed_values WHERE network=$1 AND observed_at < NOW() - ($2 || ' days')::interval`, [NETWORK_NAME, String(KEEP_DAYS)]);
  return result.rowCount ?? 0;
}
