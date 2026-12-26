/**
 * Match card market catalogue (owner, 26 Dec 2026): every market the owner picked for each sport, built as the yes/no
 * questions the Match Cards contract takes, and settled from ONE result read per game.
 *
 * Owner's pick: every market the free providers' data can settle, except ones that need a second read per game (NBA
 * player points, rebounds and assists; UFC method and round; cricket top batter). A market whose data may be missing
 * from a provider's answer settles to `null` (no value) and the validators decide it by hand, as for markets today.
 *
 * How rows become questions:
 * - A row with two answers (Over / Under, GG / NG, Yes / No) is ONE question: the first answer is YES, the second NO.
 * - A row with three or more answers (Win, HT / FT, Correct score) is one question per answer, in one exclusive group
 *   when the answers can't both be true, so the contract refuses a slip that backs two of them.
 * - A row with lines (Over / Under 1.5, 2.5, 3.5) repeats that for each line.
 * Settlement gives YES, NO or INVALID for each question (INVALID: the market is void, as a draw in Draw no bet).
 */

export type QuestionOutcome = "YES" | "NO" | "INVALID";
export type CardSport = "football" | "highlightly-soccer" | "nba" | "ncaab" | "nfl" | "nhl" | "tennis" | "rugby" | "cricket" | "ufc" | "f1";

/** One answer of a row: its button label and how it settles from a game's facts (null: no value yet; "void": INVALID). */
type Answer<F> = { label: string; test: (facts: F) => boolean | "void" | null };
type RowSpec<F> = {
  key: string;
  tab: string;
  title: string;
  lines?: number[];
  /** Answers that can never both be true share a group (multi-answer rows only). Default true. */
  exclusive?: boolean;
  answers: (line: number) => Answer<F>[];
};

export type CardQuestion = { key: string; text: string; rules: string; group: number };
export type CardAnswer = { label: string; questionIndex: number; yes: boolean };
export type CardRow = { key: string; tab: string; title: string; line: number | null; answers: CardAnswer[] };
export type CardLayout = { sport: CardSport; tabs: string[]; rows: CardRow[]; questions: CardQuestion[] };

export const MAX_CARD_QUESTIONS = 128;

// ------------------------------------------------------------------ shared helpers

type Pair = [number, number];
const sum = (pair: Pair) => pair[0] + pair[1];
const lineText = (line: number) => (line > 0 ? `+${line}` : String(line));
const over = (value: number | null, line: number) => (value === null ? null : value > line);
const result3 = (pair: Pair | null, which: 0 | 1 | 2) => {
  if (!pair) return null;
  const [h, a] = pair;
  return which === 0 ? h > a : which === 1 ? h === a : a > h;
};
/** A two-way winner where a tie voids the question. */
const winner2 = (pair: Pair | null) => (!pair ? null : pair[0] === pair[1] ? "void" as const : pair[0] > pair[1]);
const add = (a: Pair, b: Pair): Pair => [a[0] + b[0], a[1] + b[1]];
const minus = (a: Pair, b: Pair): Pair => [a[0] - b[0], a[1] - b[1]];
const yesNo = <F>(test: (facts: F) => boolean | "void" | null): Answer<F>[] => [
  { label: "Yes", test },
  { label: "No", test: (f) => { const v = test(f); return v === null || v === "void" ? v : !v; } },
];
const overUnder = <F>(value: (facts: F) => number | null) => (line: number): Answer<F>[] => [
  { label: "Over", test: (f) => over(value(f), line) },
  { label: "Under", test: (f) => { const v = over(value(f), line); return v === null ? null : !v; } },
];
const oddEven = <F>(total: (facts: F) => number | null): Answer<F>[] => [
  { label: "Odd", test: (f) => { const t = total(f); return t === null ? null : t % 2 === 1; } },
  { label: "Even", test: (f) => { const t = total(f); return t === null ? null : t % 2 === 0; } },
];
const bands = <F>(margin: (facts: F) => number | null, list: Array<[string, number, number]>): Answer<F>[] =>
  list.map(([label, low, high]) => ({ label, test: (f) => { const m = margin(f); return m === null ? null : m >= low && m <= high; } }));

// ------------------------------------------------------------------ football

/** Football facts: regular-time score, half-time score, and how the match ended (extra time, penalties). */
export type FootballFacts = { ft: Pair | null; ht: Pair | null; extraTime: boolean | null; penalties: boolean | null };

