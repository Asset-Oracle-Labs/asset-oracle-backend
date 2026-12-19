/**
 * Asset Oracle Data: pure readers for the economics feeds (FRED, World Bank, IMF). Each returns the value and the
 * date it applies to, or null when the provider's answer holds no usable number. No network requests here.
 */

export type DatedValue = { value: number; observedAt: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function validDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`));
}

/**
 * FRED: the newest observation that has a value (FRED writes "." for a day without one, such as a holiday), with its
 * date. Negative values are allowed (rates and changes can be negative).
 */
export function fredLatestDated(data: unknown): DatedValue | null {
  const observations = asRecord(data)?.observations;
  if (!Array.isArray(observations)) return null;
  for (const item of observations) {
    const row = asRecord(item);
    const raw = row?.value;
    if (typeof raw !== "string" || raw.trim() === "." || raw.trim() === "" || !validDate(row?.date)) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return { value, observedAt: `${row!.date}T00:00:00.000Z` };
  }
  return null;
}

/**
 * World Bank (mrnev=1): the answer is [metadata, [row]]; the row holds the year ("date") and the value. The value is
 * dated to 1 January of its year.
 */
export function worldBankLatestDated(data: unknown): DatedValue | null {
  if (!Array.isArray(data) || !Array.isArray(data[1])) return null;
  for (const item of data[1] as unknown[]) {
    const row = asRecord(item);
    const year = typeof row?.date === "string" && /^\d{4}$/.test(row.date) ? Number(row.date) : NaN;
    const value = row?.value;
    if (Number.isInteger(year) && typeof value === "number" && Number.isFinite(value)) {
      return { value, observedAt: new Date(Date.UTC(year, 0, 1)).toISOString() };
    }
  }
  return null;
}

/**
 * IMF DataMapper: { values: { INDICATOR: { COUNTRY: { "2026": value, ... } } } }. Returns one year's figure (for the
 * current year this is the IMF's projection), dated to 1 January of that year.
 */
/**
 * An IMF outlook market's figure: the IMF's value for one year, rounded to one decimal as the IMF publishes it in its
 * tables. The market's line is set the same way, so an unchanged outlook compares equal (and is refunded).
 */
export function imfMarketValue(data: unknown, indicator: string, country: string, year: number): number | null {
  const dated = imfYearDated(data, indicator, country, year);
  return dated ? Math.round(dated.value * 10) / 10 : null;
}

export function imfYearDated(data: unknown, indicator: string, country: string, year: number): DatedValue | null {
  const values = asRecord(asRecord(asRecord(asRecord(data)?.values)?.[indicator])?.[country]);
  const value = values?.[String(year)];
  return typeof value === "number" && Number.isFinite(value)
    ? { value: Math.round(value * 1000) / 1000, observedAt: new Date(Date.UTC(year, 0, 1)).toISOString() }
    : null;
}
