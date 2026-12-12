import { strict as assert } from "node:assert";
import { test } from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { largeStakeFindings, largeStakeKey, largeStakeText, sendLargeStakeAlerts } = await import("./largeStakeAlerts.js");

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const env = {} as NodeJS.ProcessEnv; // default caps: 25 per wallet, 250 per market
const usdt = (n: number) => BigInt(n) * 1_000_000n;
const wiki = { marketId: "7", question: "Will the page pass 1M views?", rule: { sourceId: "wikipedia", metric: "views" } };
const plain = { marketId: "8", question: "Will BTC close above 100k?", rule: { sourceId: "coingecko", metric: "price" } };

test("full audit N5: stakes over the caps on movable markets are found; ordinary markets and stakes within the caps are not", () => {
  const findings = largeStakeFindings({
    markets: [wiki, plain],
    walletStakes: [
      { marketId: "7", wallet: A, total: usdt(40) }, // over 25
      { marketId: "7", wallet: B, total: usdt(25) }, // at the cap: fine
      { marketId: "8", wallet: A, total: usdt(5_000) }, // ordinary market: no cap
    ],
    pools: new Map([["7", usdt(300)], ["8", usdt(9_000)]]),
    decimals: 6,
    env,
  });
  assert.deepEqual(findings.map((f) => [f.type, f.marketId, f.type === "wallet" ? f.wallet : null, f.amount, f.cap]), [
    ["wallet", "7", A, 40, 25],
    ["pool", "7", null, 300, 250],
  ]);
  assert.equal(largeStakeKey(findings[0], 56, "0xABC"), `large-stake:56:0xabc:7:${A}`);
  assert.equal(largeStakeKey(findings[1], 56, "0xABC"), "large-pool:56:0xabc:7");
  const text = largeStakeText(findings[0], "USDT");
  assert.match(text, /over the 25 per-wallet cap/);
  assert.match(text, /straight to the contract/);
  assert.match(text, /Automated traffic can add page views/);
  assert.match(largeStakeText({ ...findings[0], question: "<b>x</b>" }, "USDT"), /&lt;b&gt;x&lt;\/b&gt;/);
});

test("full audit N5: each finding is posted once to the admin group, owner tagged; a pool that can't be read is skipped", async () => {
  const posted: Array<[string, string, string]> = [];
  const sent = await sendLargeStakeAlerts(
    { chainId: 42421, manager: "0xABC", decimals: 6, symbol: "USDT", key: (k) => k, label: (t) => t },
    {
      query: async <T>(sql: string) => ({
        rows: (sql.includes("market_chain_publications")
          ? [{ market_id: "7", question: wiki.question, rule: JSON.stringify(wiki.rule) }, { market_id: "8", question: plain.question, rule: plain.rule }]
          : [{ market_id: "7", wallet: A, total: "40000000" }]) as T[],
      }),
      readPool: async () => { throw new Error("rpc down"); },
      notifyOnce: async (key, text, audience) => { posted.push([key, text, audience]); return true; },
      ownerTagLine: () => "@owner",
    },
  );
  assert.equal(sent, 1);
  assert.equal(posted[0][0], `large-stake:42421:0xabc:7:${A}`);
  assert.match(posted[0][1], /@owner$/);
  assert.equal(posted[0][2], "admin");
});