function footballRows(home: string, away: string, knockout: boolean, withExtraTime: boolean): RowSpec<FootballFacts>[] {
  const ft = (f: FootballFacts) => f.ft;
  const sh = (f: FootballFacts) => (f.ft && f.ht ? minus(f.ft, f.ht) : null);
  const goals = (f: FootballFacts) => (f.ft ? sum(f.ft) : null);
  const win3 = (pair: (f: FootballFacts) => Pair | null): Answer<FootballFacts>[] => [
    { label: home, test: (f) => result3(pair(f), 0) },
    { label: "Draw", test: (f) => result3(pair(f), 1) },
    { label: away, test: (f) => result3(pair(f), 2) },
  ];
  const score = (h: number, a: number): Answer<FootballFacts> => ({ label: `${h}-${a}`, test: (f) => (f.ft ? f.ft[0] === h && f.ft[1] === a : null) });
  const listed: Pair[] = [[1, 0], [2, 0], [2, 1], [1, 1], [0, 0], [0, 1], [1, 2]];
  const htft = (["H", "D", "A"] as const).flatMap((first) => (["H", "D", "A"] as const).map((second) => {
    const code = (x: "H" | "D" | "A") => (x === "H" ? home : x === "A" ? away : "Draw");
    const which = (x: "H" | "D" | "A") => (x === "H" ? 0 : x === "D" ? 1 : 2) as 0 | 1 | 2;
    return {
      label: `${code(first)} / ${code(second)}`,
      test: (f: FootballFacts) => (f.ft && f.ht ? Boolean(result3(f.ht, which(first))) && Boolean(result3(f.ft, which(second))) : null),
    };
  }));
  const rows: RowSpec<FootballFacts>[] = [
    { key: "win", tab: "Main", title: "Win", answers: () => win3(ft) },
    { key: "gg", tab: "Main", title: "GG / NG", answers: () => [
      { label: "GG", test: (f) => (f.ft ? f.ft[0] > 0 && f.ft[1] > 0 : null) },
      { label: "NG", test: (f) => (f.ft ? !(f.ft[0] > 0 && f.ft[1] > 0) : null) },
    ] },
    { key: "ou", tab: "Main", title: "Over / Under goals", lines: [0.5, 1.5, 2.5, 3.5, 4.5, 5.5], answers: overUnder(goals) },
    { key: "home_ou", tab: "Goals", title: `${home} goals`, lines: [0.5, 1.5, 2.5], answers: overUnder((f) => (f.ft ? f.ft[0] : null)) },
    { key: "away_ou", tab: "Goals", title: `${away} goals`, lines: [0.5, 1.5, 2.5], answers: overUnder((f) => (f.ft ? f.ft[1] : null)) },
    { key: "odd_even", tab: "Goals", title: "Odd / Even goals", answers: () => oddEven(goals) },
    { key: "correct_score", tab: "Goals", title: "Correct score", answers: () => [
      ...listed.map(([h, a]) => score(h, a)),
      { label: "Other", test: (f) => (f.ft ? !listed.some(([h, a]) => f.ft![0] === h && f.ft![1] === a) : null) },
    ] },
    { key: "ht", tab: "Halves", title: "Half-time result", answers: () => win3((f) => f.ht) },
    { key: "ht_ou", tab: "Halves", title: "Half-time over / under", lines: [0.5, 1.5], answers: overUnder((f) => (f.ht ? sum(f.ht) : null)) },
    { key: "sh", tab: "Halves", title: "Second-half result", answers: () => win3(sh) },
    { key: "sh_ou", tab: "Halves", title: "Second-half over / under", lines: [0.5, 1.5], answers: overUnder((f) => { const s = sh(f); return s ? sum(s) : null; }) },
    { key: "htft", tab: "Halves", title: "HT / FT", answers: () => htft },
    { key: "high_half", tab: "Halves", title: "Highest scoring half", answers: () => {
      const halves = (f: FootballFacts) => { const s = sh(f); return f.ht && s ? [sum(f.ht), sum(s)] as Pair : null; };
      return [
        { label: "1st", test: (f) => { const h = halves(f); return h ? h[0] > h[1] : null; } },
        { label: "2nd", test: (f) => { const h = halves(f); return h ? h[1] > h[0] : null; } },
        { label: "Equal", test: (f) => { const h = halves(f); return h ? h[0] === h[1] : null; } },
      ];
    } },
    { key: "both_halves", tab: "Halves", title: "Goals in both halves", answers: () => yesNo((f) => { const s = sh(f); return f.ht && s ? sum(f.ht) > 0 && sum(s) > 0 : null; }) },
    { key: "home_both_halves", tab: "Halves", title: `${home} scores in both halves`, answers: () => yesNo((f) => { const s = sh(f); return f.ht && s ? f.ht[0] > 0 && s[0] > 0 : null; }) },
    { key: "away_both_halves", tab: "Halves", title: `${away} scores in both halves`, answers: () => yesNo((f) => { const s = sh(f); return f.ht && s ? f.ht[1] > 0 && s[1] > 0 : null; }) },
    { key: "handicap", tab: "Handicap", title: `Handicap (${home})`, lines: [-2, -1, 1, 2], answers: (line) => win3((f) => (f.ft ? [f.ft[0] + line, f.ft[1]] as Pair : null)) },
    { key: "dnb", tab: "Handicap", title: "Draw no bet", answers: () => [
      { label: home, test: (f) => winner2(f.ft) },
      { label: away, test: (f) => { const w = winner2(f.ft); return w === null || w === "void" ? w : !w; } },
    ] },
    { key: "double_chance", tab: "Handicap", title: "Double chance", exclusive: false, answers: () => [
      { label: `${home} or draw`, test: (f) => (f.ft ? f.ft[0] >= f.ft[1] : null) },
      { label: "Either team wins", test: (f) => (f.ft ? f.ft[0] !== f.ft[1] : null) },
      { label: `${away} or draw`, test: (f) => (f.ft ? f.ft[1] >= f.ft[0] : null) },
    ] },
    { key: "home_clean_sheet", tab: "Specials", title: `${home} clean sheet`, answers: () => yesNo((f) => (f.ft ? f.ft[1] === 0 : null)) },
    { key: "away_clean_sheet", tab: "Specials", title: `${away} clean sheet`, answers: () => yesNo((f) => (f.ft ? f.ft[0] === 0 : null)) },
    { key: "win_to_nil", tab: "Specials", title: "Win to nil", answers: () => [
      { label: home, test: (f) => (f.ft ? f.ft[0] > 0 && f.ft[1] === 0 : null) },
      { label: away, test: (f) => (f.ft ? f.ft[1] > 0 && f.ft[0] === 0 : null) },
      { label: "No", test: (f) => (f.ft ? !((f.ft[0] > 0 && f.ft[1] === 0) || (f.ft[1] > 0 && f.ft[0] === 0)) : null) },
    ] },
    { key: "margin", tab: "Specials", title: "Winning margin", answers: () => bands((f) => (f.ft ? f.ft[0] - f.ft[1] : null), [
      [`${home} by 1`, 1, 1], [`${home} by 2`, 2, 2], [`${home} by 3+`, 3, 99], ["Draw", 0, 0], [`${away} by 1`, -1, -1], [`${away} by 2+`, -99, -2],
    ]) },
  ];
  if (knockout && withExtraTime) {
    rows.push(
      { key: "extra_time", tab: "Specials", title: "Extra time", answers: () => yesNo((f) => f.extraTime) },
      { key: "penalties", tab: "Specials", title: "Penalties", answers: () => yesNo((f) => f.penalties) },
    );
  }
  return rows;
}

// ------------------------------------------------------------------ basketball, American football, hockey, rugby

/** Team-sport facts: final score (overtime included) and each period's score in order (quarters, halves or periods). */
export type TeamFacts = { final: Pair | null; periods: Pair[] | null; regulationPeriods: number };

const periodPair = (f: TeamFacts, index: number) => (f.periods && f.periods.length > index ? f.periods[index]! : null);
const firstHalf = (f: TeamFacts) => {
  if (!f.periods) return null;
  if (f.regulationPeriods === 2) return periodPair(f, 0);
  const q1 = periodPair(f, 0), q2 = periodPair(f, 1);
  return q1 && q2 ? add(q1, q2) : null;
};
const overtime = (f: TeamFacts) => (f.periods ? f.periods.length > f.regulationPeriods : null);

