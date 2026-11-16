import { fredObservations } from "./dataProviders.js";

export type FredSpotRequest = { id: string; seriesId: string };

/** Pure: the newest usable observation from a FRED /series/observations response. FRED marks missing values with ".". */
export function parseFredLatestValue(data: unknown): number | null {
  const observations = (data as { observations?: unknown } | null)?.observations;
  if (!Array.isArray(observations)) return null;
  for (const item of observations) {
    const raw = (item as { value?: unknown } | null)?.value;
    if (typeof raw !== "string" || raw.trim() === "." || raw.trim() === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) return value;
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
    if (!bySeries.has(request.seriesId)) {
      try {
        bySeries.set(request.seriesId, parseFredLatestValue((await fredObservations(request.seriesId)).data));
      } catch (error) {
        console.error(`Could not read FRED series ${request.seriesId}:`, error instanceof Error ? error.message : "Unknown error");
        bySeries.set(request.seriesId, null);
      }
    }
    const value = bySeries.get(request.seriesId);
    if (value !== null && value !== undefined) spots.set(request.id, value);
  }
  return spots;
}
