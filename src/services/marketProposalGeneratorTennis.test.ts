import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { LONG_SPORTS_CHALLENGE_PERIOD_SECONDS, challengePeriodSecondsFor, isSportsSource } from "./publicationVerification.js";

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

const fileTemplates = () => JSON.parse(readFileSync("config/market-generation-templates.json", "utf8")) as Array<Record<string, unknown>>;

test("the repository's templates parse, including the three tennis templates", () => {
  const templates = generator.parseGenerationTemplates(readFileSync("config/market-generation-templates.json", "utf8"));
  const tennis = templates.filter((template) => template.sourceId === "livetennisapi");
  assert.deepEqual(tennis.map((template) => template.id).sort(), ["tennis-deciding-set", "tennis-match-winner", "tennis-total-games"]);
  for (const template of tennis) assert.equal(template.sport, "tennis");
});

test("tennis timing: close 60 minutes before the scheduled start, read 240 minutes after, resolve at 255", () => {
  const winner = generator.normalizeFixtureSettings({}, "home_win", "livetennisapi");
  assert.equal(winner.closeMinutesBeforeKickoff, 60);
  assert.equal(winner.observeMinutesAfterKickoff, 240);
  assert.equal(winner.resolveMinutesAfterKickoff, 255);
  assert.equal(winner.lookaheadHours, 48);
  assert.equal(winner.maxPerDay, 8);
  assert.equal(generator.normalizeFixtureSettings({}, "total_games", "livetennisapi").maxPerDay, 4);
  assert.ok(winner.resolveMinutesAfterKickoff + winner.closeMinutesBeforeKickoff <= generator.LONG_SPORTS_MAX_RESOLUTION_DELAY_MINUTES);
});

test("format_line is only for tennis total games, and the line must be in the question", () => {
  const games = fileTemplates().find((template) => template.id === "tennis-total-games")!;
  const winner = fileTemplates().find((template) => template.id === "tennis-match-winner")!;
  assert.throws(() => generator.parseGenerationTemplates(JSON.stringify([{ ...winner, targetMode: "format_line", targetValue: undefined }])), /format_line/);
  assert.throws(() => generator.parseGenerationTemplates(JSON.stringify([{ ...games, question: "Will {{homeTeam}} and {{awayTeam}} play a lot of games?" }])), /targetValue|line/);
  assert.throws(() => generator.parseGenerationTemplates(JSON.stringify([{ ...games, sport: "football" }])), /sport/);
});

test("tennis markets wait 1 hour after the vote", () => {
  assert.equal(isSportsSource("livetennisapi"), true);
  assert.equal(challengePeriodSecondsFor("livetennisapi"), 3600);
  assert.ok(LONG_SPORTS_CHALLENGE_PERIOD_SECONDS > 3600);
});