function two(home: string, away: string, value: (f: TeamFacts) => boolean | "void" | null): Answer<TeamFacts>[] {
  return [
    { label: home, test: value },
    { label: away, test: (f) => { const v = value(f); return v === null || v === "void" ? v : !v; } },
  ];
}
function three(home: string, away: string, tie: string, pair: (f: TeamFacts) => Pair | null): Answer<TeamFacts>[] {
  return [
    { label: home, test: (f) => result3(pair(f), 0) },
    { label: tie, test: (f) => result3(pair(f), 1) },
    { label: away, test: (f) => result3(pair(f), 2) },
  ];
}
const spread = (home: string, away: string) => (line: number) => two(home, away, (f) => (f.final ? f.final[0] + line > f.final[1] : null));
const total = (f: TeamFacts) => (f.final ? sum(f.final) : null);
const homePoints = (f: TeamFacts) => (f.final ? f.final[0] : null);
const awayPoints = (f: TeamFacts) => (f.final ? f.final[1] : null);
const absMargin = (f: TeamFacts) => (f.final ? Math.abs(f.final[0] - f.final[1]) : null);

/** Lines for each sport's totals and handicaps (owner can change them here; .5 lines so no market pushes). */
export const CARD_LINES = {
  nba: { spread: [-7.5, -4.5, 4.5, 7.5], total: [215.5, 220.5, 225.5, 230.5], team: [105.5, 110.5, 115.5], half: [105.5, 110.5, 115.5], halfSpread: [-3.5, 3.5], quarter: [50.5, 55.5, 60.5] },
  ncaab: { spread: [-5.5, 5.5], total: [140.5, 145.5, 150.5], team: [70.5, 75.5] },
  nfl: { spread: [-6.5, -3.5, 3.5, 6.5], total: [44.5, 47.5, 50.5], team: [20.5, 24.5], half: [21.5, 24.5] },
  nhl: { spread: [-1.5, 1.5], total: [5.5, 6.5], team: [2.5, 3.5] },
  rugby: { spread: [-7.5, 7.5], total: [45.5, 50.5], team: [20.5, 24.5, 28.5], half: [20.5, 24.5] },
};

function nbaRows(home: string, away: string): RowSpec<TeamFacts>[] {
  const L = CARD_LINES.nba;
  const rows: RowSpec<TeamFacts>[] = [
    { key: "win", tab: "Main", title: "Win", answers: () => two(home, away, (f) => winner2(f.final)) },
    { key: "spread", tab: "Main", title: `Handicap (${home})`, lines: L.spread, answers: spread(home, away) },
    { key: "total", tab: "Main", title: "Total points", lines: L.total, answers: overUnder(total) },
    { key: "home_total", tab: "Teams", title: `${home} points`, lines: L.team, answers: overUnder(homePoints) },
    { key: "away_total", tab: "Teams", title: `${away} points`, lines: L.team, answers: overUnder(awayPoints) },
    { key: "odd_even", tab: "Teams", title: "Odd / Even points", answers: () => oddEven(total) },
    { key: "margin", tab: "Teams", title: "Winning margin", answers: () => bands(absMargin, [["1-5", 1, 5], ["6-10", 6, 10], ["11-15", 11, 15], ["16+", 16, 999]]) },
    { key: "h1_win", tab: "Halves", title: "1st half winner", answers: () => two(home, away, (f) => winner2(firstHalf(f))) },
    { key: "h1_spread", tab: "Halves", title: `1st half handicap (${home})`, lines: L.halfSpread, answers: (line) => two(home, away, (f) => { const h = firstHalf(f); return h ? h[0] + line > h[1] : null; }) },
    { key: "h1_total", tab: "Halves", title: "1st half total", lines: L.half, answers: overUnder((f) => { const h = firstHalf(f); return h ? sum(h) : null; }) },
    { key: "overtime", tab: "Halves", title: "Overtime", answers: () => yesNo(overtime) },
  ];
  for (let q = 0; q < 4; q++) {
    rows.push(
      { key: `q${q + 1}_win`, tab: "Quarters", title: `Q${q + 1} winner`, answers: () => three(home, away, "Tie", (f) => periodPair(f, q)) },
      { key: `q${q + 1}_total`, tab: "Quarters", title: `Q${q + 1} total`, lines: L.quarter, answers: overUnder((f) => { const p = periodPair(f, q); return p ? sum(p) : null; }) },
    );
  }
  rows.push({ key: "high_quarter", tab: "Quarters", title: "Highest scoring quarter", answers: () => [0, 1, 2, 3].map((q) => ({
    label: `Q${q + 1}`,
    test: (f: TeamFacts) => {
      if (!f.periods || f.periods.length < 4) return null;
      const totals = f.periods.slice(0, 4).map(sum);
      const top = Math.max(...totals);
      if (totals.filter((t) => t === top).length > 1) return "void" as const;
      return totals[q] === top;
    },
  })) });
  return rows;
}

function ncaabRows(home: string, away: string): RowSpec<TeamFacts>[] {
  const L = CARD_LINES.ncaab;
  return [
    { key: "win", tab: "Main", title: "Win", answers: () => two(home, away, (f) => winner2(f.final)) },
    { key: "spread", tab: "Main", title: `Handicap (${home})`, lines: L.spread, answers: spread(home, away) },
    { key: "total", tab: "Main", title: "Total points", lines: L.total, answers: overUnder(total) },
    { key: "home_total", tab: "Teams", title: `${home} points`, lines: L.team, answers: overUnder(homePoints) },
    { key: "away_total", tab: "Teams", title: `${away} points`, lines: L.team, answers: overUnder(awayPoints) },
  ];
}

