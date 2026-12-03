import { RELEASE_EVENTS, isOfficialSource, releaseEntrySchema } from "./officialReleaseCalendar.js";

/** A release must be at least this far ahead when submitted, so the owner can approve it before the market opens. */
export const MIN_SUBMISSION_LEAD_HOURS = 3;
/** And no further ahead than this (official calendars rarely hold firm beyond it). */
export const MAX_SUBMISSION_AHEAD_DAYS = 120;

export type ReleaseSubmissionInput = {
  event: string;
  at: string;
  period: string;
  observationDate?: string;
  source: string;
  note?: string;
};

export type CheckedSubmission = { event: string; at: string; period: string; observationDate: string; source: string; note: string | null };

/**
 * Checks a date submitted on the site. Regional creators may submit only Regional events; the owner any listed
 * event. The source link must be on the event's official site. For validator-decided events the observation date is
 * the release day; FRED events need their own (the date FRED files the figure under).
 */
export function checkReleaseSubmission(
  input: ReleaseSubmissionInput,
  options: { isOwner: boolean; now?: number },
): { ok: true; entry: CheckedSubmission } | { ok: false; error: string } {
  const now = options.now ?? Date.now();
  const rule = RELEASE_EVENTS[input.event];
  if (!rule) return { ok: false, error: "Choose one of the listed events." };
  if (!rule.regional && !options.isOwner) return { ok: false, error: "Only the owner can submit dates for this event." };
  const at = Date.parse(input.at);
  const observationDate = rule.observationIsReleaseDay
    ? (Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : "")
    : (input.observationDate ?? "");
  const parsed = releaseEntrySchema.safeParse({
    event: input.event,
    at: Number.isFinite(at) ? new Date(at).toISOString().replace(".000Z", "Z") : input.at,
    period: input.period,
    observationDate,
    source: input.source,
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `${issue.path.join(".") || "entry"}: ${issue.message}` };
  }
  if (!isOfficialSource(input.event, parsed.data.source)) {
    return { ok: false, error: `The link must be on the official site: ${rule.hosts.join(" or ")}.` };
  }
  if (at < now + MIN_SUBMISSION_LEAD_HOURS * 3_600_000) {
    return { ok: false, error: `The release must be at least ${MIN_SUBMISSION_LEAD_HOURS} hours ahead.` };
  }
  if (at > now + MAX_SUBMISSION_AHEAD_DAYS * 86_400_000) {
    return { ok: false, error: `The release must be within ${MAX_SUBMISSION_AHEAD_DAYS} days.` };
  }
  return { ok: true, entry: { ...parsed.data, at: new Date(at).toISOString(), note: parsed.data.note ?? null } };
}

export type ScheduleInput = { event: string; kind: string; weekday?: number; monthDay?: number; timeLagos: string; source: string; note?: string };
export type CheckedSchedule = { event: string; kind: "WEEKLY" | "MONTHLY"; weekday: number | null; monthDay: number | null; timeLagos: string; source: string; note: string | null };

/**
 * Checks a repeating schedule: a listed event the wallet may submit, only for validator-decided events (released on
 * the day they are filed under), weekly on a weekday or monthly on day 1 to 28, a Lagos time, and the publisher's link.
 */
export function checkReleaseSchedule(input: ScheduleInput, options: { isOwner: boolean }): { ok: true; schedule: CheckedSchedule } | { ok: false; error: string } {
  const rule = RELEASE_EVENTS[input.event];
  if (!rule) return { ok: false, error: "Choose one of the listed events." };
  if (!rule.regional && !options.isOwner) return { ok: false, error: "Only the owner can set a schedule for this event." };
  if (!rule.observationIsReleaseDay) return { ok: false, error: "This event needs its dates entered one by one." };
  if (input.kind !== "WEEKLY" && input.kind !== "MONTHLY") return { ok: false, error: "Choose weekly or monthly." };
  if (input.kind === "WEEKLY" && !(Number.isInteger(input.weekday) && input.weekday! >= 0 && input.weekday! <= 6)) {
    return { ok: false, error: "Choose the day of the week." };
  }
  if (input.kind === "MONTHLY" && !(Number.isInteger(input.monthDay) && input.monthDay! >= 1 && input.monthDay! <= 28)) {
    return { ok: false, error: "Choose a day of the month from 1 to 28." };
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.timeLagos)) return { ok: false, error: "Enter the time as HH:MM (Lagos time)." };
  if (!/^https:\/\//.test(input.source) || !isOfficialSource(input.event, input.source)) {
    return { ok: false, error: `The link must be on the publisher's own site (${rule.hosts.join(" or ")}).` };
  }
  const note = input.note?.trim() ? input.note.trim().slice(0, 300) : null;
  return {
    ok: true,
    schedule: {
      event: input.event, kind: input.kind,
      weekday: input.kind === "WEEKLY" ? input.weekday! : null,
      monthDay: input.kind === "MONTHLY" ? input.monthDay! : null,
      timeLagos: input.timeLagos, source: input.source.trim(), note,
    },
  };
}
