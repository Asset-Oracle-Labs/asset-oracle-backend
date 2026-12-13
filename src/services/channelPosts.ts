import { escapeHtml } from "./engagementRules.js";
import { CARD_COLORS, questionCardSvg, winnersCardSvg, type QuestionCard, type WinnersCard } from "./postCards.js";
import { button, buttonRows, type TelegramPost } from "./telegramMessage.js";

/**
 * The Asset Oracle main channel's posts (owner, 13 Dec 2026): today's biggest question, market of the day and the
 * weekly winners. Each is a picture card (see postCards.ts) with a short caption and link buttons under it. No
 * hashtags, dividers or network line: the channel is where users are. Pure, so the wording can be tested.
 */

export type ChannelMarket = {
  id: string;
  question: string;
  category: string | null;
  /** The crowd's YES share (0–100). */
  yesPercent: number;
  people: number;
  /** Whole tokens staked on both sides. */
  pool: number;
  closesAt: string;
};

export type ChannelPost = TelegramPost & { card: { kind: "question"; spec: QuestionCard } | { kind: "winners"; spec: WinnersCard } };

/** Pure: the card's SVG. */
export function channelCardSvg(post: ChannelPost): string {
  return post.card.kind === "question" ? questionCardSvg(post.card.spec) : winnersCardSvg(post.card.spec);
}