function nflRows(home: string, away: string): RowSpec<TeamFacts>[] {
  const L = CARD_LINES.nfl;
  const ft = (f: TeamFacts) => f.final;
  const htft = (["H", "T", "A"] as const).flatMap((first) => (["H", "A"] as const).map((second) => {
    const name = (x: "H" | "T" | "A") => (x === "H" ? home : x === "A" ? away : "Tie");
    const which = (x: "H" | "T" | "A") => (x === "H" ? 0 : x === "T" ? 1 : 2) as 0 | 1 | 2;
    return { label: `${name(first)} / ${name(second)}`, test: (f: TeamFacts) => {
      const h = firstHalf(f);
      return h && f.final ? Boolean(result3(h, which(first))) && Boolean(result3(f.final, which(second))) : null;
    } };
  }));
  const rows: RowSpec<TeamFacts>[] = [
    { key: "win", tab: "Main", title: "Win", answers: () => two(home, away, (f) => winner2(ft(f))) },
    { key: "spread", tab: "Main", title: `Handicap (${home})`, lines: L.spread, answers: spread(home, away) },
    { key: "total", tab: "Main", title: "Total points", lines: L.total, answers: overUnder(total) },
    { key: "home_total", tab: "Teams", title: `${home} points`, lines: L.team, answers: overUnder(homePoints) },
    { key: "away_total", tab: "Teams", title: `${away} points`, lines: L.team, answers: overUnder(awayPoints) },
    { key: "odd_even", tab: "Teams", title: "Odd / Even points", answers: () => oddEven(total) },
    { key: "margin", tab: "Teams", title: "Winning margin", answers: () => bands(absMargin, [["1-6", 1, 6], ["7-12", 7, 12], ["13+", 13, 999]]) },
    { key: "ht", tab: "Halves", title: "Half-time result", answers: () => three(home, away, "Tie", firstHalf) },
    { key: "ht_total", tab: "Halves", title: "Half-time total", lines: L.half, answers: overUnder((f) => { const h = firstHalf(f); return h ? sum(h) : null; }) },
    { key: "htft", tab: "Halves", title: "HT / FT", answers: () => htft },
    { key: "overtime", tab: "Halves", title: "Overtime", answers: () => yesNo(overtime) },
  ];
  for (let q = 0; q < 4; q++) rows.push({ key: `q${q + 1}_win`, tab: "Quarters", title: `Q${q + 1} winner`, answers: () => three(home, away, "Tie", (f) => periodPair(f, q)) });
  return rows;
}

function nhlRows(home: string, away: string): RowSpec<TeamFacts>[] {
  const L = CARD_LINES.nhl;
  const rows: RowSpec<TeamFacts>[] = [
    { key: "win", tab: "Main", title: "Win (incl. overtime)", answers: () => two(home, away, (f) => winner2(f.final)) },
    { key: "puck_line", tab: "Main", title: `Puck line (${home})`, lines: L.spread, answers: spread(home, away) },
    { key: "total", tab: "Main", title: "Total goals", lines: L.total, answers: overUnder(total) },
    { key: "home_total", tab: "More", title: `${home} goals`, lines: L.team, answers: overUnder(homePoints) },
    { key: "away_total", tab: "More", title: `${away} goals`, lines: L.team, answers: overUnder(awayPoints) },
    { key: "overtime", tab: "More", title: "Overtime", answers: () => yesNo(overtime) },
  ];
  for (let p = 0; p < 3; p++) rows.push({ key: `p${p + 1}_win`, tab: "More", title: `Period ${p + 1} result`, answers: () => three(home, away, "Tie", (f) => periodPair(f, p)) });
  return rows;
}

function rugbyRows(home: string, away: string): RowSpec<TeamFacts>[] {
  const L = CARD_LINES.rugby;
  const htft = (["H", "D", "A"] as const).flatMap((first) => (["H", "A"] as const).map((second) => {
    const name = (x: "H" | "D" | "A") => (x === "H" ? home : x === "A" ? away : "Draw");
    const which = (x: "H" | "D" | "A") => (x === "H" ? 0 : x === "D" ? 1 : 2) as 0 | 1 | 2;
    return { label: `${name(first)} / ${name(second)}`, test: (f: TeamFacts) => {
      const h = periodPair(f, 0);
      return h && f.final ? Boolean(result3(h, which(first))) && Boolean(result3(f.final, which(second))) : null;
    } };
  }));
  return [
    { key: "win", tab: "Main", title: "Win", answers: () => three(home, away, "Draw", (f) => f.final) },
    { key: "spread", tab: "Main", title: `Handicap (${home})`, lines: L.spread, answers: spread(home, away) },
    { key: "total", tab: "Main", title: "Total points", lines: L.total, answers: overUnder(total) },
    { key: "home_total", tab: "More", title: `${home} points`, lines: L.team, answers: overUnder(homePoints) },
    { key: "away_total", tab: "More", title: `${away} points`, lines: L.team, answers: overUnder(awayPoints) },
    { key: "margin", tab: "More", title: "Winning margin", answers: () => bands(absMargin, [["1-7", 1, 7], ["8-14", 8, 14], ["15+", 15, 999]]) },
    { key: "ht", tab: "More", title: "Half-time result", answers: () => three(home, away, "Draw", (f) => periodPair(f, 0)) },
    { key: "ht_total", tab: "More", title: "Half-time total", lines: L.half, answers: overUnder((f) => { const h = periodPair(f, 0); return h ? sum(h) : null; }) },
    { key: "htft", tab: "More", title: "HT / FT", answers: () => htft },
    { key: "odd_even", tab: "More", title: "Odd / Even points", answers: () => oddEven(total) },
  ];
}

// ------------------------------------------------------------------ tennis

/** Tennis facts: the winner (1 or 2), whether the match finished in full, the format and each set's games. */
export type TennisFacts = { winner: 1 | 2 | null; completed: boolean; bestOf: 3 | 5; sets: Pair[] | null };

