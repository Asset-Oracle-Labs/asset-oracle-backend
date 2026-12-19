import { randomUUID } from "node:crypto";
import { database } from "../config/database.js";
import type { OfficialRelease } from "./officialReleaseCalendar.js";

/**
 * Release dates submitted on the site (by Regional creators, or the owner). A submission waits for the owner wallet's
 * approval; only APPROVED entries join the release calendar the market generator reads, next to
 * config/release-calendar.json.
 */
export type ReleaseSubmissionStatus = "PENDING" | "APPROVED" | "REJECTED";

export type ReleaseSubmission = {
  id: string;
  event: string;
  at: string;
  period: string;
  observationDate: string;
  source: string;
  note: string | null;
  status: ReleaseSubmissionStatus;
  submittedBy: string;
  submittedAt: string;
  decidedAt: string | null;
  reviewNote: string | null;
};

type Row = {
  id: string; event: string; at: string | Date; period: string; observation_date: string | Date; source: string;
  note: string | null; status: ReleaseSubmissionStatus; submitted_by: string; submitted_at: string | Date;
  decided_at: string | Date | null; review_note: string | null;
};

const dateOnly = (value: string | Date) => (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);

function map(row: Row): ReleaseSubmission {
  return {
    id: row.id,
    event: row.event,
    at: new Date(row.at).toISOString(),
    period: row.period,
    observationDate: dateOnly(row.observation_date),
    source: row.source,
    note: row.note,
    status: row.status,
    submittedBy: row.submitted_by,
    submittedAt: new Date(row.submitted_at).toISOString(),
    decidedAt: row.decided_at ? new Date(row.decided_at).toISOString() : null,
    reviewNote: row.review_note,
  };
}

export async function initializeReleaseCalendarStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS release_calendar_submissions (
      id UUID PRIMARY KEY,
      event TEXT NOT NULL,
      at TIMESTAMPTZ NOT NULL,
      period TEXT NOT NULL,
      observation_date DATE NOT NULL,
      source TEXT NOT NULL,
      note TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
      submitted_by TEXT NOT NULL,
      submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      decided_at TIMESTAMPTZ,
      review_note TEXT
    )
  `);
  // One live entry per event and time: a rejected one can be submitted again.
  await database.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS release_calendar_submissions_live_idx
    ON release_calendar_submissions (event, at) WHERE status <> 'REJECTED'
  `);
}

type Executor = { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> };

/** Approved entries still ahead (and the last two days, harmlessly), as calendar entries for the generator. */
export async function listApprovedReleaseEntries(executor: Executor = database as unknown as Executor): Promise<OfficialRelease[]> {
  // Checked first, never by catching an error: the generator calls this inside a transaction, which a failed query
  // would abort. The table is created when the server starts.
  const exists = await executor.query(`SELECT to_regclass('public.release_calendar_submissions') IS NOT NULL AS ok`);
  if (!exists.rows[0]?.ok) return [];
  const result = await executor.query(
    `SELECT * FROM release_calendar_submissions WHERE status = 'APPROVED' AND at > NOW() - INTERVAL '2 days' ORDER BY at ASC`,
  );
  return (result.rows as Row[]).map((row) => {
    const entry = map(row);
    return {
      event: entry.event,
      at: Date.parse(entry.at),
      period: entry.period,
      observationDate: entry.observationDate,
      source: entry.source,
      ...(entry.note ? { note: entry.note } : {}),
    };
  });
}
