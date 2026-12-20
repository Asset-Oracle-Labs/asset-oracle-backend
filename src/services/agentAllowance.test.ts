import { strict as assert } from "node:assert";
import test from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import {
  AGENT_ACTIONS, INTENT_TYPES, actionNumber, agentDomain, agentSigned, decodeActionData, encodeActionData, lowestFairSellPrice,
  parseIntent, randomNonce, serializeIntent, type Intent,
} from "./agentAllowance.js";

const gateway = "0x1111111111111111111111111111111111111111";
const agentKey = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const intent: Intent = {
  user: "0x2222222222222222222222222222222222222222", agent: agentKey.address, action: actionNumber("STAKE"), marketId: 42n,
  data: encodeActionData("STAKE", [true, 10_000_000n]), maxSpend: 10_100_000n, nonce: 7n, deadline: 1_900_000_000n,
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
});

test("agent allowance: only the agent key's signature on this chain and contract counts", async () => {
  const signature = await agentKey.signTypedData({ domain: agentDomain(56, gateway), types: INTENT_TYPES, primaryType: "Intent", message: intent });
  assert.equal(await agentSigned(56, gateway, intent, signature), true);
  assert.equal(await agentSigned(8453, gateway, intent, signature), false, "another chain");
  assert.equal(await agentSigned(56, gateway, { ...intent, maxSpend: 1n }, signature), false, "a changed intent");
  const stranger = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
  const other = await stranger.signTypedData({ domain: agentDomain(56, gateway), types: INTENT_TYPES, primaryType: "Intent", message: intent });
  assert.equal(await agentSigned(56, gateway, intent, other), false, "someone else's key");
});

test("agent allowance: the lowest sell price the rules accept follows the crowd's odds", () => {
  assert.equal(lowestFairSellPrice(700n, 300n), 0.5);
  assert.equal(lowestFairSellPrice(100n, 900n), 0.01);
  assert.equal(lowestFairSellPrice(0n, 0n), 0.01);
});

test("agent allowance: nonces are random 64-bit numbers", () => {
  const a = randomNonce(), b = randomNonce();
  assert.notEqual(a, b);
  assert.ok(a < 2n ** 64n && b < 2n ** 64n);
});
