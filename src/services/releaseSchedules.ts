import { randomUUID } from "node:crypto";
import { database } from "../config/database.js";
import type { OfficialRelease } from "./officialReleaseCalendar.js";

/**
 * Repeating release schedules: "every Friday at 17:00" or "every month on the 14th at 10:00" (Lagos time), for official
 * figures published on a fixed rhythm (CBN reserves, NGX weekly close, Kenya's monthly fuel review, ...). A Regional
 * creator (or the owner) submits a schedule once with the publisher's page; the owner approves it once; the generator
 * then sees one release per occurrence, as if each date had been submitted and approved. The owner can stop it.
 */
export type ScheduleKind = "WEEKLY" | "MONTHLY";
export type ScheduleStatus = "PENDING" | "APPROVED" | "REJECTED" | "STOPPED";

export type ReleaseSchedule = {
  id: string;
  event: string;
  kind: ScheduleKind;
  /** WEEKLY: 0 = Sunday … 6 = Saturday (Lagos). */
  weekday: number | null;
  /** MONTHLY: day of the month, 1 to 28 (Lagos). */
  monthDay: number | null;
  /** "HH:MM", Lagos time (UTC+1, no daylight saving). */
  timeLagos: string;
  source: string;
  note: string | null;
  status: ScheduleStatus;
  submittedBy: string;
  submittedAt: string;
  decidedAt: string | null;
  reviewNote: string | null;
};

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const LAGOS_OFFSET_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** Occurrences are listed this far ahead; release templates look ahead at most 31 days. */
export const SCHEDULE_HORIZON_DAYS = 40;

/** Pure: a plain-words description of the rule, e.g. "Every Friday at 17:00 Lagos time". */
export function describeSchedule(schedule: Pick<ReleaseSchedule, "kind" | "weekday" | "monthDay" | "timeLagos">): string {
  return schedule.kind === "WEEKLY"
    ? `Every ${WEEKDAYS[schedule.weekday ?? 0]} at ${schedule.timeLagos} Lagos time`
    : `Every month on the ${ordinal(schedule.monthDay ?? 1)} at ${schedule.timeLagos} Lagos time`;
}

function ordinal(n: number): string {
  const tail = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${tail}`;
}

const LONG_DATE = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const MONTH = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

/**
 * Pure: the releases a schedule makes between two times (UTC ms). Each is filed under its Lagos date; the period reads
 * "week ending 11 December 2026" (weekly) or "December 2026" (monthly).
 */
export function expandSchedule(
  schedule: Pick<ReleaseSchedule, "event" | "kind" | "weekday" | "monthDay" | "timeLagos" | "source" | "note">,
  fromMs: number,
  toMs: number,
): OfficialRelease[] {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(schedule.timeLagos);
  if (!match || toMs <= fromMs) return [];
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  const out: OfficialRelease[] = [];
  // Walk Lagos calendar days from the day before `from` to the day after `to`.
  const firstDay = Math.floor((fromMs + LAGOS_OFFSET_MS) / DAY_MS) - 1;
  const lastDay = Math.floor((toMs + LAGOS_OFFSET_MS) / DAY_MS) + 1;
  for (let day = firstDay; day <= lastDay; day++) {
    const lagosMidnight = day * DAY_MS; // as a UTC-labelled date for the Lagos calendar day
    const date = new Date(lagosMidnight);
    const fits = schedule.kind === "WEEKLY"
      ? date.getUTCDay() === schedule.weekday
      : date.getUTCDate() === schedule.monthDay;
    if (!fits) continue;
    const at = lagosMidnight + minutes * 60_000 - LAGOS_OFFSET_MS;
    if (at < fromMs || at > toMs) continue;
    out.push({
      event: schedule.event,
      at,
      period: schedule.kind === "WEEKLY" ? `week ending ${LONG_DATE(lagosMidnight)}` : MONTH(lagosMidnight),
      observationDate: date.toISOString().slice(0, 10),
      source: schedule.source,
      ...(schedule.note ? { note: schedule.note } : {}),
    });
  }
  return out;
}

type Row = {
  id: string; event: string; kind: ScheduleKind; weekday: number | null; month_day: number | null; time_lagos: string;
  source: string; note: string | null; status: ScheduleStatus; submitted_by: string; submitted_at: string | Date;
  decided_at: string | Date | null; review_note: string | null;
};

function map(row: Row): ReleaseSchedule {
  return {
    id: row.id, event: row.event, kind: row.kind, weekday: row.weekday, monthDay: row.month_day, timeLagos: row.time_lagos,
    source: row.source, note: row.note, status: row.status, submittedBy: row.submitted_by,
    submittedAt: new Date(row.submitted_at).toISOString(),
    decidedAt: row.decided_at ? new Date(row.decided_at).toISOString() : null,
    reviewNote: row.review_note,
  };
}

export async function initializeReleaseScheduleStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS release_schedules (
      id UUID PRIMARY KEY,
      event TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('WEEKLY', 'MONTHLY')),
      weekday SMALLINT CHECK (weekday BETWEEN 0 AND 6),
      month_day SMALLINT CHECK (month_day BETWEEN 1 AND 28),
      time_lagos TEXT NOT NULL,
      source TEXT NOT NULL,
      note TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'STOPPED')),
      submitted_by TEXT NOT NULL,
      submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      decided_at TIMESTAMPTZ,
      review_note TEXT
    )
  `);
  // One live schedule per event: stop or reject it to submit another.
  await database.query(`CREATE UNIQUE INDEX IF NOT EXISTS release_schedules_live_idx ON release_schedules (event) WHERE status IN ('PENDING', 'APPROVED')`);
}

