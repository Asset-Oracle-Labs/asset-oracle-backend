import { strict as assert } from "node:assert";
import test from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import {
  AGENT_ACTIONS, INTENT_TYPES, MAX_INTENT_AHEAD_SECONDS, WindowCounter, actionNumber, agentAlertsFor, agentDomain, agentSigned,
  deadlineProblem, decodeActionData, encodeActionData, fairUnitPrice, highestBuyPrice, lowestSellPrice, parseIntent, priceFromBps,
  randomNonce, serializeIntent, type Intent,
} from "./agentAllowance.js";

const gateway = "0x1111111111111111111111111111111111111111";
const agentKey = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const intent: Intent = {
  user: "0x2222222222222222222222222222222222222222", agent: agentKey.address, action: actionNumber("STAKE"), marketId: 42n,
  data: encodeActionData("STAKE", [true, 10_000_000n]), maxSpend: 10_200_000n, nonce: 7n, deadline: 1_900_000_000n,
  epoch: 0n, grantId: 3n,
};

test("agent allowance: action numbers match the contract's", () => {
  assert.deepEqual([...AGENT_ACTIONS], ["STAKE", "QUICK_BET", "PLACE_BUY", "PLACE_SELL", "FILL_SELL", "FILL_BUY", "CANCEL_ORDER", "PARLAY"]);
});

test("agent allowance: action data round-trips, so the rules check reads what the contract will run", () => {
  assert.deepEqual(decodeActionData("STAKE", intent.data), [true, 10_000_000n]);
  const parlay = encodeActionData("PARLAY", [[1n, 2n], [true, false], 5_000_000n]);
  assert.deepEqual(decodeActionData("PARLAY", parlay), [[1n, 2n], [true, false], 5_000_000n]);
});

test("agent allowance: an intent survives JSON and is checked field by field", () => {
  const back = parseIntent(JSON.parse(JSON.stringify(serializeIntent(intent))));
  assert.deepEqual(back, intent);
  assert.throws(() => parseIntent({ ...serializeIntent(intent), action: 8 }), /action/);
  assert.throws(() => parseIntent({ ...serializeIntent(intent), user: "0x12" }), /user/);
  assert.throws(() => parseIntent({ ...serializeIntent(intent), maxSpend: "-1" }), /maxSpend/);
  const { grantId: _dropped, ...withoutGrant } = serializeIntent(intent);
  assert.throws(() => parseIntent(withoutGrant), /grantId/);
});

test("agent allowance: only the agent key's signature on this chain and contract counts", async () => {
  const signature = await agentKey.signTypedData({ domain: agentDomain(56, gateway), types: INTENT_TYPES, primaryType: "Intent", message: intent });
  assert.equal(await agentSigned(56, gateway, intent, signature), true);
  assert.equal(await agentSigned(8453, gateway, intent, signature), false, "another chain");
  assert.equal(await agentSigned(56, gateway, { ...intent, maxSpend: 1n }, signature), false, "a changed intent");
  assert.equal(await agentSigned(56, gateway, { ...intent, grantId: 4n }, signature), false, "another grant");
  assert.equal(await agentSigned(56, gateway, { ...intent, epoch: 1n }, signature), false, "after revokeAll");
  const stranger = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
  const other = await stranger.signTypedData({ domain: agentDomain(56, gateway), types: INTENT_TYPES, primaryType: "Intent", message: intent });
  assert.equal(await agentSigned(56, gateway, intent, other), false, "someone else's key");
});

const UNIT = 1_000_000n;

test("agent allowance: a unit's fair price is what it pays at the crowd's odds, close to 1 at any odds", () => {
  // 300 YES / 700 NO with a 5% settlement fee: a YES unit is worth (1000 - 35) / 1000 = 0.965.
  assert.equal(fairUnitPrice(300n * UNIT, 700n * UNIT, 500n, UNIT), 965_000n);
  assert.equal(fairUnitPrice(500n * UNIT, 500n * UNIT, 500n, UNIT), 975_000n);
  assert.equal(fairUnitPrice(800n * UNIT, 200n * UNIT, 500n, UNIT), 990_000n);
  assert.equal(fairUnitPrice(0n, 0n, 500n, UNIT), 950_000n);
});

test("agent allowance: the final review's cheap sale (0.10 for a 0.965 unit) is below the rules' floor", () => {
  const fair = fairUnitPrice(300n * UNIT, 700n * UNIT, 500n, UNIT);
  assert.equal(lowestSellPrice(fair), 772_000n);
  assert.ok(100_000n < lowestSellPrice(fair));
  // Even a side with a fifth of the pool keeps a floor far above the old 0.01.
  assert.ok(lowestSellPrice(fairUnitPrice(100n * UNIT, 900n * UNIT, 500n, UNIT)) > 700_000n);
});

test("agent allowance: the rules' buy cap is the fair price plus a small margin, and always below 1", () => {
  assert.equal(highestBuyPrice(965_000n, UNIT), 984_300n);
  assert.equal(highestBuyPrice(990_000n, UNIT), UNIT - 1n);
  // The final review's 1,000 USDT for one unit is far above it.
  assert.ok(1_000n * UNIT > highestBuyPrice(990_000n, UNIT));
  assert.equal(priceFromBps(8_000, UNIT), 800_000n);
});

test("agent allowance: deadlines more than 15 minutes ahead, or already past, are refused", () => {
  const now = 1_800_000_000_000;
  const seconds = BigInt(now / 1000);
  assert.equal(deadlineProblem(seconds + 600n, now), null);
  assert.equal(deadlineProblem(seconds + BigInt(MAX_INTENT_AHEAD_SECONDS), now), null);
  assert.match(deadlineProblem(seconds + BigInt(MAX_INTENT_AHEAD_SECONDS) + 1n, now) ?? "", /too far ahead/);
  assert.match(deadlineProblem(seconds, now) ?? "", /expired/);
});

test("agent allowance: actions are counted per key, and refused over the limit until the window ends", () => {
  const counter = new WindowCounter(60_000, 2);
  assert.equal(counter.take("a", 0), true);
  assert.equal(counter.take("a", 1), true);
  assert.equal(counter.take("a", 2), false);
  assert.equal(counter.take("b", 2), true, "another key has its own count");
  assert.equal(counter.take("a", 60_001), true, "a new window");
});

test("agent allowance: the person hears about an agent's first fill and a day over half its budget, once each", () => {
  const base = {
    chainId: 56, chainName: "BNB Chain", user: intent.user, agent: intent.agent, summary: "Buy 1 YES", nowMs: 1_800_000_000_000,
    dailyBudget: 100n * UNIT,
  };
  assert.deepEqual(agentAlertsFor({ ...base, action: "STAKE", spentToday: 10n * UNIT }), []);
  const fill = agentAlertsFor({ ...base, action: "FILL_SELL", spentToday: 10n * UNIT });
  assert.equal(fill.length, 1);
  assert.match(fill[0].key, /^agent-first-fill:56:/);
  assert.match(fill[0].text, /first time/);
  const half = agentAlertsFor({ ...base, action: "STAKE", spentToday: 51n * UNIT });
  assert.equal(half.length, 1);
  assert.match(half[0].key, /^agent-half-budget:56:.*:20833$/);
});

test("agent allowance: nonces are random 64-bit numbers", () => {
  const a = randomNonce(), b = randomNonce();
  assert.notEqual(a, b);
  assert.ok(a < 2n ** 64n && b < 2n ** 64n);
});