function tennisRows(p1: string, p2: string, bestOf: 3 | 5): RowSpec<TennisFacts>[] {
  const full = (f: TennisFacts) => (f.completed && f.sets ? f.sets : null);
  const setsWon = (f: TennisFacts): Pair | null => {
    const s = full(f);
    return s ? s.reduce<Pair>((acc, [a, b]) => [acc[0] + (a > b ? 1 : 0), acc[1] + (b > a ? 1 : 0)], [0, 0]) : null;
  };
  const games = (f: TennisFacts) => { const s = full(f); return s ? s.reduce((t, set) => t + sum(set), 0) : null; };
  const scores: Pair[] = bestOf === 3 ? [[2, 0], [2, 1], [1, 2], [0, 2]] : [[3, 0], [3, 1], [3, 2], [2, 3], [1, 3], [0, 3]];
  const counts = bestOf === 3 ? [2, 3] : [3, 4, 5];
  const gamesLines = bestOf === 3 ? [21.5, 22.5, 23.5] : [36.5, 38.5, 40.5];
  return [
    { key: "winner", tab: "Main", title: "Match winner", answers: () => [
      { label: p1, test: (f) => (f.winner == null ? null : f.winner === 1) },
      { label: p2, test: (f) => (f.winner == null ? null : f.winner === 2) },
    ] },
    { key: "total_games", tab: "Main", title: "Total games", lines: gamesLines, answers: overUnder(games) },
    { key: "set_betting", tab: "Main", title: "Set betting", answers: () => scores.map(([a, b]) => ({
      label: `${a}-${b}`, test: (f: TennisFacts) => { const w = setsWon(f); return w ? w[0] === a && w[1] === b : null; },
    })) },
    { key: "first_set", tab: "Sets", title: "First set winner", answers: () => [
      { label: p1, test: (f) => { const s = full(f); return s && s[0] ? s[0][0] > s[0][1] : null; } },
      { label: p2, test: (f) => { const s = full(f); return s && s[0] ? s[0][1] > s[0][0] : null; } },
    ] },
    { key: "total_sets", tab: "Sets", title: "Total sets", answers: () => counts.map((n) => ({
      label: String(n), test: (f: TennisFacts) => { const s = full(f); return s ? s.length === n : null; },
    })) },
    { key: "deciding_set", tab: "Sets", title: "Deciding set", answers: () => yesNo((f) => { const s = full(f); return s ? s.length === bestOf : null; }) },
    { key: "games_handicap", tab: "Sets", title: `Games handicap (${p1})`, lines: [-3.5, 3.5], answers: (line) => [
      { label: p1, test: (f) => { const s = full(f); if (!s) return null; const [a, b] = s.reduce<Pair>((t, x) => add(t, x), [0, 0]); return a + line > b; } },
      { label: p2, test: (f) => { const s = full(f); if (!s) return null; const [a, b] = s.reduce<Pair>((t, x) => add(t, x), [0, 0]); return a + line < b; } },
    ] },
    { key: "tie_break", tab: "Sets", title: "Tie-break in match", answers: () => yesNo((f) => { const s = full(f); return s ? s.some(([a, b]) => (a === 7 && b === 6) || (a === 6 && b === 7)) : null; }) },
  ];
}

// ------------------------------------------------------------------ cricket, UFC, Formula 1

/** Cricket facts: winner side (1 home, -1 away, 0 tie or no result), each side's main-innings runs, total wickets, toss. */
export type CricketFacts = { winnerSide: 1 | -1 | 0 | null; homeRuns: number | null; awayRuns: number | null; wickets: number | null; tossWinner: 1 | 2 | null };

function cricketRows(home: string, away: string, runsLine: number): RowSpec<CricketFacts>[] {
  const lines = [runsLine - 10, runsLine, runsLine + 10];
  return [
    { key: "winner", tab: "Main", title: "Match winner", answers: () => [
      { label: home, test: (f) => (f.winnerSide == null ? null : f.winnerSide === 0 ? "void" : f.winnerSide === 1) },
      { label: away, test: (f) => (f.winnerSide == null ? null : f.winnerSide === 0 ? "void" : f.winnerSide === -1) },
    ] },
    { key: "home_runs", tab: "Main", title: `${home} runs`, lines, answers: overUnder((f) => f.homeRuns) },
    { key: "wickets", tab: "Main", title: "Total wickets", lines: [11.5, 13.5], answers: overUnder((f) => f.wickets) },
    { key: "away_runs", tab: "More", title: `${away} runs`, lines, answers: overUnder((f) => f.awayRuns) },
    { key: "toss", tab: "More", title: "Toss winner", answers: () => [
      { label: home, test: (f) => (f.tossWinner == null ? null : f.tossWinner === 1) },
      { label: away, test: (f) => (f.tossWinner == null ? null : f.tossWinner === 2) },
    ] },
  ];
}

/** UFC facts: for each fight on the card, 1 when the first fighter won, -1 the second, 0 a draw or no contest. */
export type UfcFacts = { winners: Array<1 | -1 | 0 | null> };
export type UfcFight = { first: string; second: string };

function ufcRows(fights: UfcFight[]): RowSpec<UfcFacts>[] {
  return fights.map((fight, i) => ({
    key: `fight${i + 1}`,
    tab: "Winners",
    title: `${fight.first} v ${fight.second}`,
    answers: () => [
      { label: fight.first, test: (f: UfcFacts) => { const w = f.winners?.[i] ?? null; return w === null ? null : w === 0 ? "void" as const : w === 1; } },
      { label: fight.second, test: (f: UfcFacts) => { const w = f.winners?.[i] ?? null; return w === null ? null : w === 0 ? "void" as const : w === -1; } },
    ],
  }));
}

/** Formula 1 facts: each car's classified place (null: not classified), grid slot, fastest-lap rank and team. */
export type F1Facts = { rows: Array<{ driverId: string; constructorId: string; place: number | null; grid: number | null; fastestRank: number | null }> | null };
export type F1Entry = { driverId: string; name: string; constructorId: string; constructorName: string };

