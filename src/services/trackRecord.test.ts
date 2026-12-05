import { strict as assert } from "node:assert";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:5432/test";
const { crowdFavourite, crowdWasRight, outcomeName, summarize } = await import("./trackRecord.js");

test("crowd favourite is the side with more money; level is no favourite", () => {
  assert.equal(crowdFavourite(10n, 5n), "YES");
  assert.equal(crowdFavourite(1n, 5n), "NO");
  assert.equal(crowdFavourite(5n, 5n), null);
});

test("crowd right counts only YES/NO results with 2+ wallets and a favourite", () => {
  assert.equal(crowdWasRight(1, 10n, 5n, 3), true);
  assert.equal(crowdWasRight(2, 10n, 5n, 3), false);
  assert.equal(crowdWasRight(2, 1n, 5n, 2), true);
  assert.equal(crowdWasRight(3, 10n, 5n, 3), null); // invalid / refund
  assert.equal(crowdWasRight(1, 10n, 5n, 1), null); // one person is not a crowd
  assert.equal(crowdWasRight(1, 5n, 5n, 4), null); // 50/50
  assert.equal(outcomeName(2), "NO");
  assert.equal(outcomeName(9), "UNRESOLVED");
});

test("summary: score, per category, disputes and average time to settle", () => {
  const at = (h: number) => new Date(Date.UTC(2026, 11, 1, h)).toISOString();
  const summary = summarize([
    { category: "Crypto", crowdRight: true, disputed: false, disputeChangedResult: null, closesAt: at(0), settledAt: at(2) },
    { category: "Crypto", crowdRight: false, disputed: true, disputeChangedResult: true, closesAt: at(0), settledAt: at(4) },
    { category: "Sports", crowdRight: true, disputed: true, disputeChangedResult: false, closesAt: null, settledAt: at(5) },
    { category: "Sports", crowdRight: null, disputed: false, disputeChangedResult: null, closesAt: at(1), settledAt: at(2) },
  ]);
  assert.equal(summary.settled, 4);
  assert.equal(summary.scored, 3);
  assert.equal(summary.crowdRight, 2);
  assert.equal(summary.crowdRightPercent, 66.7);
  assert.deepEqual(summary.byCategory.map((c) => [c.category, c.scored, c.crowdRight]), [["Crypto", 2, 1], ["Sports", 1, 1]]);
  assert.equal(summary.disputes, 2);
  assert.equal(summary.disputesChanged, 1);
  assert.equal(summary.averageSettleSeconds, Math.round((7200 + 14400 + 3600) / 3));
});
