import { strict as assert } from "node:assert";
import test from "node:test";
process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/test";
const { captureConsole, formatLogLine, redactSecrets } = await import("./generatorRunLog.js");
const { describeListing, leagueNames } = await import("./highlightly.js");
const { similarProtocolSlugs } = await import("./rwaDataProviders.js");

test("the run log never stores a secret from the environment or a key in a web address", () => {
  const env = { HIGHLIGHTLY_API_KEY: "hl-secret-123456", DATABASE_URL: "postgres://user:pw@host/db", NETWORK: "testnet", SHORT_KEY: "abc" };
  const text = "Calling with hl-secret-123456 at postgres://user:pw@host/db on testnet; https://api.example.com/x?api_key=zzz999&date=1 and https://x.io/a?apikey=qq&token=tt";
  const redacted = redactSecrets(text, env);
  assert.equal(redacted.includes("hl-secret-123456"), false);
  assert.equal(redacted.includes("postgres://user:pw"), false);
  assert.ok(redacted.includes("testnet"), "a value that isn't a secret stays");
  assert.ok(redacted.includes("api_key=[hidden]&date=1"));
  assert.ok(redacted.includes("apikey=[hidden]&token=[hidden]"));
});

test("console output is copied into the run log and still printed", () => {
  const capture = captureConsole();
  try {
    console.log("hello", { a: 1 });
    console.error(new Error("boom"));
  } finally {
    capture.stop();
  }
  assert.equal(capture.lines.length, 2);
  assert.match(capture.lines[0], /info hello \{"a":1\}$/);
  assert.match(capture.lines[1], /error boom$/);
  assert.match(formatLogLine("warn", ["x"], new Date("2026-12-23T07:00:05Z")), /^07:00:05 warn x$/);
});

test("Highlightly answers are summarised so a league-name or status mismatch shows in the log", () => {
  const answer = { data: [{ id: 1, league: { id: 9, name: "National Hockey League" }, state: { description: "Scheduled" }, date: "2026-12-24T00:00:00Z" }], plan: {} };
  const line = describeListing(answer);
  assert.match(line, /^1 items listed;/);
  assert.match(line, /National Hockey League/);
  assert.match(line, /Scheduled/);
  assert.match(describeListing({ data: [] }), /^0 items listed;/);
  assert.equal(leagueNames({ data: [{ name: "FA Cup", country: { code: "GB" } }] }), "FA Cup [GB]");
  assert.equal(leagueNames([]), "none");
});

test("a protocol DeFiLlama doesn't list names its close matches", () => {
  const list = [{ slug: "ondo-finance", tvl: 0 }, { slug: "ondo-usdy", tvl: 500 }, { slug: "maker", tvl: 1 }];
  assert.equal(similarProtocolSlugs(list, "ondo-yield-assets"), "ondo-finance (0), ondo-usdy (500)");
  assert.equal(similarProtocolSlugs(list, "nothing-here"), "none");
});

test("the FA Cup is found under England's codes or name when searched without a country", async () => {
  const { HIGHLIGHTLY_SOCCER_COMPETITIONS, pickLeagueId } = await import("./highlightly.js");
  const faCup = HIGHLIGHTLY_SOCCER_COMPETITIONS.find((item) => item.key === "fa-cup")!;
  assert.equal(pickLeagueId({ data: [{ id: 7, name: "FA Cup", country: { code: "GB-ENG", name: "England" } }] }, faCup), 7);
  assert.equal(pickLeagueId({ data: [{ id: 8, name: "FA Cup", country: { name: "England" } }] }, faCup), 8);
  assert.equal(pickLeagueId({ data: [{ id: 9, name: "FA Cup", country: { code: "NG", name: "Nigeria" } }] }, faCup), null);
});

test("Open-Meteo's daily limit lasts until the next 00:00 UTC", async () => {
  const { nextUtcMidnight } = await import("./regionalProviders.js");
  assert.equal(new Date(nextUtcMidnight(Date.parse("2026-12-24T06:30:00Z"))).toISOString(), "2026-12-25T00:00:00.000Z");
  assert.equal(new Date(nextUtcMidnight(Date.parse("2026-12-31T23:59:00Z"))).toISOString(), "2027-01-01T00:00:00.000Z");
});