function f1Rows(drivers: F1Entry[], constructorPairs: Array<[F1Entry, F1Entry]>, teammatePairs: Array<[F1Entry, F1Entry]>): RowSpec<F1Facts>[] {
  const row = (f: F1Facts, id: string) => (f.rows ? f.rows.find((r) => r.driverId === id) ?? null : null);
  const top = drivers.slice(0, 10);
  const field = (test: (r: NonNullable<F1Facts["rows"]>[number]) => boolean) => (f: F1Facts) => {
    if (!f.rows) return null;
    const hit = f.rows.find(test);
    return hit ? !top.some((d) => d.driverId === hit.driverId) : false;
  };
  const pickOne = (key: string, title: string, tab: string, test: (r: NonNullable<F1Facts["rows"]>[number]) => boolean): RowSpec<F1Facts> => ({
    key, tab, title, answers: () => [
      ...top.map((d) => ({ label: d.name, test: (f: F1Facts) => (f.rows ? Boolean(row(f, d.driverId) && test(row(f, d.driverId)!)) : null) })),
      { label: "Field", test: field(test) },
    ],
  });
  const each = (key: string, title: string, tab: string, test: (place: number | null) => boolean): RowSpec<F1Facts> => ({
    key, tab, title, exclusive: false, answers: () => top.map((d) => ({ label: d.name, test: (f: F1Facts) => (f.rows ? test(row(f, d.driverId)?.place ?? null) : null) })),
  });
  const best = (f: F1Facts, constructorId: string) => {
    if (!f.rows) return null;
    const places = f.rows.filter((r) => r.constructorId === constructorId && r.place !== null).map((r) => r.place!);
    return places.length ? Math.min(...places) : Infinity;
  };
  const ahead = (a: number | null, b: number | null) => (a === null || b === null ? null : a === b ? "void" as const : a < b);
  return [
    pickOne("winner", "Race winner", "Race", (r) => r.place === 1),
    each("podium", "Podium", "Race", (p) => p !== null && p <= 3),
    each("top6", "Top 6", "Race", (p) => p !== null && p <= 6),
    each("points", "Points finish (top 10)", "Race", (p) => p !== null && p <= 10),
    ...teammatePairs.map(([a, b], i): RowSpec<F1Facts> => ({ key: `h2h${i + 1}`, tab: "Head to head", title: `${a.name} v ${b.name}`, answers: () => [
      { label: a.name, test: (f) => ahead(f.rows ? (row(f, a.driverId)?.place ?? Infinity) : null, f.rows ? (row(f, b.driverId)?.place ?? Infinity) : null) },
      { label: b.name, test: (f) => { const v = ahead(f.rows ? (row(f, a.driverId)?.place ?? Infinity) : null, f.rows ? (row(f, b.driverId)?.place ?? Infinity) : null); return v === null || v === "void" ? v : !v; } },
    ] })),
    ...constructorPairs.map(([a, b], i): RowSpec<F1Facts> => ({ key: `team_h2h${i + 1}`, tab: "Head to head", title: `${a.constructorName} v ${b.constructorName}`, answers: () => [
      { label: a.constructorName, test: (f) => ahead(best(f, a.constructorId), best(f, b.constructorId)) },
      { label: b.constructorName, test: (f) => { const v = ahead(best(f, a.constructorId), best(f, b.constructorId)); return v === null || v === "void" ? v : !v; } },
    ] })),
    pickOne("pole", "Pole position (starts from pole)", "Specials", (r) => r.grid === 1),
    pickOne("fastest_lap", "Fastest lap", "Specials", (r) => r.fastestRank === 1),
    { key: "finishers", tab: "Specials", title: "Classified finishers", lines: [15.5, 17.5], answers: overUnder((f) => (f.rows ? f.rows.filter((r) => r.place !== null).length : null)) },
  ];
}

// ------------------------------------------------------------------ building a card

/** What the site shows on the outside of a card (crests from the provider, competition name). Not used to settle. */
export type CardLook = { homeCrest?: string | null; awayCrest?: string | null; competition?: string | null };

export type CardEvent =
  | ({ sport: "football" | "highlightly-soccer"; home: string; away: string; knockout?: boolean; source: string } & CardLook)
  | ({ sport: "nba" | "ncaab" | "nfl" | "nhl" | "rugby"; home: string; away: string; source: string } & CardLook)
  | { sport: "tennis"; home: string; away: string; bestOf: 3 | 5; source: string }
  | { sport: "cricket"; home: string; away: string; runsLine: number; source: string }
  | { sport: "ufc"; eventName: string; fights: UfcFight[]; source: string }
  | { sport: "f1"; eventName: string; drivers: F1Entry[]; constructorPairs: Array<[F1Entry, F1Entry]>; teammatePairs: Array<[F1Entry, F1Entry]>; source: string };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRow = RowSpec<any>;

function rowsFor(event: CardEvent): AnyRow[] {
  switch (event.sport) {
    case "football": return footballRows(event.home, event.away, Boolean(event.knockout), true);
    case "highlightly-soccer": return footballRows(event.home, event.away, false, false);
    case "nba": return nbaRows(event.home, event.away);
    case "ncaab": return ncaabRows(event.home, event.away);
    case "nfl": return nflRows(event.home, event.away);
    case "nhl": return nhlRows(event.home, event.away);
    case "rugby": return rugbyRows(event.home, event.away);
    case "tennis": return tennisRows(event.home, event.away, event.bestOf);
    case "cricket": return cricketRows(event.home, event.away, event.runsLine);
    case "ufc": return ufcRows(event.fights);
    case "f1": return f1Rows(event.drivers, event.constructorPairs, event.teammatePairs);
  }
}

const eventName = (event: CardEvent) => ("eventName" in event ? event.eventName : `${event.home} v ${event.away}`);

function rulesFor(event: CardEvent, title: string, answer: string, binary: boolean): string {
  const scope = event.sport === "football" || event.sport === "highlightly-soccer"
    ? "Regular time only (90 minutes plus stoppage time), except the Extra time and Penalties markets."
    : event.sport === "nhl" || event.sport === "nba" || event.sport === "ncaab" || event.sport === "nfl"
      ? "Overtime counts unless the market names a quarter, half or period."
      : "The official final result counts.";
  const answerPart = binary
    ? `YES means "${answer}". NO means the other answer.`
    : `YES if the answer is "${answer}", otherwise NO.`;
  return `${eventName(event)}, ${title}. ${answerPart} ${scope} Void (INVALID) if the event is cancelled, abandoned or not finished, or if this market's rules say it is void. Source: ${event.source}.`;
}

