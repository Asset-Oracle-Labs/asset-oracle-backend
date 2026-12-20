import { strict as assert } from "node:assert";
import test from "node:test";
import { botName } from "./botName.js";

test("the testnet bot is Zada and the mainnet bot is Dayan", () => {
  assert.equal(botName("testnet"), "Zada");
  assert.equal(botName("mainnet"), "Dayan");
  assert.equal(botName("devnet"), "Bot (devnet)");
});
