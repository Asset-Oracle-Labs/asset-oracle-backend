import { NETWORK, type NetworkName } from "../config/network.js";
import { repositoryConfigJson } from "./networkConfig.js";

/**
 * The market templates the owner currently allows (config/market-generation-templates.json, plus on mainnet
 * config/market-generation-templates.mainnet-extra.json; or the MARKET_GENERATION_TEMPLATES_JSON setting when the
 * file is absent). A generated market whose template has since
 * been removed or changed (for example football draw or away-win markets, WNT, Shalom) must never be approved or
 * published, even if it was generated before the change.
 */
export type TemplateKey = { id: string; sourceId: string; metric: string; query: Record<string, unknown>; discover?: boolean };

export const TEMPLATES_FILE = "config/market-generation-templates.json";

export function parseTemplateKeys(raw: string): TemplateKey[] {
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error("Market templates must be a JSON array.");
  return parsed.flatMap((item) => {
    const t = item as Partial<TemplateKey>;
    if (typeof t.id !== "string" || typeof t.sourceId !== "string" || typeof t.metric !== "string") return [];
    return [{
      id: t.id, sourceId: t.sourceId, metric: t.metric, query: (t.query && typeof t.query === "object") ? t.query : {},
      ...((item as { discover?: unknown }).discover ? { discover: true } : {}),
    }];
  });
}

/** Null when no template list is available (then nothing is blocked, as before). */
export function loadCurrentTemplateKeys(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env, network: NetworkName = NETWORK.name): TemplateKey[] | null {
  try {
    const raw = repositoryConfigJson(TEMPLATES_FILE, network, cwd, env) ?? env.MARKET_GENERATION_TEMPLATES_JSON?.trim();
    if (!raw) return null;
    const keys = parseTemplateKeys(raw);
    return keys.length ? keys : null;
  } catch {
    return null;
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * True when a market's resolution rule still comes from one of the current templates: same source, same metric,
 * and every query setting of the template (coin, protocol, …) unchanged. Match markets have an empty template query,
 * so for them only the source and metric count (a football "draw" market matches no current template).
 */
export function matchesCurrentTemplate(
  rule: { sourceId?: string; metric?: string; query?: Record<string, unknown> | null },
  templates: readonly TemplateKey[],
): boolean {
  const sourceId = String(rule.sourceId ?? "").trim().toLowerCase();
  const metric = String(rule.metric ?? "").trim();
  const query = rule.query ?? {};
  return templates.some((t) => t.sourceId.trim().toLowerCase() === sourceId && t.metric.trim() === metric
    && Object.entries(t.query).every(([key, value]) => same(query[key], value)));
}

export function isCurrentTemplateId(templateId: string, templates: readonly TemplateKey[]): boolean {
  // A discovered-token market's template id is "<discover template id>:<token address>".
  return templates.some((t) => t.id === templateId || (t.discover === true && templateId.startsWith(`${t.id}:0x`)));
}