/** Pure: a card's tabs, rows and the yes/no questions to put on the contract, in order (at most 128). */
export function buildCard(event: CardEvent): CardLayout {
  const rows: CardRow[] = [];
  const questions: CardQuestion[] = [];
  const tabs: string[] = [];
  let group = 0;
  for (const spec of rowsFor(event)) {
    if (!tabs.includes(spec.tab)) tabs.push(spec.tab);
    for (const line of spec.lines ?? [Number.NaN]) {
      const hasLine = !Number.isNaN(line);
      const answers = spec.answers(hasLine ? line : 0);
      const title = hasLine ? `${spec.title} ${spec.lines!.some((l) => l < 0) ? lineText(line) : line}` : spec.title;
      const rowKey = hasLine ? `${spec.key}:${line}` : spec.key;
      if (answers.length === 2) {
        const index = questions.length;
        questions.push({ key: rowKey, text: `${eventName(event)}: ${title}, ${answers[0]!.label}?`, rules: rulesFor(event, title, answers[0]!.label, true), group: 0 });
        rows.push({ key: rowKey, tab: spec.tab, title, line: hasLine ? line : null, answers: [
          { label: answers[0]!.label, questionIndex: index, yes: true },
          { label: answers[1]!.label, questionIndex: index, yes: false },
        ] });
      } else {
        const rowGroup = spec.exclusive === false ? 0 : ++group;
        const cardAnswers: CardAnswer[] = answers.map((answer, i) => {
          const index = questions.length;
          questions.push({ key: `${rowKey}#${i}`, text: `${eventName(event)}: ${title}, ${answer.label}?`, rules: rulesFor(event, title, answer.label, false), group: rowGroup });
          return { label: answer.label, questionIndex: index, yes: true };
        });
        rows.push({ key: rowKey, tab: spec.tab, title, line: hasLine ? line : null, answers: cardAnswers });
      }
    }
  }
  if (questions.length > MAX_CARD_QUESTIONS) throw new Error(`${event.sport} card has ${questions.length} questions; the contract takes ${MAX_CARD_QUESTIONS}.`);
  if (group > 255) throw new Error("Too many answer groups for one card.");
  return { sport: event.sport, tabs, rows, questions };
}

/**
 * Pure: settle every question of a card from the game's facts. A null entry means no value yet (or the data is missing),
 * so the validators decide that question by hand.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function settleCard(event: CardEvent, facts: any): Array<QuestionOutcome | null> {
  const outcomes: Array<QuestionOutcome | null> = [];
  if (facts === null || facts === undefined) return buildCard(event).questions.map(() => null);
  const toOutcome = (value: boolean | "void" | null): QuestionOutcome | null => (value === null ? null : value === "void" ? "INVALID" : value ? "YES" : "NO");
  for (const spec of rowsFor(event)) {
    for (const line of spec.lines ?? [Number.NaN]) {
      const answers = spec.answers(Number.isNaN(line) ? 0 : line);
      if (answers.length === 2) outcomes.push(toOutcome(answers[0]!.test(facts)));
      else for (const answer of answers) outcomes.push(toOutcome(answer.test(facts)));
    }
  }
  return outcomes;
}

// ------------------------------------------------------------------ facts from each provider's one read

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
const intPair = (value: unknown): Pair | null => {
  const r = asRecord(value);
  if (!r) return null;
  const h = r.home, a = r.away;
  return typeof h === "number" && typeof a === "number" && Number.isInteger(h) && Number.isInteger(a) && h >= 0 && a >= 0 ? [h, a] : null;
};
const scoreText = (value: unknown): Pair | null => {
  if (typeof value !== "string") return null;
  const found = /^\s*(\d{1,3})\s*-\s*(\d{1,3})\s*$/.exec(value);
  return found ? [Number(found[1]), Number(found[2])] : null;
};

/** football-data.org match: regular-time and half-time scores, extra time and penalties. Null until FINISHED. */
export function footballDataFacts(raw: unknown): FootballFacts | null {
  const root = asRecord(raw);
  const match = asRecord(root?.match) ?? root;
  if (!match || match.status !== "FINISHED") return null;
  const score = asRecord(match.score);
  const duration = typeof score?.duration === "string" ? score.duration : null;
  const regular = intPair(score?.regularTime) ?? (duration === "REGULAR" ? intPair(score?.fullTime) : null);
  return {
    ft: regular,
    ht: intPair(score?.halfTime),
    extraTime: duration === null ? null : duration !== "REGULAR",
    penalties: duration === null ? null : duration === "PENALTY_SHOOTOUT",
  };
}

/** Highlightly soccer match: halves from firstPeriod and secondPeriod; full time is their sum. Null until Finished. */
export function highlightlySoccerFacts(raw: unknown): FootballFacts | null {
  const root = asRecord(raw);
  const match = asRecord(Array.isArray(root?.data) ? (root!.data as unknown[])[0] : root?.data) ?? (Array.isArray(raw) ? asRecord(raw[0]) : root);
  const state = asRecord(match?.state);
  if (String(state?.description ?? "").trim() !== "Finished") return null;
  const score = asRecord(state?.score);
  const first = scoreText(score?.firstPeriod), second = scoreText(score?.secondPeriod);
  return { ft: first && second ? add(first, second) : null, ht: first, extraTime: null, penalties: null };
}

/** Highlightly basketball or hockey game: final score and each period. Null until Finished. */
export function highlightlyTeamFacts(raw: unknown, regulationPeriods: number): TeamFacts | null {
  const root = asRecord(raw);
  const game = asRecord(Array.isArray(root?.data) ? (root!.data as unknown[])[0] : root?.data) ?? (Array.isArray(raw) ? asRecord(raw[0]) : root);
  const state = asRecord(game?.state);
  if (String(state?.description ?? "").trim() !== "Finished") return null;
  const score = asRecord(state?.score);
  const homeList = score?.homeTeam, awayList = score?.awayTeam;
  if (Array.isArray(homeList) && Array.isArray(awayList) && homeList.length === awayList.length && homeList.length > 0) {
    const home = homeList.map(Number), away = awayList.map(Number);
    if ([...home, ...away].some((v) => !Number.isInteger(v) || v < 0)) return null;
    const periods = home.map((v, i) => [v, away[i]!] as Pair);
    return { final: periods.reduce((t, p) => add(t, p), [0, 0] as Pair), periods, regulationPeriods };
  }
  const final = scoreText(score?.current);
  const named = [score?.firstPeriod, score?.secondPeriod, score?.thirdPeriod, score?.overtime, score?.penalties].map(scoreText);
  const periods: Pair[] = [];
  for (const p of named) if (p) periods.push(p);
  return { final, periods: periods.length >= regulationPeriods ? periods : null, regulationPeriods };
}

/** API-Sports American football game: quarters and overtime. Null until finished (FT or AOT). */
export function apiSportsNflFacts(raw: unknown): TeamFacts | null {
  const root = asRecord(raw);
  const item = asRecord(Array.isArray(root?.response) ? (root!.response as unknown[])[0] : null) ?? root;
  const status = asRecord(asRecord(item?.game)?.status)?.short;
  if (status !== "FT" && status !== "AOT") return null;
  const scores = asRecord(item?.scores);
  const side = (key: "home" | "away") => asRecord(scores?.[key]);
  const num = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
  const h = side("home"), a = side("away");
  const final: Pair | null = num(h?.total) !== null && num(a?.total) !== null ? [num(h?.total)!, num(a?.total)!] : null;
  const periods: Pair[] = [];
  for (const key of ["quarter_1", "quarter_2", "quarter_3", "quarter_4"]) {
    const ph = num(h?.[key]), pa = num(a?.[key]);
    if (ph === null || pa === null) return { final, periods: null, regulationPeriods: 4 };
    periods.push([ph, pa]);
  }
  const oh = num(h?.overtime), oa = num(a?.overtime);
  if (oh !== null && oa !== null && (oh > 0 || oa > 0 || status === "AOT")) periods.push([oh, oa]);
  return { final, periods, regulationPeriods: 4 };
}

