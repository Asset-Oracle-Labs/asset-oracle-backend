import { fredObservations } from "./dataProviders.js";

/**
 * units: FRED's own transformation (for example "pc1", change from a year ago in percent), so the line and the result
 * are on the same scale. signed: the value may be zero or negative (a change, or a gap such as T10Y2Y).
 */
export type FredSpotRequest = { id: string; seriesId: string; units?: string; signed?: boolean };

/** Series whose plain value can be zero or below (owner, 28 Dec 2026: the 10-year minus 2-year gap, the Weekly Economic Index, the financial stress index). */
export const SIGNED_FRED_SERIES: ReadonlySet<string> = new Set(["T10Y2Y", "WEI", "STLFSI4"]);

/** True when a FRED template's value may be zero or negative: any unit transformation, or a signed series. */
export function isSignedFredQuery(query: { seriesId?: unknown; units?: unknown }): boolean {
  return (typeof query.units === "string" && query.units !== "lin") || SIGNED_FRED_SERIES.has(String(query.seriesId ?? "").toUpperCase());
}

/** Pure: the newest usable observation from a FRED /series/observations response. FRED marks missing values with ".". */
export function parseFredLatestValue(data: unknown, signed = false): number | null {
  const observations = (data as { observations?: unknown } | null)?.observations;
  if (!Array.isArray(observations)) return null;
  for (const item of observations) {
    const raw = (item as { value?: unknown } | null)?.value;
    if (typeof raw !== "string" || raw.trim() === "." || raw.trim() === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value) && (signed || value > 0)) return value;
  }
  return null;
}

/**
 * Current value for each series, one request per distinct series (FRED allows 120 requests a minute,
 * and a run needs only a few). A series that cannot be read is left out so its template is skipped.
 */
export async function fetchFredSpots(requests: FredSpotRequest[]): Promise<Map<string, number>> {
  const spots = new Map<string, number>();
  const bySeries = new Map<string, number | null>();
  for (const request of requests) {
    const key = `${request.seriesId}|${request.units ?? ""}`;
    if (!bySeries.has(key)) {
      try {
        const signed = request.signed ?? isSignedFredQuery(request);
        bySeries.set(key, parseFredLatestValue((await fredObservations(request.seriesId, undefined, undefined, request.units)).data, signed));
      } catch (error) {
        console.error(`Could not read FRED series ${request.seriesId}:`, error instanceof Error ? error.message : "Unknown error");
        bySeries.set(key, null);
      }
    }
    const value = bySeries.get(key);
    if (value !== null && value !== undefined) spots.set(request.id, value);
  }
  return spots;
}
