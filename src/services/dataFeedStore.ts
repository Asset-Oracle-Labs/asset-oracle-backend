import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { dataFingerprint, dataPayload, type DataReading, type FeedState } from "./dataFeeds.js";
import { sportResultFingerprint, sportResultPayload, type Sport, type SportResult } from "./dataSportsResults.js";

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
  await database.query(`
    CREATE TABLE IF NOT EXISTS data_sport_results (
      network TEXT NOT NULL,
      sport TEXT NOT NULL,
      match_id BIGINT NOT NULL,
      competition TEXT NOT NULL,
      kickoff TIMESTAMPTZ NOT NULL,
      home_team TEXT NOT NULL,
      away_team TEXT NOT NULL,
      home_score INTEGER NOT NULL,
      away_score INTEGER NOT NULL,
      final_home_score INTEGER,
      final_away_score INTEGER,
      decided_in TEXT NOT NULL,
      provider TEXT NOT NULL,
      source_url TEXT NOT NULL,
      retrieved_at TIMESTAMPTZ NOT NULL,
      content_hash TEXT NOT NULL,
      fingerprint TEXT NOT NULL CHECK (fingerprint ~ '^0x[0-9a-f]{64}$'),
      PRIMARY KEY (network, sport, match_id)
    )
  `);
  await database.query(`CREATE INDEX IF NOT EXISTS data_sport_results_day_idx ON data_sport_results (network, sport, kickoff)`);
}

/** checkedAt: the feed's last successful check (latest values only), which a reading of an unchanged figure moves on. */
export type StoredDataValue = DataReading & { fingerprint: `0x${string}`; payload: string; checkedAt?: string | null };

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

/**
 * Until 28 Dec 2026 the FRED feeds were stamped with the time they were read instead of the date FRED gives for the
 * figure, so an old reading would stay "latest" over correctly dated ones. Those misdated readings are removed (FRED
 * readings are now always dated to midnight UTC of their day). Returns how many were removed.
 */
export async function deleteMisdatedFredReadings(feedIds: readonly string[]): Promise<number> {
  if (feedIds.length === 0) return 0;
  const result = await database.query(
    `DELETE FROM data_feed_values WHERE network=$1 AND provider='fred' AND feed_id = ANY($2::text[])
       AND observed_at <> date_trunc('day', observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
    [NETWORK_NAME, [...feedIds]]);
  return result.rowCount ?? 0;
}

/** The newest reading of each feed, with when its provider was last checked successfully. */
export async function latestDataValues(): Promise<Map<string, StoredDataValue>> {
  const result = await database.query(
    `SELECT DISTINCT ON (v.feed_id) v.feed_id, v.value, v.unit, v.provider, v.source_url, v.observed_at, v.retrieved_at,
            v.content_hash, v.fingerprint, CASE WHEN a.last_error IS NULL THEN a.last_attempt_at END AS checked_at
     FROM data_feed_values v
     LEFT JOIN data_feed_attempts a ON a.network=v.network AND a.feed_id=v.feed_id
     WHERE v.network=$1 ORDER BY v.feed_id, v.observed_at DESC`, [NETWORK_NAME]);
  return new Map(result.rows.map((row: Parameters<typeof mapRow>[0] & { checked_at: Date | string | null }) => [row.feed_id, {
    ...mapRow(row), checkedAt: row.checked_at ? new Date(row.checked_at).toISOString() : null,
  }]));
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

/** Saves a finished game's result. The first recorded final result is kept; a later read never changes it. */
export async function saveSportResult(result: SportResult): Promise<boolean> {
  const inserted = await database.query(
    `INSERT INTO data_sport_results (network, sport, match_id, competition, kickoff, home_team, away_team, home_score,
       away_score, final_home_score, final_away_score, decided_in, provider, source_url, retrieved_at, content_hash, fingerprint)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     ON CONFLICT (network, sport, match_id) DO NOTHING`,
    [NETWORK_NAME, result.sport, result.matchId, result.competition, result.kickoff, result.homeTeam, result.awayTeam,
      result.homeScore, result.awayScore, result.finalHomeScore, result.finalAwayScore, result.decidedIn, result.provider,
      result.sourceUrl, result.retrievedAt, result.contentHash, sportResultFingerprint(result)]);
  return (inserted.rowCount ?? 0) > 0;
}

export type StoredSportResult = SportResult & { fingerprint: `0x${string}`; payload: string };

type SportRow = {
  sport: Sport; match_id: string | number; competition: string; kickoff: Date | string; home_team: string; away_team: string;
  home_score: number; away_score: number; final_home_score: number | null; final_away_score: number | null;
  decided_in: string; provider: string; source_url: string; retrieved_at: Date | string; content_hash: string; fingerprint: string;
};

function mapSportRow(row: SportRow): StoredSportResult {
  const result: SportResult = {
    sport: row.sport, matchId: Number(row.match_id), competition: row.competition, kickoff: new Date(row.kickoff).toISOString(),
    homeTeam: row.home_team, awayTeam: row.away_team, homeScore: row.home_score, awayScore: row.away_score,
    finalHomeScore: row.final_home_score, finalAwayScore: row.final_away_score, decidedIn: row.decided_in,
    provider: row.provider, sourceUrl: row.source_url, retrievedAt: new Date(row.retrieved_at).toISOString(), contentHash: row.content_hash,
  };
  return { ...result, fingerprint: row.fingerprint as `0x${string}`, payload: sportResultPayload(result) };
}

/** Finished games that kicked off on one UTC date, optionally in one competition (name, case ignored). */
export async function sportResultsOn(sport: Sport, date: string, competition?: string): Promise<StoredSportResult[]> {
  const params: unknown[] = [NETWORK_NAME, sport, `${date}T00:00:00Z`];
  let filter = "";
  if (competition) { params.push(competition.toLowerCase()); filter = " AND LOWER(competition) = $4"; }
  const result = await database.query(
    `SELECT * FROM data_sport_results WHERE network=$1 AND sport=$2
       AND kickoff >= $3::timestamptz AND kickoff < $3::timestamptz + INTERVAL '1 day'${filter}
     ORDER BY kickoff, match_id LIMIT 500`, params);
  return result.rows.map(mapSportRow);
}

export async function sportResult(sport: Sport, matchId: number): Promise<StoredSportResult | null> {
  const result = await database.query(`SELECT * FROM data_sport_results WHERE network=$1 AND sport=$2 AND match_id=$3`, [NETWORK_NAME, sport, matchId]);
  return result.rows[0] ? mapSportRow(result.rows[0]) : null;
}
