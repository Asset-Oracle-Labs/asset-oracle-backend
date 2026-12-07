/**
 * Milestone 5 (engagement): the pure rules, kept apart from the database so they can be tested.
 */

export const PRACTICE_START = 1_000;
export const PRACTICE_RESET_BELOW = 100;
export const PRACTICE_MAX_PICK = 500;
export const COMMENT_MAX_LENGTH = 280;
export const ODDS_ALERT_POINTS = 10;
export const LEADERBOARD_MIN_SETTLED = 3;

/** Monday 00:00 Lagos (UTC+1) of the week containing `at`, as an ISO date (the week's key) and its start/end in ms. */
export function lagosWeek(at: number): { key: string; startMs: number; endMs: number } {
  const lagos = new Date(at + 3_600_000);
  const day = (lagos.getUTCDay() + 6) % 7; // Monday = 0
  const mondayLagos = Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), lagos.getUTCDate() - day);
  const startMs = mondayLagos - 3_600_000;
  return { key: new Date(mondayLagos).toISOString().slice(0, 10), startMs, endMs: startMs + 7 * 86_400_000 };
}

/** The YES share (0–100) from the two sides' stakes; 50 when nobody has staked. */
export function yesPercent(yes: bigint, no: bigint): number {
  const total = yes + no;
  if (total === 0n) return 50;
  return Number((yes * 10_000n) / total) / 100;
}

/** Practice odds are taken from the crowd when the pick is made, kept between 5% and 95% so payouts stay sensible. */
export function practiceOdds(sidePercent: number): number {
  return Math.min(95, Math.max(5, Math.round(sidePercent)));
}

/** What a practice pick returns once its market settles: a win pays amount ÷ odds, a loss 0, a refund the amount. */
export function practicePayout(amount: number, oddsPercent: number, yes: boolean, outcome: number | null): number | null {
  if (outcome === null || outcome === 0) return null; // not settled yet
  if (outcome === 3) return amount; // invalid: refunded
  const won = (outcome === 1) === yes;
  return won ? Math.floor((amount * 100) / Math.max(1, oddsPercent)) : 0;
}

/** Practice balance: the starting points, plus top-ups, plus every settled result, minus what is still riding. */
export function practiceBalance(picks: ReadonlyArray<{ amount: number; payout: number | null }>, topUps: number): number {
  return picks.reduce((balance, pick) => balance - pick.amount + (pick.payout ?? 0), PRACTICE_START + topUps);
}

/** Current and best run of wins, from results in the order they settled. */
export function winStreaks(results: readonly boolean[]): { current: number; best: number } {
  let current = 0; let best = 0;
  for (const won of results) {
    current = won ? current + 1 : 0;
    best = Math.max(best, current);
  }
  return { current, best };
}

export type StatsInput = {
  predictions: number;
  settled: number;
  wins: number;
  bestStreak: number;
  underdogWins: number;
  bestCategoryWins: number;
  practicePicks: number;
  /** Testnet wallet with 5+ settled predictions (kept on mainnet). */
  earlyTester?: boolean;
};

/** The badges a wallet has earned. */
export function badgesFor(stats: StatsInput): Array<{ id: string; label: string; detail: string }> {
  const list: Array<{ id: string; label: string; detail: string }> = [];
  if (stats.earlyTester) list.push({ id: "early-tester", label: "Early Tester", detail: "Tested Asset Oracle before mainnet: 5+ settled predictions" });
  if (stats.predictions >= 1) list.push({ id: "first", label: "First call", detail: "Made a first prediction" });
  if (stats.predictions >= 10) list.push({ id: "regular", label: "Regular", detail: "10 predictions" });
  if (stats.predictions >= 50) list.push({ id: "veteran", label: "Veteran", detail: "50 predictions" });
  if (stats.bestStreak >= 3) list.push({ id: "hot", label: "Hot streak", detail: `${stats.bestStreak} wins in a row` });
  if (stats.underdogWins >= 1) list.push({ id: "underdog", label: "Underdog", detail: "Won against a crowd of 70% or more" });
  if (stats.settled >= 10 && stats.wins / stats.settled >= 0.6) list.push({ id: "sharp", label: "Sharp", detail: "Right 60%+ of the time over 10+ results" });
  if (stats.bestCategoryWins >= 5) list.push({ id: "ace", label: "Category ace", detail: "5+ wins in one category" });
  if (stats.practicePicks >= 10 && stats.predictions >= 1) list.push({ id: "graduate", label: "Practice graduate", detail: "Practised, then predicted for real" });
  return list;
}

/** Whether the crowd's YES share moved enough since the last alert to tell people who follow the market. */
export function oddsMoved(previous: number | null, now: number, points = ODDS_ALERT_POINTS): boolean {
  return previous !== null && Math.abs(now - previous) >= points;
}

/** Comment text: trimmed, single spaces, no links (to keep scams out), at most 280 characters. Returns null when not allowed. */
export function cleanComment(raw: unknown): { text: string } | { error: string } {
  if (typeof raw !== "string") return { error: "Write a comment first." };
  const text = raw.replace(/\s+/g, " ").trim();
  if (text.length < 2) return { error: "Write a comment first." };
  if (text.length > COMMENT_MAX_LENGTH) return { error: `Keep it under ${COMMENT_MAX_LENGTH} characters.` };
  if (/(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|io|xyz|org|net|app|me|ly|gg|co)\b|t\.me\/)/i.test(text)) return { error: "Links aren't allowed in comments." };
  return { text };
}

