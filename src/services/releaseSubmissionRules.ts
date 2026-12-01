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
