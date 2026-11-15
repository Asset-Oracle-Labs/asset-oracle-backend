import { z } from "zod";
import { marketProposalSchema, type MarketProposalInput } from "./marketValidation.js";
import { generateWithinNextCategory, saveMarketCandidate } from "./marketGenerationStore.js";
import { selectProvidersForMarket } from "./marketProviderRouter.js";
import { fetchCoinMarketsByIds } from "./coingeckoBulk.js";
import { applyTargetToText, computeDynamicTarget, TARGET_PLACEHOLDER } from "./dynamicThreshold.js";

/**
 * Validators have a 3-hour window after a market closes (the on-chain challenge period).
 * The API recommendation is prepared at resolveAfterMinutes, so it must land well inside that window.
 */
export const MAX_RESOLUTION_DELAY_MINUTES = 90;
/** Candidates close at a fixed time; shorter windows are often gone before a human can review them. */
const MIN_REVIEWABLE_CLOSE_MINUTES = 180;

const generationTemplateSchema = z.object({
  id: z.string().trim().min(1).max(100),
  category: z.enum(["Digital Assets", "Sports", "Economics", "RWA", "Regional"]),
  question: z.string().trim().min(15).max(240),
  description: z.string().trim().min(20).max(2000),
  sport: z.enum(["football", "basketball", "tennis"]).optional(),
  dateOffsetDays: z.number().int().min(1).max(30).optional(),
  sourceId: z.string().trim().min(1).max(80),
  metric: z.string().trim().min(1).max(200),
  comparison: z.enum(["ABOVE", "AT_LEAST", "BELOW", "EQUALS"]),
  // A fixed target, or (with targetMode "percent_from_spot") a target worked out from the live price.
  targetValue: z.number().finite().optional(),
  targetMode: z.enum(["fixed", "percent_from_spot"]).optional(),
  targetOffsetPercent: z.number().finite().min(-50).max(50).optional(),
  targetRounding: z.number().finite().positive().optional(),
  currency: z.string().trim().min(1).max(12).optional(),
  query: z.record(z.string(), z.unknown()),
  closeAfterMinutes: z.number().int().min(5).max(525600),
  resolveAfterMinutes: z.number().int().min(6).max(525600),
}).strict().superRefine((template, context) => {
  const isSports = template.category === "Sports";
  if (isSports && template.sport !== "football") {
    context.addIssue({ code: "custom", path: ["sport"], message: "The configured Sportmonks and API-Football adapters currently support football only." });
  }
  if (isSports && !template.query.date && template.dateOffsetDays === undefined) {
    context.addIssue({ code: "custom", path: ["dateOffsetDays"], message: "Sports templates require query.date or dateOffsetDays." });
  }
  if (isSports && template.query.date && template.dateOffsetDays !== undefined) {
    context.addIssue({ code: "custom", path: ["dateOffsetDays"], message: "Use either a fixed query.date or dateOffsetDays, not both." });
  }
  if (!isSports && template.dateOffsetDays !== undefined) {
    context.addIssue({ code: "custom", path: ["dateOffsetDays"], message: "dateOffsetDays is only valid for Sports templates." });
  }
  if (template.resolveAfterMinutes > template.closeAfterMinutes &&
      template.resolveAfterMinutes - template.closeAfterMinutes > MAX_RESOLUTION_DELAY_MINUTES) {
    context.addIssue({
      code: "custom",
      path: ["resolveAfterMinutes"],
      message: `resolveAfterMinutes must be at most ${MAX_RESOLUTION_DELAY_MINUTES} minutes after closeAfterMinutes. Validators have only a 3-hour window after close, and the API recommendation is prepared at the resolution time.`,
    });
  }
  if (template.targetMode === "percent_from_spot") {
    if (template.targetOffsetPercent === undefined) {
      context.addIssue({ code: "custom", path: ["targetOffsetPercent"], message: "targetOffsetPercent is required when targetMode is percent_from_spot." });
    }
    if (template.targetValue !== undefined) {
      context.addIssue({ code: "custom", path: ["targetValue"], message: "Omit targetValue when targetMode is percent_from_spot; it is calculated from the live price." });
    }
    if (template.sourceId.trim().toLowerCase() !== "coingecko" || typeof template.query.coinId !== "string") {
      context.addIssue({ code: "custom", path: ["targetMode"], message: "percent_from_spot currently supports CoinGecko templates with query.coinId only." });
    }
    if (!template.question.includes(TARGET_PLACEHOLDER)) {
      context.addIssue({ code: "custom", path: ["question"], message: `The question must include ${TARGET_PLACEHOLDER} so it states the calculated target.` });
    }
  } else {
    if (template.targetValue === undefined) {
      context.addIssue({ code: "custom", path: ["targetValue"], message: "targetValue is required unless targetMode is percent_from_spot." });
    }
    if (template.targetOffsetPercent !== undefined || template.targetRounding !== undefined) {
      context.addIssue({ code: "custom", path: ["targetMode"], message: "targetOffsetPercent and targetRounding are only valid with targetMode percent_from_spot." });
    }
  }
});

