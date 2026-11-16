import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";
import { marketProposalSchema } from "./marketValidation.js";

let parseGenerationTemplates: typeof import("./marketProposalGenerator.js").parseGenerationTemplates;
let normalizeFixtureSettings: typeof import("./marketProposalGenerator.js").normalizeFixtureSettings;
const originalDatabaseUrl = process.env.DATABASE_URL;

before(async () => {
  // The generator imports the database module, but these parser tests never connect to it.
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  ({ parseGenerationTemplates, normalizeFixtureSettings } = await import("./marketProposalGenerator.js"));
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

const closesAt = new Date(Date.now() + 24 * 3_600_000).toISOString();
const resolvesAt = new Date(Date.now() + 24 * 3_600_000 + 150 * 60_000).toISOString();

function nbaProposal(metric: string, query: Record<string, unknown>, comparison = "EQUALS", targetValue = 1) {
  return {
    question: "Will the Lakers beat the Celtics?",
    description: "Resolve using the final score of the game, overtime included.",
    category: "Sports",
    sport: "basketball",
    closesAt,
    resolvesAt,
    resolutionRule: {
      sourceId: "api-nba", metric, comparison, targetValue,
      observationTime: new Date(Date.now() + 24 * 3_600_000 + 140 * 60_000).toISOString(),
      description: "Read the final score from the configured NBA source.",
      query,
    },
  };
}

test("Sports markets accept NBA game results and require a game ID", () => {
  for (const metric of ["home_win", "away_win"]) {
    assert.equal(marketProposalSchema.safeParse(nbaProposal(metric, { matchId: 9001 })).success, true, metric);
  }
  assert.equal(marketProposalSchema.safeParse(nbaProposal("total_points", { matchId: 9001 }, "ABOVE", 224.5)).success, true);
  assert.equal(marketProposalSchema.safeParse(nbaProposal("home_win", {})).success, false);
  assert.equal(marketProposalSchema.safeParse(nbaProposal("draw", { matchId: 9001 })).success, false);
});

test("NBA markets keep team names and trusted logo links", () => {
  const query = {
    matchId: 9001, homeTeam: "Lakers", awayTeam: "Celtics", competition: "NBA",
    homeCrest: "https://upload.wikimedia.org/wikipedia/commons/8/8f/Boston_Celtics.svg",
    awayCrest: "https://media.api-sports.io/basketball/teams/133.png",
  };
  assert.equal(marketProposalSchema.safeParse(nbaProposal("home_win", query)).success, true);
  assert.equal(marketProposalSchema.safeParse(nbaProposal("home_win", { ...query, awayCrest: "https://evil.example/x.png" })).success, false);
  assert.equal(marketProposalSchema.safeParse(nbaProposal("home_win", { ...query, homeCrest: "http://media.api-sports.io/x.png" })).success, false);
});

const nbaTemplate = {
  id: "nba-game-winner",
  category: "Sports",
  sport: "basketball",
  question: "Will the {{homeTeam}} beat the {{awayTeam}}? ({{competition}}, overtime included)",
  description: "Resolve using API-Sports' record of {{homeTeam}} against {{awayTeam}} ({{competition}}, tip-off {{kickoff}}). The final score, overtime included, decides the winner.",
  sourceId: "api-nba",
  metric: "home_win",
  comparison: "EQUALS",
  targetValue: 1,
  query: {},
  closeAfterMinutes: 600,
  resolveAfterMinutes: 745,
  fixtures: {},
};

test("NBA game templates parse with timing that leaves validators their window", () => {
  const parsed = parseGenerationTemplates(JSON.stringify([nbaTemplate]));
  assert.equal(parsed.length, 1);
  const settings = normalizeFixtureSettings(parsed[0].fixtures!, "home_win", "api-nba");
  assert.equal(settings.closeMinutesBeforeKickoff, 5);
  assert.equal(settings.observeMinutesAfterKickoff, 140);
  assert.equal(settings.resolveMinutesAfterKickoff, 145);
  assert.equal(settings.maxPerDay, 8);
  assert.equal(settings.minBigClubs, 0);
  assert.equal(settings.lookaheadHours, 48);
  const points = normalizeFixtureSettings({}, "total_points", "api-nba");
  assert.equal(points.maxPerDay, 4);
  assert.equal(points.minBigClubs, 1);
});

test("NBA game templates cover total points and reject football settings or a wrong sport", () => {
  const total = { ...nbaTemplate, id: "nba-total-points", metric: "total_points", comparison: "ABOVE", targetValue: 224.5,
    question: "Will {{homeTeam}} and {{awayTeam}} score more than 224.5 points together? (overtime included)" };
  assert.equal(parseGenerationTemplates(JSON.stringify([nbaTemplate, total])).length, 2);
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...nbaTemplate, fixtures: { competitions: ["PL"] } }])), /omit competitions/i);
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...nbaTemplate, sport: "football" }])), /sport/i);
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...nbaTemplate, metric: "draw" }])), /metric/i);
  assert.throws(() => parseGenerationTemplates(JSON.stringify([{ ...nbaTemplate, fixtures: { resolveMinutesAfterKickoff: 160 } }])), /within 150 minutes/i);
});

test("football templates still need a competition list", () => {
  const football = {
    ...nbaTemplate, id: "football-match-winner", sport: "football", sourceId: "football-data",
    question: "Will {{homeTeam}} beat {{awayTeam}} in regular time? ({{competition}})",
    fixtures: {},
  };
  assert.throws(() => parseGenerationTemplates(JSON.stringify([football])), /at least one competition/i);
});