/** API-Sports rugby game: final score and first half. Null until finished. */
export function apiSportsRugbyFacts(raw: unknown): TeamFacts | null {
  const root = asRecord(raw);
  const game = asRecord(Array.isArray(root?.response) ? (root!.response as unknown[])[0] : null) ?? root;
  const status = asRecord(game?.status)?.short;
  if (status !== "FT" && status !== "AET") return null;
  const scores = asRecord(game?.scores);
  const num = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
  const final: Pair | null = num(scores?.home) !== null && num(scores?.away) !== null ? [num(scores?.home)!, num(scores?.away)!] : null;
  const first = intPair(asRecord(game?.periods)?.first);
  const second = intPair(asRecord(game?.periods)?.second);
  return { final, periods: first ? (second ? [first, second] : [first]) : null, regulationPeriods: 2 };
}

/** Live Tennis API match: winner, format and games per set. Null until the match has ended. */
export function tennisFacts(raw: unknown): TennisFacts | null {
  const root = asRecord(raw);
  const match = asRecord(Array.isArray(root?.data) ? (root!.data as unknown[])[0] : null) ?? root;
  if (!match) return null;
  const winner = match.winner === 1 || match.winner === 2 ? match.winner : null;
  if (winner === null) return null;
  const bestOf = match.format === "BO5" ? 5 : 3;
  const score = asRecord(match.score);
  const games = Array.isArray(score?.games) ? score!.games as unknown[] : null;
  const list = (v: unknown) => (Array.isArray(v) && v.every((n) => Number.isInteger(n) && (n as number) >= 0) ? v as number[] : null);
  const p1 = list(games?.[0]), p2 = list(games?.[1]);
  const sets = p1 && p2 && p1.length === p2.length && p1.length > 0 ? p1.map((g, i) => [g, p2[i]!] as Pair) : null;
  const completed = String(match.end ?? match.status ?? "").toUpperCase() !== "RETIRED";
  return { winner, completed, bestOf, sets };
}

/** CricketData.org match_info: winner, both sides' main-innings runs, wickets and the toss. Null until ended. */
export function cricketFacts(raw: unknown): CricketFacts | null {
  const root = asRecord(raw);
  const match = asRecord(root?.data) ?? root;
  if (!match || match.matchEnded !== true) return null;
  const teams = Array.isArray(match.teams) ? match.teams.map((t) => String(t).trim().toLowerCase()) : [];
  if (teams.length !== 2) return null;
  const [home, away] = teams as [string, string];
  const winnerName = typeof match.matchWinner === "string" ? match.matchWinner.trim().toLowerCase() : "";
  const winnerSide = winnerName === home ? 1 : winnerName === away ? -1
    : /no result|abandoned|tied|\btie\b|draw/i.test(String(match.status ?? "")) ? 0 : null;
  const innings = Array.isArray(match.score) ? match.score.map(asRecord).filter((x): x is Record<string, unknown> => x !== null) : [];
  const main = innings.filter((i) => !/super/i.test(String(i.inning ?? "")));
  const runsOf = (team: string) => {
    const own = main.find((i) => String(i.inning ?? "").trim().toLowerCase().startsWith(team));
    return own && typeof own.r === "number" && Number.isInteger(own.r) && own.r >= 0 ? own.r : null;
  };
  const wickets = main.length && main.every((i) => typeof i.w === "number" && Number.isInteger(i.w)) ? main.reduce((t, i) => t + (i.w as number), 0) : null;
  const toss = typeof match.tossWinner === "string" ? match.tossWinner.trim().toLowerCase() : "";
  return { winnerSide, homeRuns: runsOf(home), awayRuns: runsOf(away), wickets, tossWinner: toss === home ? 1 : toss === away ? 2 : null };
}

/** API-Sports MMA fights (one read for the card's date): each listed fight's winner, in the card's order. */
export function ufcFacts(raw: unknown, fightIds: number[]): UfcFacts {
  const root = asRecord(raw);
  const list = Array.isArray(root?.response) ? root!.response as unknown[] : [];
  const winners = fightIds.map((id): 1 | -1 | 0 | null => {
    const fight = list.map(asRecord).find((f) => f?.id === id);
    if (!fight || asRecord(fight.status)?.short !== "FT") return null;
    const first = asRecord(asRecord(fight.fighters)?.first), second = asRecord(asRecord(fight.fighters)?.second);
    if (first?.winner === true && second?.winner !== true) return 1;
    if (second?.winner === true && first?.winner !== true) return -1;
    if (first?.winner === false && second?.winner === false) return 0;
    return null;
  });
  return { winners };
}

/** Jolpica race results: every car's classified place, grid slot, fastest-lap rank and team. Null until published. */
export function f1Facts(raw: unknown): F1Facts {
  const races = asRecord(asRecord(asRecord(raw)?.MRData)?.RaceTable)?.Races;
  const race = Array.isArray(races) && races.length === 1 ? asRecord(races[0]) : null;
  const results = race?.Results;
  if (!Array.isArray(results) || results.length < 10) return { rows: null };
  return {
    rows: results.map(asRecord).filter((r): r is Record<string, unknown> => r !== null).map((r) => {
      const place = /^\d+$/.test(String(r.positionText ?? "")) ? Number(r.positionText) : null;
      const grid = Number(r.grid);
      const rank = Number(asRecord(r.FastestLap)?.rank);
      return {
        driverId: String(asRecord(r.Driver)?.driverId ?? ""),
        constructorId: String(asRecord(r.Constructor)?.constructorId ?? ""),
        place,
        grid: Number.isInteger(grid) && grid > 0 ? grid : null,
        fastestRank: Number.isInteger(rank) && rank > 0 ? rank : null,
      };
    }),
  };
}
