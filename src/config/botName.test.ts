import { strict as assert } from "node:assert";
import test from "node:test";
import { botName } from "./botName.js";

test("the testnet bot is Ifá and the mainnet bot is Òrúnmìlà, with their accents", () => {
  assert.equal(botName("testnet"), "Ifá".normalize("NFC"));
  assert.equal(botName("mainnet"), "Òrúnmìlà".normalize("NFC"));
  assert.equal(botName("testnet").normalize("NFC"), botName("testnet"));
  assert.equal(botName("mainnet").normalize("NFC"), botName("mainnet"));
  assert.equal(botName("devnet"), "Bot (devnet)");
});
