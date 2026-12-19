import { z } from "zod";
import { getAddress } from "viem";
import { NETWORK } from "../config/network.js";
import { cleanComment, PRACTICE_MAX_PICK } from "../services/engagementRules.js";
import { practiceSummary } from "../services/engagementStore.js";
import { COOL_OFF_DAYS, EXCLUSION_DAYS } from "../services/responsiblePlay.js";
import { ToolError, type McpTool } from "./protocol.js";
import { link } from "./actions.js";
import { chainFor, marketIdSchema, marketOn, walletSchema } from "./common.js";

/**
 * Account actions for agents: a comment, following a market, a practice pick, a referral, play limits and breaks,
 * and Telegram alerts. Each needs the person's wallet sign-in on the site, so these tools never act: they check what
 * they can and return a link to the page with the fields filled in, and the person presses the button themselves.
 */

const SIGN_IN = "The person signs in with their wallet on the page if asked; signing in costs nothing and sends no transaction.";

function ready(value: Record<string, unknown>) {
  return { ...value, costs: "Free. No transaction and no gas.", nextStep: "Give the person the signLink. Nothing has been done yet: they press the button on the page themselves." };
}

/** A market listed on this network's own chain, or a ToolError saying how to find one. */
async function listedMarket(marketId: string) {
  const chain = chainFor(undefined);
  const market = await marketOn(chain, marketId);
  if (!market) throw new ToolError(`Market ${marketId} isn't listed on ${chain.name}. Use list_markets to find one.`);
  return market as { question?: string; closesAt?: string | Date };
}

/** Pure: the comment the site would post, or why it would refuse it. */
export function checkComment(text: string): string {
  const result = cleanComment(text);
  if ("error" in result) throw new ToolError(result.error);
  return result.text;
}

/** Pure: a whole number of practice points the site takes. */
export function practicePoints(raw: number): number {
  if (!Number.isInteger(raw) || raw < 1 || raw > PRACTICE_MAX_PICK) throw new ToolError(`Pick a whole number of practice points from 1 to ${PRACTICE_MAX_PICK}.`);
  return raw;
}

/** Pure: a referral code as the site takes it, in capitals. */
export function referralCode(raw: string): string {
  const code = raw.trim();
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(code)) throw new ToolError("A referral code is letters, numbers, - or _, up to 32 characters.");
  return code.toUpperCase();
}

const prepareComment: McpTool = {
  name: "prepare_comment",
  title: "Prepare a comment on a market",
  description: "Checks a comment against the site's rules (2 to 280 characters, no links) and returns a link that opens the market with the comment shown as a draft. Comments are public: anyone can read them. The person reads it, presses Use this text, then presses Post themselves. Sends nothing.",
  input: z.object({ marketId: marketIdSchema, text: z.string().max(400).describe("The comment, in the person's own words.") }),
  readOnly: false,
  async run(args, context) {
    const marketId = String(args.marketId);
    const text = checkComment(String(args.text));
    const market = await listedMarket(marketId);
    return ready({
      action: "comment", marketId, question: market.question, comment: text,
      visibility: "Public: anyone can read it, next to the person's wallet address.",
      signLink: link(context.siteUrl, `/markets/${encodeURIComponent(marketId)}`, { comment: text }),
      howToSign: `The link opens the market with the comment shown as a draft under Discussion, marked as coming from the link. ${SIGN_IN} Then they press Use this text, and Post.`,
    });
  },
};

const prepareFollowMarket: McpTool = {
  name: "prepare_follow_market",
  title: "Prepare following a market",
  description: "Returns a link to a market where the person presses Follow to get alerts when its odds move, it closes or it settles (in the bell, and on Telegram if they connected it). Pressing it again stops following. Sends nothing.",
  input: z.object({ marketId: marketIdSchema }),
  readOnly: false,
  async run(args, context) {
    const marketId = String(args.marketId);
    const market = await listedMarket(marketId);
    return ready({
      action: "follow_market", marketId, question: market.question,
      signLink: link(context.siteUrl, `/markets/${encodeURIComponent(marketId)}`, { follow: "1" }),
      howToSign: `The link opens the market. ${SIGN_IN} Then they press Follow.`,
    });
  },
};

const preparePracticePick: McpTool = {
  name: "prepare_practice_pick",
  title: "Prepare a practice pick",
  description: `A free practice pick with practice points (play money, never withdrawn) at the crowd's odds right now. Checks the market is open and, with a wallet, that it has the points and no practice pick on this market yet. Up to ${PRACTICE_MAX_PICK} points. Sends nothing.`,
  input: z.object({
    marketId: marketIdSchema,
    side: z.enum(["YES", "NO"]),
    points: z.number().int().describe(`Practice points, 1 to ${PRACTICE_MAX_PICK}.`),
    wallet: walletSchema.optional().describe("The person's wallet, to check its practice balance. Optional."),
  }),
  readOnly: false,
  async run(args, context) {
    const marketId = String(args.marketId);
    const side = String(args.side) as "YES" | "NO";
    const points = practicePoints(Number(args.points));
    const market = await listedMarket(marketId);
    if (market.closesAt && new Date(market.closesAt).getTime() <= context.now) throw new ToolError(`Market ${marketId} has closed for practice picks.`);
    if (args.wallet) {
      const summary = await practiceSummary(getAddress(String(args.wallet)).toLowerCase());
      if (summary.recent.some((pick) => pick.marketId === marketId)) throw new ToolError("This wallet already has a practice pick on this market.");
      if (points > summary.balance) throw new ToolError(`This wallet has ${summary.balance} practice points.`);
    }
    return ready({
      action: "practice_pick", marketId, question: market.question, side, points,
      note: "Practice points aren't money and can't be withdrawn.",
      signLink: link(context.siteUrl, `/markets/${encodeURIComponent(marketId)}`, { practice: side.toLowerCase(), points: String(points) }),
      howToSign: `The link opens the market with Practice for free open, ${side} picked and ${points} points filled in. ${SIGN_IN} Then they press Practice ${side}.`,
    });
  },
};

