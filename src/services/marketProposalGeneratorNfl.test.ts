import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import {
  LONG_SPORTS_CHALLENGE_PERIOD_SECONDS,
  SPORTS_CHALLENGE_PERIOD_SECONDS,
  challengePeriodSecondsFor,
  isAcceptedChallengePeriod,
  isSportsSource,
} from "./publicationVerification.js";

let generator: typeof import("./marketProposalGenerator.js");
const originalDatabaseUrl = process.env.DATABASE_URL;

before(async () => {
  // The generator imports the database module, but these tests never connect to it.
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  generator = await import("./marketProposalGenerator.js");
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

test("the repository's templates parse, including the four NFL templates (owner, 16 Dec 2026)", () => {
  const templates = generator.parseGenerationTemplates(readFileSync("config/market-generation-templates.json", "utf8"));
  const nfl = templates.filter((template) => template.sourceId === "api-american-football");
  assert.deepEqual(nfl.map((template) => template.id).sort(), ["nfl-home-points", "nfl-home-win", "nfl-ht-leader", "nfl-total-points"]);
  for (const template of nfl) assert.equal(template.sport, "american-football");
});

test("NFL timing: close 5 minutes before kickoff, read 220 minutes after, resolve at 235", () => {
  const winner = generator.normalizeFixtureSettings({}, "home_win", "api-american-football");
  assert.equal(winner.closeMinutesBeforeKickoff, 5);
  assert.equal(winner.observeMinutesAfterKickoff, 220);
  assert.equal(winner.resolveMinutesAfterKickoff, 235);
  assert.equal(winner.maxPerDay, 16);
  assert.equal(generator.normalizeFixtureSettings({}, "total_points", "api-american-football").maxPerDay, 6);
  assert.ok(winner.resolveMinutesAfterKickoff + winner.closeMinutesBeforeKickoff <= generator.NFL_MAX_RESOLUTION_DELAY_MINUTES);
});

test("an NFL template with the wrong sport or competitions is refused", () => {
  const base = JSON.parse(readFileSync("config/market-generation-templates.json", "utf8"))
    .find((template: { id: string }) => template.id === "nfl-home-win");
  assert.throws(() => generator.parseGenerationTemplates(JSON.stringify([{ ...base, sport: "basketball" }])), /sport/);
  assert.throws(() => generator.parseGenerationTemplates(JSON.stringify([{ ...base, fixtures: { ...base.fixtures, competitions: ["PL"] } }])), /competitions/);
});

test("NFL and other sports markets wait 1 hour after the vote", () => {
  assert.equal(isSportsSource("api-american-football"), true);
  // New markets wait 1 hour after the validators' result; the longer periods stay accepted for older markets.
  assert.equal(challengePeriodSecondsFor("api-american-football"), 3600);
  assert.equal(challengePeriodSecondsFor("api-nba"), 3600);
  assert.equal(isAcceptedChallengePeriod(SPORTS_CHALLENGE_PERIOD_SECONDS, null), true);
  assert.equal(isAcceptedChallengePeriod(LONG_SPORTS_CHALLENGE_PERIOD_SECONDS, null), true);
});

test("an NFL market closing in the afternoon still waits only 1 hour after the vote", () => {
  const close = Date.parse("2026-12-06T15:30:00Z") / 1000;
  assert.equal(challengePeriodSecondsFor("api-american-football", close), 3600);
  assert.equal(isAcceptedChallengePeriod(3600, close), true);
});