/** Telegram HTML: escape what Telegram treats as markup. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export type PostMarket = { id: string; question: string; yesPercent: number; people: number; closesAt: string };
export type RecapMarket = { id: string; question: string; outcome: number; favourite: "YES" | "NO" | null };

const NUMBERS = ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣", "🔟"];
const DIVIDER = "━━━━━━━━━━━━━━━━━━";
const HASHTAGS = "#AssetOracle #PredictionMarkets #Africa";

/** "testnet.assetoracleapp.xyz/markets/12": short enough to read, still a working link when copied to X. */
function shortLink(siteUrl: string, path: string): string {
  return `${siteUrl.replace(/^https?:\/\//, "").replace(/\/$/, "")}${path}`;
}

/** "18:00" in Lagos time. */
function lagosTime(iso: string): string {
  const date = new Date(Date.parse(iso) + 3_600_000);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(11, 16);
}

/**
 * The morning "big questions" post for the social team: a title, then one block per market (question, crowd,
 * closing time, link) separated by blank lines, and hashtags, so it can be copied straight to X or a channel.
 */
export function morningPostText(markets: readonly PostMarket[], siteUrl: string, dateLabel: string): string | null {
  if (!markets.length) return null;
  const blocks = markets.slice(0, NUMBERS.length).map((market, index) => [
    `${NUMBERS[index]} <b>${escapeHtml(market.question)}</b>`,
    `     📊 Crowd: ${Math.round(market.yesPercent)}% YES · ${100 - Math.round(market.yesPercent)}% NO`,
    `     👥 ${market.people} ${market.people === 1 ? "predictor" : "predictors"}${lagosTime(market.closesAt) ? ` · ⏰ closes ${lagosTime(market.closesAt)} (Lagos)` : ""}`,
    `     👉 ${shortLink(siteUrl, `/markets/${market.id}`)}`,
  ].join("\n"));
  return [
    "🔮 <b>TODAY'S BIG QUESTIONS</b>",
    `📅 ${escapeHtml(dateLabel)}`,
    DIVIDER,
    "",
    blocks.join("\n\n"),
    "",
    DIVIDER,
    "What's your call? Predict now on Asset Oracle.",
    HASHTAGS,
  ].join("\n");
}

/** Market of the day, for the social group (owner, 6 Dec 2026: never to the admin group). */
export function marketOfTheDayPostText(market: { question: string; reason: string; marketId: string | null }, siteUrl: string, dateLabel: string): string {
  return [
    "⭐ <b>MARKET OF THE DAY</b>",
    `📅 ${escapeHtml(dateLabel)}`,
    DIVIDER,
    "",
    `<b>${escapeHtml(market.question)}</b>`,
    `     ✨ ${escapeHtml(market.reason)}`,
    `     👉 ${shortLink(siteUrl, market.marketId ? `/markets/${market.marketId}` : "/markets")}`,
    "",
    DIVIDER,
    "What's your call? Predict now on Asset Oracle.",
    HASHTAGS,
  ].join("\n");
}

/** The evening recap post: the crowd's score for the day, then each result in its own block. */
export function recapPostText(markets: readonly RecapMarket[], siteUrl: string, dateLabel: string): string | null {
  if (!markets.length) return null;
  const scored = markets.filter((market) => market.favourite && (market.outcome === 1 || market.outcome === 2));
  const right = scored.filter((market) => (market.favourite === "YES") === (market.outcome === 1)).length;
  const blocks = markets.slice(0, 8).map((market, index) => {
    const result = market.outcome === 1 ? "YES" : market.outcome === 2 ? "NO" : "Refunded";
    const crowd = !market.favourite || (market.outcome !== 1 && market.outcome !== 2)
      ? ""
      : (market.favourite === "YES") === (market.outcome === 1) ? " · ✅ crowd was right" : " · ❌ crowd was wrong";
    return [`${NUMBERS[index]} <b>${escapeHtml(market.question)}</b>`, `     🏁 Result: <b>${result}</b>${crowd}`].join("\n");
  });
  return [
    "📊 <b>TODAY'S RESULTS</b>",
    `📅 ${escapeHtml(dateLabel)}`,
    ...(scored.length ? [`🎯 The crowd was right on <b>${right} of ${scored.length}</b>`] : []),
    DIVIDER,
    "",
    blocks.join("\n\n"),
    "",
    DIVIDER,
    `🔍 Every result, vote and proof: ${shortLink(siteUrl, "/markets/track-record")}`,
    HASHTAGS,
  ].join("\n");
}

/** The weekly competition winners post. */
export function winnersPostText(weekKey: string, winners: ReadonlyArray<{ wallet: string; wins: number; settled: number }>, prizes: string | null, siteUrl: string): string | null {
  if (!winners.length) return null;
  const medals = ["🥇", "🥈", "🥉"];
  const lines = winners.slice(0, 3).map((winner, index) => `${medals[index]} <code>${winner.wallet.slice(0, 6)}…${winner.wallet.slice(-4)}</code> · ${winner.wins} of ${winner.settled} right`);
  return [
    "🏆 <b>WEEKLY PREDICTION COMPETITION</b>",
    `📅 Week of ${escapeHtml(weekKey)}`,
    DIVIDER,
    "",
    ...lines,
    ...(prizes ? ["", `🎁 Prizes: ${escapeHtml(prizes)}`] : []),
    "",
    DIVIDER,
    `📈 Top predictors: ${shortLink(siteUrl, "/referrals/predictors")}`,
    HASHTAGS,
  ].join("\n");
}