const prepareReferral: McpTool = {
  name: "prepare_referral",
  title: "Prepare a referral link or joining one",
  description: "Without a code: a link to make the person's own referral link (get_referral_link shows one they already have). With a friend's code: a link that joins that friend's referral when the person signs in. Sends nothing.",
  input: z.object({ code: z.string().max(40).optional().describe("A friend's referral code, to join their referral. Leave out to make the person's own link.") }),
  readOnly: false,
  async run(args, context) {
    if (args.code) {
      const code = referralCode(String(args.code));
      return ready({
        action: "join_referral", code,
        signLink: link(context.siteUrl, "/referrals/my-link", { ref: code }),
        howToSign: `The link opens Referrals with the friend's code kept. ${SIGN_IN} The site then links the person to that referral; a wallet can't use its own code.`,
      });
    }
    return ready({
      action: "make_referral_link",
      signLink: link(context.siteUrl, "/referrals/my-link", {}),
      howToSign: `The link opens Referrals. ${SIGN_IN} Then they press Get my link and can copy it.`,
    });
  },
};

const preparePlayLimit: McpTool = {
  name: "prepare_play_limit",
  title: "Prepare a daily limit or a break",
  description: `Responsible play for the person's own wallet: set or remove a daily stake limit, or take a break (${COOL_OFF_DAYS.join(", ")} days) or self-exclude (${EXCLUSION_DAYS.join(", ")} days). Lowering a limit or starting a break works at once; raising or removing a limit waits 24 hours; a break can't be ended early. These apply on the Asset Oracle website and this connector only, for this wallet; the contracts don't enforce them, so other apps and wallets aren't limited. Returns a link to the setting. Sends nothing.`,
  input: z.object({
    dailyLimit: z.number().int().min(1).max(1_000_000).nullable().optional().describe("A daily stake limit in whole tokens, or null to remove the limit."),
    breakKind: z.enum(["cool-off", "exclusion"]).optional().describe("cool-off for a short break, exclusion for a long one."),
    breakDays: z.number().int().optional().describe("How many days the break lasts."),
  }),
  readOnly: false,
  async run(args, context) {
    const hasLimit = args.dailyLimit !== undefined;
    const hasBreak = args.breakKind !== undefined || args.breakDays !== undefined;
    if (hasLimit === hasBreak) throw new ToolError("Give either dailyLimit (or null to remove it), or breakKind with breakDays.");
    if (hasLimit) {
      const limit = args.dailyLimit === null ? null : Number(args.dailyLimit);
      return ready({
        action: "daily_limit", dailyLimit: limit, token: NETWORK.feeToken.symbol,
        whenItApplies: limit === null ? "Removing a limit takes effect 24 hours after it is saved." : "A lower limit applies at once; a higher one 24 hours after it is saved.",
        signLink: link(context.siteUrl, "/portfolio/balance", { limit: limit === null ? "none" : String(limit) }),
        howToSign: `The link opens Portfolio at Responsible play with the limit filled in. ${SIGN_IN} They press Show my limits, then ${limit === null ? "leave the new limit empty and press Remove limit" : "Save limit"}.`,
      });
    }
    const kind = args.breakKind as "cool-off" | "exclusion" | undefined;
    const days = Number(args.breakDays);
    const allowed: readonly number[] = kind === "exclusion" ? EXCLUSION_DAYS : COOL_OFF_DAYS;
    if (!kind || !allowed.includes(days)) throw new ToolError(`Choose breakKind cool-off with ${COOL_OFF_DAYS.join(", ")} days, or exclusion with ${EXCLUSION_DAYS.join(", ")} days.`);
    return ready({
      action: kind === "exclusion" ? "self_exclusion" : "break", days,
      whenItApplies: "At once, and it can't be ended early. Open predictions still settle and pay out as normal.",
      signLink: link(context.siteUrl, "/portfolio/balance", { break: kind, days: String(days) }),
      howToSign: `The link opens Portfolio at Responsible play. ${SIGN_IN} They press Show my limits, then the ${days}-day button under ${kind === "exclusion" ? "Self-exclusion" : "Take a break"} and confirm.`,
    });
  },
};

const prepareTelegramAlerts: McpTool = {
  name: "prepare_telegram_alerts",
  title: "Prepare Telegram alerts",
  description: "Mainnet: returns a link where the person connects Telegram to get personal alerts when their markets close, settle, pay out or become refundable. Sends nothing.",
  input: z.object({}),
  readOnly: false,
  async run(_args, context) {
    if (NETWORK.name === "testnet") throw new ToolError("Personal Telegram alerts are on mainnet only.");
    return ready({
      action: "telegram_alerts",
      signLink: link(context.siteUrl, "/portfolio", { alerts: "telegram" }),
      howToSign: `The link opens Portfolio. ${SIGN_IN} Under Telegram alerts they press Connect Telegram, then open the bot and press Start.`,
    });
  },
};

export const ACCOUNT_TOOLS: readonly McpTool[] = [prepareComment, prepareFollowMarket, preparePracticePick, prepareReferral, preparePlayLimit, prepareTelegramAlerts];