export type GenerationTemplate = z.infer<typeof generationTemplateSchema> & {
  query: NonNullable<MarketProposalInput["resolutionRule"]["query"]>;
};

function isDynamicTemplate(template: Pick<GenerationTemplate, "targetMode">): boolean {
  return template.targetMode === "percent_from_spot";
}

type ResolvedTarget = { value: number; question: string; description: string };

function utcDateOffset(baseTime: number, offsetDays: number): string {
  const base = new Date(baseTime);
  return new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() + offsetDays))
    .toISOString()
    .slice(0, 10);
}

function resolveTemplate(template: z.infer<typeof generationTemplateSchema>, now: number): GenerationTemplate {
  const query = { ...template.query };
  if (template.category === "Sports" && template.dateOffsetDays !== undefined) {
    const fixtureDate = utcDateOffset(now, template.dateOffsetDays);
    query.date = fixtureDate;
    if (template.sourceId.trim().toLowerCase() === "api-football") {
      const date = new Date(`${fixtureDate}T00:00:00.000Z`);
      query.season = date.getUTCMonth() >= 7 ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
    }
  }
  const fixtureDate = template.category === "Sports" ? String(query.date ?? "") : "";
  return {
    ...template,
    question: template.question.replaceAll("{{fixtureDate}}", fixtureDate),
    description: template.description.replaceAll("{{fixtureDate}}", fixtureDate),
    query: query as GenerationTemplate["query"],
  };
}

function buildProposalInput(template: GenerationTemplate, now: number, target: ResolvedTarget) {
  return {
    question: target.question,
    description: target.description,
    category: template.category,
    ...(template.sport ? { sport: template.sport } : {}),
    closesAt: new Date(now + template.closeAfterMinutes * 60_000).toISOString(),
    resolvesAt: new Date(now + template.resolveAfterMinutes * 60_000).toISOString(),
    resolutionRule: {
      sourceId: template.sourceId,
      metric: template.metric,
      comparison: template.comparison,
      targetValue: target.value,
      ...(template.currency ? { currency: template.currency } : {}),
      observationTime: new Date(now + template.closeAfterMinutes * 60_000).toISOString(),
      description: `Resolve using the configured ${template.sourceId} source and the ${template.metric} metric at the specified observation time.`,
      query: template.query,
    },
  };
}

/** Parse the secret as untrusted configuration before any database writes occur. */
export function parseGenerationTemplates(raw: string): GenerationTemplate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("MARKET_GENERATION_TEMPLATES_JSON must contain valid JSON.");
  }
  const result = z.array(generationTemplateSchema).max(100).safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`Invalid market generation template at ${issue.path.join(".") || "root"}: ${issue.message}`);
  }
  const ids = new Set<string>();
  const categoryCounts = new Map<string, number>();
  const now = Date.now();
  const templates = result.data.map((template) => resolveTemplate(template, now));
  for (const template of templates) {
    selectProvidersForMarket({ category: template.category, sourceId: template.sourceId });
    const count = (categoryCounts.get(template.category) ?? 0) + 1;
    categoryCounts.set(template.category, count);
    if (count > 10) throw new Error(`A maximum of 10 templates is allowed for ${template.category} per rotation.`);
    if (ids.has(template.id)) throw new Error(`Duplicate market generation template ID: ${template.id}`);
    ids.add(template.id);
    // Dynamic templates are validated with a placeholder target; the real number is set at generation time.
    const validationTarget: ResolvedTarget = isDynamicTemplate(template)
      ? { value: 1, question: applyTargetToText(template.question, 1), description: applyTargetToText(template.description, 1) }
      : { value: template.targetValue ?? 0, question: template.question, description: template.description };
    const proposal = marketProposalSchema.safeParse(buildProposalInput(template, now, validationTarget));
    if (!proposal.success) {
      const issue = proposal.error.issues[0];
      throw new Error(`Invalid template "${template.id}" at ${issue.path.join(".")}: ${issue.message}`);
    }
  }
  if (templates.length === 0) {
    throw new Error("MARKET_GENERATION_TEMPLATES_JSON must contain at least one template for an enabled provider.");
  }
  return templates;
}