/** `approved`: the owner's own schedule is approved as it is added (no second step). */
export async function createReleaseSchedule(input: Pick<ReleaseSchedule, "event" | "kind" | "weekday" | "monthDay" | "timeLagos" | "source" | "note" | "submittedBy">, options: { approved?: boolean } = {}): Promise<ReleaseSchedule | "DUPLICATE"> {
  const approved = options.approved === true;
  const result = await database.query<Row>(
    `INSERT INTO release_schedules (id, event, kind, weekday, month_day, time_lagos, source, note, submitted_by, status, decided_at, review_note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, lower($9), $10, $11, $12)
     ON CONFLICT (event) WHERE status IN ('PENDING', 'APPROVED') DO NOTHING
     RETURNING *`,
    [randomUUID(), input.event, input.kind, input.weekday, input.monthDay, input.timeLagos, input.source, input.note, input.submittedBy,
      approved ? "APPROVED" : "PENDING", approved ? new Date() : null, approved ? "Added by the owner" : null],
  );
  return result.rows[0] ? map(result.rows[0]) : "DUPLICATE";
}

export async function listReleaseSchedulesBy(wallet: string): Promise<ReleaseSchedule[]> {
  const result = await database.query<Row>(`SELECT * FROM release_schedules WHERE submitted_by = lower($1) ORDER BY submitted_at DESC LIMIT 100`, [wallet]);
  return result.rows.map(map);
}

export async function listReleaseSchedulesForReview(): Promise<ReleaseSchedule[]> {
  const result = await database.query<Row>(
    `SELECT * FROM release_schedules ORDER BY (status = 'PENDING') DESC, (status = 'APPROVED') DESC, submitted_at DESC LIMIT 200`,
  );
  return result.rows.map(map);
}

/** The owner: approve or reject a waiting schedule, or stop an approved one. */
export async function decideReleaseSchedule(id: string, decision: "APPROVED" | "REJECTED" | "STOPPED", note: string | null): Promise<ReleaseSchedule | undefined> {
  const from = decision === "STOPPED" ? "APPROVED" : "PENDING";
  const result = await database.query<Row>(
    `UPDATE release_schedules SET status = $2, decided_at = NOW(), review_note = $3 WHERE id = $1 AND status = $4 RETURNING *`,
    [id, decision, note, from],
  );
  return result.rows[0] ? map(result.rows[0]) : undefined;
}

type Executor = { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> };

/** Releases from approved schedules, from two days ago to SCHEDULE_HORIZON_DAYS ahead, for the generator. */
export async function listScheduledReleaseEntries(executor: Executor = database as unknown as Executor, now = Date.now()): Promise<OfficialRelease[]> {
  // Checked first, never by catching an error: the generator calls this inside a transaction.
  const exists = await executor.query(`SELECT to_regclass('public.release_schedules') IS NOT NULL AS ok`);
  if (!exists.rows[0]?.ok) return [];
  const result = await executor.query(`SELECT * FROM release_schedules WHERE status = 'APPROVED'`);
  return (result.rows as Row[]).flatMap((row) => expandSchedule(map(row), now - 2 * DAY_MS, now + SCHEDULE_HORIZON_DAYS * DAY_MS));
}
