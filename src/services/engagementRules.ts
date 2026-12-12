/**
 * Milestone 5 (engagement): the pure rules, kept apart from the database so they can be tested.
 */

export const PRACTICE_START = 1_000;
export const PRACTICE_RESET_BELOW = 100;
export const PRACTICE_MAX_PICK = 500;
export const COMMENT_MAX_LENGTH = 280;
export const ODDS_ALERT_POINTS = 10;
export const LEADERBOARD_MIN_SETTLED = 3;

/**
 * Deep audit D3: the weekly competition is ranked by win rate, not by number of wins, so two wallets betting opposite
 * sides of many markets (about 50% each) can't buy their way past a real predictor. A wallet needs at least this many
 * settled predictions in the week to be ranked; COMPETITION_MIN_SETTLED changes it (3 to 1000).
 */
export const COMPETITION_MIN_SETTLED = 10;
export function competitionMinSettled(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.COMPETITION_MIN_SETTLED);
  return Number.isInteger(value) && value >= 3 && value <= 1000 ? value : COMPETITION_MIN_SETTLED;
}

export type CompetitionScore = { wallet: string; wins: number; settled: number };
export type CompetitionRow = CompetitionScore & { rank: number; winRate: number };

/** Pure: the competition's order. Best win rate first, then more wins, then more settled, then wallet (stable). */
export function rankCompetition(scores: ReadonlyArray<CompetitionScore>, minimumSettled: number): CompetitionRow[] {
  return scores
    .filter((score) => score.settled >= minimumSettled)
    .map((score) => ({ ...score, rate: score.wins / score.settled }))
    .sort((a, b) => b.rate - a.rate || b.wins - a.wins || b.settled - a.settled || a.wallet.localeCompare(b.wallet))
    .map(({ rate, ...score }, index) => ({ rank: index + 1, ...score, winRate: Math.round(rate * 1000) / 10 }));
}

export type SidePick = { wallet: string; marketId: string; side: "YES" | "NO" };
export type OppositeFlag = { other: string; opposite: number; shared: number };

/**
 * Pure: wallets that keep taking the other side of one of the given wallets (deep audit D3). A pair is flagged when
 * they share at least `minShared` markets and took opposite sides on at least `minShare` of them. It is a flag for
 * the owner to look at, not proof: two honest players can disagree often.
 */
export function oppositeSideFlags(
  picks: ReadonlyArray<SidePick>,
  wallets: ReadonlyArray<string>,
  options: { minShared?: number; minShare?: number } = {},
): Map<string, OppositeFlag[]> {
  const minShared = options.minShared ?? 5;
  const minShare = options.minShare ?? 0.8;
  const byMarket = new Map<string, Map<string, "YES" | "NO">>();
  for (const pick of picks) {
    const market = byMarket.get(pick.marketId) ?? new Map<string, "YES" | "NO">();
    market.set(pick.wallet, pick.side);
    byMarket.set(pick.marketId, market);
  }
  const flags = new Map<string, OppositeFlag[]>();
  for (const wallet of wallets) {
    const counts = new Map<string, { opposite: number; shared: number }>();
    for (const market of byMarket.values()) {
      const mine = market.get(wallet);
      if (!mine) continue;
      for (const [other, side] of market) {
        if (other === wallet) continue;
        const entry = counts.get(other) ?? { opposite: 0, shared: 0 };
        entry.shared += 1;
        if (side !== mine) entry.opposite += 1;
        counts.set(other, entry);
      }
    }
    const found = [...counts.entries()]
      .filter(([, count]) => count.shared >= minShared && count.opposite / count.shared >= minShare)
      .map(([other, count]) => ({ other, ...count }))
      .sort((a, b) => b.opposite - a.opposite || a.other.localeCompare(b.other))
      .slice(0, 3);
    if (found.length) flags.set(wallet, found);
  }
  return flags;
}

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

/** Deep audit D3: the owner's Monday review of last week's top 10, posted to the admin group before any prize. */
export function competitionReviewText(
  weekKey: string,
  rows: ReadonlyArray<CompetitionRow & { flags: ReadonlyArray<OppositeFlag> }>,
  minimumSettled: number,
  prizes: string | null,
): string | null {
  if (!rows.length) return null;
  const short = (wallet: string) => `${wallet.slice(0, 6)}…${wallet.slice(-4)}`;
  const lines = rows.map((row) => {
    const flags = row.flags.map((flag) => `\n   ⚠️ took the other side of <code>${short(flag.other)}</code> on ${flag.opposite} of ${flag.shared} shared markets`).join("");
    return `${row.rank}. <code>${short(row.wallet)}</code> · ${row.winRate}% (${row.wins} of ${row.settled})${flags}`;
  });
  const flagged = rows.filter((row) => row.flags.length).length;
  return [
    "🏆 <b>WEEKLY COMPETITION: CHECK BEFORE PAYING</b>",
    `📅 Week of ${escapeHtml(weekKey)} · ranked by win rate, at least ${minimumSettled} settled predictions`,
    DIVIDER,
    "",
    ...lines,
    ...(prizes ? ["", `🎁 Prizes: ${escapeHtml(prizes)}`] : []),
    "",
    flagged ? `⚠️ ${flagged} of these wallets often took the opposite side of another wallet. That can be one person with two wallets.` : "No wallet here kept taking the opposite side of another.",
    "Owner: approve the winners in Admin → Competition before paying. Nothing goes to the social group until you approve.",
  ].join("\n");
}