function readTemplates(): GenerationTemplate[] {
  const raw = process.env.MARKET_GENERATION_TEMPLATES_JSON?.trim();
  if (!raw) throw new Error("MARKET_GENERATION_TEMPLATES_JSON is required; no candidates were generated.");
  return parseGenerationTemplates(raw);
}

export async function generateNextMarketCandidate(): Promise<{
  category: MarketProposalInput["category"];
  considered: number;
  inserted: number;
  duplicates: number;
  invalid: number;
  priceUnavailable: number;
}> {
  const templates = readTemplates();
  const shortWindow = templates.filter((template) => template.closeAfterMinutes < MIN_REVIEWABLE_CLOSE_MINUTES);
  if (shortWindow.length > 0) {
    console.warn(
      `Templates closing in under ${MIN_REVIEWABLE_CLOSE_MINUTES} minutes may expire before they can be reviewed, approved and published: ` +
      shortWindow.map((template) => template.id).join(", "),
    );
  }
  const enabledCategories = [...new Set(templates.map((template) => template.category))];
  const { category, result } = await generateWithinNextCategory(async (category, client) => {
    const selected = templates.filter((template) => template.category === category);
    if (selected.length === 0) {
      throw new Error(`No approved generation templates are configured for ${category}.`);
    }
    let inserted = 0, duplicates = 0, invalid = 0, priceUnavailable = 0;
    const now = Date.now();

    // One CoinGecko request covers every price-relative template in this batch.
    const spotPrices = new Map<string, number>();
    const dynamicTemplates = selected.filter(isDynamicTemplate);
    if (dynamicTemplates.length > 0) {
      try {
        const rows = await fetchCoinMarketsByIds(dynamicTemplates.map((template) => String(template.query.coinId ?? "")));
        for (const [coinId, row] of rows) {
          if (row.currentPrice !== null) spotPrices.set(coinId, row.currentPrice);
        }
      } catch (error) {
        console.error(
          "Could not read current prices; price-relative templates are skipped this run:",
          error instanceof Error ? error.message : "Unknown error",
        );
      }
    }

    for (const template of selected) {
      let target: ResolvedTarget = { value: template.targetValue ?? 0, question: template.question, description: template.description };
      if (isDynamicTemplate(template)) {
        const spot = spotPrices.get(String(template.query.coinId ?? "").toLowerCase());
        if (spot === undefined) {
          priceUnavailable++;
          continue;
        }
        try {
          const value = computeDynamicTarget(spot, template.targetOffsetPercent ?? 0, template.targetRounding);
          target = {
            value,
            question: applyTargetToText(template.question, value),
            description: applyTargetToText(template.description, value),
          };
        } catch {
          invalid++;
          continue;
        }
      }
      const proposal = marketProposalSchema.safeParse(buildProposalInput(template, now, target));
      if (!proposal.success) {
        invalid++;
        continue;
      }
      // Price-relative markets change their wording with the price, so their identity is the
      // template definition. Otherwise every price move would look like a brand new candidate.
      const dynamicKey = isDynamicTemplate(template)
        ? [template.id, template.comparison, template.targetOffsetPercent, template.targetRounding ?? "auto"].join("|")
        : undefined;
      const saved = await saveMarketCandidate({
        templateId: template.id,
        proposal: proposal.data,
        closeAfterMinutes: template.closeAfterMinutes,
        resolveAfterMinutes: template.resolveAfterMinutes,
        ...(dynamicKey ? { dynamicKey } : {}),
      }, client);
      if (saved.inserted) inserted++; else duplicates++;
    }

    return { considered: selected.length, inserted, duplicates, invalid, priceUnavailable };
  }, enabledCategories);

  return { category, ...result };
}
