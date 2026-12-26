import test from "node:test";
import assert from "node:assert/strict";

test("only the providers' https crest hosts are fetched", async () => {
  process.env.DATABASE_URL ??= "postgres://localhost/unused";
  const { crestUrlAllowed } = await import("./matchCards.js");
  assert.equal(crestUrlAllowed("https://crests.football-data.org/58.png"), true);
  assert.equal(crestUrlAllowed("https://media.api-sports.io/american-football/teams/1.png"), true);
  assert.equal(crestUrlAllowed("https://upload.wikimedia.org/wikipedia/en/5/53/Arsenal_FC.svg"), true);
  assert.equal(crestUrlAllowed("http://crests.football-data.org/58.png"), false);
  assert.equal(crestUrlAllowed("https://crests.football-data.org.evil.example/58.png"), false);
  assert.equal(crestUrlAllowed("https://crests.football-data.org:8443/58.png"), false);
  assert.equal(crestUrlAllowed("https://127.0.0.1/a.png"), false);
  assert.equal(crestUrlAllowed("https://localhost/a.png"), false);
  assert.equal(crestUrlAllowed("https://user:pw@crests.football-data.org/a.png"), false);
  assert.equal(crestUrlAllowed(null), false);
  assert.equal(crestUrlAllowed("not a url"), false);
});