const LAGOS_MS = 3_600_000;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Pure: "6:00 PM" in Lagos time. */
export function lagosClock(iso: string): string {
  const date = new Date(Date.parse(iso) + LAGOS_MS);
  const hours = date.getUTCHours();
  return `${hours % 12 || 12}:${String(date.getUTCMinutes()).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;
}

/** Pure: "today", "tomorrow" or "20 Dec" (Lagos days), as seen at `nowMs`. */
export function lagosDayWord(iso: string, nowMs: number, longMonth = false): string {
  const day = (ms: number) => Math.floor((ms + LAGOS_MS) / 86_400_000);
  const target = Date.parse(iso);
  const diff = day(target) - day(nowMs);
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  const date = new Date(target + LAGOS_MS);
  const month = MONTHS[date.getUTCMonth()];
  return `${date.getUTCDate()} ${longMonth ? month : month.slice(0, 3)}`;
}

/** Pure: whole tokens for people to read: "3,420", "12.5", "0.75". */
export function tokenAmount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  return value.toLocaleString("en-US", { maximumFractionDigits: value >= 100 ? 0 : 2 });
}

const plural = (count: number, word: string) => `${count.toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`;

/** The small sign shown before a market of each category in the caption's list. */
export function categoryEmoji(category: string | null | undefined): string {
  switch ((category ?? "").trim().toLowerCase()) {
    case "sports": return "⚽";
    case "economics": return "📈";
    case "rwa": return "🏦";
    case "regional": return "🌍";
    case "digital assets":
    case "crypto": return "🪙";
    default: return "🔹";
  }
}

function crowdLines(market: ChannelMarket, symbol: string, nowMs: number): string[] {
  const who = market.people > 0
    ? `👥 ${plural(market.people, "predictor")}  ·  💰 ${tokenAmount(market.pool)} ${escapeHtml(symbol)} pool`
    : "👥 No predictions yet. Be the first!";
  const day = lagosDayWord(market.closesAt, nowMs, true);
  return [who, `⏰ Closes ${day} at ${lagosClock(market.closesAt)} (Lagos)`];
}

function cardFoot(market: ChannelMarket, symbol: string, nowMs: number): { leftFoot: string; rightFoot: string } {
  const day = lagosDayWord(market.closesAt, nowMs);
  return {
    leftFoot: `Closes ${day} · ${lagosClock(market.closesAt)} Lagos`,
    rightFoot: market.people > 0 ? `${plural(market.people, "predictor")} · ${tokenAmount(market.pool)} ${symbol} pool` : "No predictions yet",
  };
}

/** Telegram's caption limit, with room for safety. */
const CAPTION_LIMIT = 1000;

/**
 * Pure: the morning post, "Today's biggest question": the most followed market closing soon on the card, and up to
 * four more in the caption. Null when there is no market to show.
 */
export function biggestQuestionPost(markets: readonly ChannelMarket[], site: string, symbol: string, nowMs: number): ChannelPost | null {
  const [top, ...rest] = markets;
  if (!top) return null;
  const head = [
    "🔮 <b>Today's biggest question</b>",
    `<b>${escapeHtml(top.question)}</b>`,
    "",
    ...crowdLines(top, symbol, nowMs),
  ];
  const others = rest.slice(0, 4).map((market) => `${categoryEmoji(market.category)} ${escapeHtml(market.question)} · ${Math.round(market.yesPercent)}% YES`);
  let text = head.join("\n");
  for (let count = others.length; count > 0; count--) {
    const withOthers = [...head, "", "<b>Also on the board today</b>", ...others.slice(0, count)].join("\n");
    if (withOthers.length <= CAPTION_LIMIT) { text = withOthers; break; }
  }
  return {
    text,
    buttons: buttonRows([button("🔮 Make your prediction", site, `/markets/${top.id}`)], [button("📊 All of today's markets", site, "/markets")]),
    card: {
      kind: "question",
      spec: {
        label: "TODAY'S BIGGEST QUESTION", accent: CARD_COLORS.cyan, category: top.category, question: top.question,
        yesPercent: top.people > 0 ? top.yesPercent : null, ...cardFoot(top, symbol, nowMs),
      },
    },
  };
}

/** Pure: why the market was picked, in a sentence (the picker gives a short reason). */
export function motdWhy(reason: string): string {
  switch (reason) {
    case "Big match": return "One of the biggest matches on the board.";
    case "Official release day": return "The official figure comes out soon.";
    case "Most backed market": return "The most backed market right now.";
    case "Owner's pick": return "Picked by the Asset Oracle team.";
    default: return reason;
  }
}

/** Pure: the market of the day. Without on-chain figures yet, the card asks people to be the first. */
export function marketOfTheDayPost(
  motd: { question: string; reason: string; marketId: string | null; category: string | null; closesAt: string },
  market: ChannelMarket | null,
  site: string,
  symbol: string,
  nowMs: number,
): ChannelPost {
  const figures: ChannelMarket = market ?? { id: motd.marketId ?? "", question: motd.question, category: motd.category, yesPercent: 50, people: 0, pool: 0, closesAt: motd.closesAt };
  const text = [
    "⭐ <b>Market of the day</b>",
    `<b>${escapeHtml(motd.question)}</b>`,
    "",
    `💡 <i>${escapeHtml(motdWhy(motd.reason))}</i>`,
    "",
    ...crowdLines(figures, symbol, nowMs),
  ].join("\n");
  return {
    text,
    buttons: buttonRows([button("⭐ Predict on this market", site, motd.marketId ? `/markets/${motd.marketId}` : "/markets")]),
    card: {
      kind: "question",
      spec: {
        label: "MARKET OF THE DAY", accent: CARD_COLORS.gold, category: figures.category, question: motd.question,
        yesPercent: figures.people > 0 ? figures.yesPercent : null, ...cardFoot(figures, symbol, nowMs),
      },
    },
  };
}

/** Pure: "Week of 7 to 13 December" (or "29 December to 4 January") from the week's Monday. */
export function weekLabel(weekKey: string): string {
  const monday = new Date(`${weekKey}T12:00:00Z`);
  const sunday = new Date(monday.getTime() + 6 * 86_400_000);
  const sameMonth = monday.getUTCMonth() === sunday.getUTCMonth();
  return `Week of ${monday.getUTCDate()}${sameMonth ? "" : ` ${MONTHS[monday.getUTCMonth()]}`} to ${sunday.getUTCDate()} ${MONTHS[sunday.getUTCMonth()]}`;
}

const shortWallet = (wallet: string) => `${wallet.slice(0, 6)}…${wallet.slice(-4)}`;

/** Pure: the weekly winners post (only after the owner approves them). Null when there are no winners. */
export function weeklyWinnersPost(
  weekKey: string,
  winners: ReadonlyArray<{ wallet: string; wins: number; settled: number }>,
  prizes: string | null,
  minimumSettled: number,
  site: string,
): ChannelPost | null {
  if (!winners.length) return null;
  const medals = ["🥇", "🥈", "🥉"];
  const top = winners.slice(0, 3);
  const text = [
    "🏆 <b>This week's top predictors</b>",
    `<i>${weekLabel(weekKey)}</i>`,
    "",
    ...top.map((winner, index) => `${medals[index]} <code>${shortWallet(winner.wallet)}</code>  ${winner.wins} of ${winner.settled} right`),
    "",
    ...(prizes ? [`🎁 Prizes: ${escapeHtml(prizes)}`] : []),
    "Congratulations to our winners! A new week starts now. 👇",
  ].join("\n");
  return {
    text,
    buttons: buttonRows([button("📈 Leaderboard", site, "/referrals/predictors"), button("🔮 Join this week", site, "/markets")]),
    card: {
      kind: "winners",
      spec: {
        week: weekLabel(weekKey),
        rows: top.map((winner) => ({
          wallet: shortWallet(winner.wallet),
          score: `${winner.wins} of ${winner.settled} right`,
          rate: `${Math.round((winner.wins / Math.max(1, winner.settled)) * 100)}%`,
        })),
        foot: `Ranked by win rate · at least ${minimumSettled} settled predictions`,
      },
    },
  };
}
