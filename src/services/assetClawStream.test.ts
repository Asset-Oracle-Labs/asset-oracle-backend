import { strict as assert } from "node:assert";
import test from "node:test";
import { parseAssetClawPlan } from "./assetClaw.js";
import { pricesFromStreamBlock, splitSseBlocks } from "./assetClawStream.js";

const SHALOM = "0xf20f989caf263c513f9183b4fed88f14fc04c8db";
const NOW = Date.UTC(2026, 11, 14, 21, 0);

test("stream text splits into whole events, keeping the unfinished rest", () => {
  const { blocks, rest } = splitSseBlocks("event: prices\r\ndata: {}\r\n\r\n: ping\n\ndata: {\"bo");
  assert.deepEqual(blocks, ["event: prices\ndata: {}", ": ping"]);
  assert.equal(rest, "data: {\"bo");
});

test("a signed prices event gives each token's dollar price at the time it changed", () => {
  const body = JSON.stringify({
    type: "prices", seq: 7, at: "2026-12-14T20:59:55.000Z",
    data: [
      { token: SHALOM.toUpperCase().replace("0X", "0x"), symbol: "SHALOM", priceUsd: 0.0000437, priceUpdatedAt: "2026-12-14T20:59:50.000Z" },
      { token: "0x02afe9989d86a0357fbb238579fe035dc17bcab0", priceUsd: 0.001485 },
      { token: "not-an-address", priceUsd: 1 },
      { token: SHALOM, priceUsd: 0 },
    ],
  });
  const block = `event: prices\ndata: ${JSON.stringify({ body, sig: { signedAt: "x", keyId: "k", sha256: "h", signature: "s" } })}`;
  const event = pricesFromStreamBlock(block, NOW)!;
  assert.equal(event.type, "prices");
  assert.equal(event.seq, 7);
  assert.deepEqual(event.prices, [
    { token: SHALOM, priceUsd: 0.0000437, t: Date.UTC(2026, 11, 14, 20, 59, 50) },
    { token: "0x02afe9989d86a0357fbb238579fe035dc17bcab0", priceUsd: 0.001485, t: Date.UTC(2026, 11, 14, 20, 59, 55) },
  ]);
  assert.equal(pricesFromStreamBlock(": ping", NOW), null);
  assert.equal(pricesFromStreamBlock("data: not json", NOW), null);
});

test("the plan leaves out the key, the wallet and usage", () => {
  const plan = parseAssetClawPlan({ key: "ac_live_3f9a2…", wallet: "0x1", planId: "partner", plan: "Partner", perMin: 300, perDay: 100000, usedToday: 12 });
  assert.deepEqual(plan, { plan: "Partner", planId: "partner", perMin: 300, perDay: 100000 });
});
