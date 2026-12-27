import { test } from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { cardFromCandidate, pickCards } = await import("./matchCardGenerator.js");
const { matchCardSettings, maxLiveCards, pickedIndexes, rowStatusFor } = await import("./matchCardKeeper.js");

const proposal = (closesAt: string, competition = "Premier League") => ({
  closesAt, resolutionRule: { sourceId: "football-data", query: { matchId: 1, homeTeam: "Fulham", awayTeam: "Brighton Hove", competition } },
});

test("a card is built from a game the market generator found", () => {
  const card = cardFromCandidate("football-data", "560708", proposal("2026-12-26T14:50:00.000Z"))!;
  assert.equal(card.title, "Fulham v Brighton Hove (Premier League)");
  assert.equal(card.lockTime.toISOString(), "2026-12-26T14:50:00.000Z");
  assert.equal(card.resolveAfter.toISOString(), "2026-12-26T17:15:00.000Z");
  assert.equal(card.layout.rows.some((r) => r.key === "extra_time"), false);
  const cup = cardFromCandidate("football-data", "9", proposal("2026-12-26T14:50:00.000Z", "FA Cup"))!;
  assert.equal(cup.layout.rows.some((r) => r.key === "penalties"), true);
  assert.equal(cardFromCandidate("api-nba", "9", proposal("2026-12-26T14:50:00.000Z")), null, "NBA cards come from Highlightly");
  assert.equal(cardFromCandidate("football-data", "x", proposal("2026-12-26T14:50:00.000Z")), null);
});

test("new cards are spread across sports, soonest first, with time to play", () => {
  const now = Date.parse("2026-12-26T08:00:00Z");
  const make = (source: string, hours: number, id: string) => {
    const p = proposal(new Date(now + hours * 3_600_000).toISOString());
    p.resolutionRule.sourceId = source;
    return cardFromCandidate(source, id, p)!;
  };
  const cards = [make("football-data", 6, "1"), make("football-data", 4, "2"), make("api-american-football", 9, "3"), make("highlightly-nhl", 2, "4")];
  const picked = pickCards(cards, now, 2, 3 * 3_600_000);
  assert.deepEqual(picked.map((c) => c.providerMatchId), ["2", "3"]);
  // Games that already have a card don't take a place: the next game in each sport gets it.
  const again = pickCards(cards, now, 2, 3 * 3_600_000, new Set(["football-data:2", "api-american-football:3"]));
  assert.deepEqual(again.map((c) => c.providerMatchId), ["1"]);
});

test("keeper helpers", () => {
  assert.deepEqual(pickedIndexes(0b1011n, 4), [0, 1, 3]);
  assert.equal(rowStatusFor(3), "RESOLVING");
  assert.equal(rowStatusFor(4), "SETTLING");
  assert.equal(rowStatusFor(5), "REFUNDING");
  // Mainnet takes only the contract deployed on 27 Dec 2026 (owner, 27 Dec 2026).
  assert.equal(matchCardSettings({ MATCH_CARDS_ADDRESS: "0x" + "1".repeat(40) }, "mainnet").contract, null, "any other address is ignored on mainnet");
  assert.equal(matchCardSettings({ MATCH_CARDS_ADDRESS: "0x54803aa3becb20c677fb20188eb9292032d3e914" }, "mainnet").contract, "0x54803aA3becB20c677FB20188eB9292032D3e914");
  assert.equal(matchCardSettings({ MATCH_CARDS_ADDRESS: "0x54803aa3becb20c677fb20188eb9292032d3e914" }, "base").contract, null);
  assert.ok(matchCardSettings({ MATCH_CARDS_ADDRESS: "0x" + "1".repeat(40) }, "testnet").contract);
  // No limit on open cards unless one is set (owner, 27 Dec 2026).
  assert.equal(matchCardSettings({}, "testnet").maxLive, Number.POSITIVE_INFINITY);
  assert.equal(maxLiveCards("unlimited"), Number.POSITIVE_INFINITY);
  assert.equal(maxLiveCards("40"), 40);
  assert.equal(maxLiveCards("120"), 120);
  assert.equal(maxLiveCards("0"), 0, "0 pauses new cards");
  assert.equal(maxLiveCards("lots"), Number.POSITIVE_INFINITY);
});

test("a card keeps the provider's crests and competition for the site", () => {
  const p = { closesAt: "2026-12-26T14:50:00.000Z", resolutionRule: { sourceId: "football-data", query: { matchId: 1, homeTeam: "Fulham", awayTeam: "Brighton Hove", competition: "Premier League", homeCrest: "https://crests.football-data.org/63.png", awayCrest: "javascript:alert(1)" } } };
  const card = cardFromCandidate("football-data", "7", p)!;
  const event = card.event as { homeCrest?: string | null; awayCrest?: string | null; competition?: string | null };
  assert.equal(event.homeCrest, "https://crests.football-data.org/63.png");
  assert.equal(event.awayCrest, null);
  assert.equal(event.competition, "Premier League");
});
