/** Placeholder a template uses in its question or description for the calculated target. */
export const TARGET_PLACEHOLDER = "{{targetValue}}";

function decimalPlaces(step: number): number {
  const text = step.toFixed(8).replace(/0+$/, "");
  return text.split(".")[1]?.length ?? 0;
}

/**
 * Target = spot price moved by offsetPercent (negative = below), then rounded.
 * With no rounding step the result keeps 4 significant digits.
 */
export function computeDynamicTarget(spotPrice: number, offsetPercent: number, rounding?: number): number {
  if (!Number.isFinite(spotPrice) || spotPrice <= 0) throw new Error("A positive spot price is required.");
  if (!Number.isFinite(offsetPercent) || offsetPercent <= -100) throw new Error("Invalid target offset percentage.");
  const raw = spotPrice * (1 + offsetPercent / 100);
  let target: number;
  if (rounding === undefined) {
    // 6 significant figures: within 0.001% of the exact target, so small offsets (0.1%) stay what they say.
    target = Number(raw.toPrecision(6));
  } else {
    if (!Number.isFinite(rounding) || rounding <= 0) throw new Error("The rounding step must be positive.");
    target = Number((Math.round(raw / rounding) * rounding).toFixed(decimalPlaces(rounding)));
  }
  if (!Number.isFinite(target) || target <= 0) throw new Error("The calculated target value is not positive.");
  return target;
}

/**
 * The target as written in a question. Values under 1 keep their 6 significant digits, so a tiny token price such
 * as 0.00000000119175 is written in full instead of being rounded to "0" (OciCat and Giant Token, 13 Dec 2026).
 */
export function formatTargetValue(value: number): string {
  if (value !== 0 && Math.abs(value) < 1) {
    return new Intl.NumberFormat("en-US", { maximumSignificantDigits: 6 }).format(value);
  }
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 8 }).format(value);
}

export function applyTargetToText(text: string, value: number): string {
  return text.replaceAll(TARGET_PLACEHOLDER, formatTargetValue(value));
}
