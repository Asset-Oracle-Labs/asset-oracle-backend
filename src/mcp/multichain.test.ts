import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { chainParam, claimLink, marketPageLink, stakeLink } = await import("./actions.js");
const { actionChainAllowed } = await import("./common.js");

const SITE = "https://assetoracleapp.xyz";

test("links name the chain only when it isn't the network's own", () => {
  assert.equal(chainParam(undefined, 42420), undefined);
  assert.equal(chainParam(42420, 42420), undefined);
  assert.equal(chainParam(56, 42420), "56");
  assert.equal(chainParam(8453, 42420), "8453");
});

test("stake, claim and market links carry another chain for the site to switch to", () => {
  assert.equal(new URL(stakeLink(SITE, "1", "YES", "5")).searchParams.get("chain"), null);
  const other = 8453;
  const stake = new URL(stakeLink(SITE, "42", "NO", "5", other));
  assert.equal(stake.searchParams.get("chain"), String(other));
  assert.equal(stake.searchParams.get("via"), "agent");
  assert.equal(new URL(claimLink(SITE, "42", other)).searchParams.get("chain"), String(other));
  assert.equal(new URL(marketPageLink(SITE, "42", other)).searchParams.get("chain"), String(other));
});

test("mainnet acts on its mainnet chains; testnet only on its own chain", () => {
  const mainnet = { name: "mainnet", chainId: 42420 };
  assert.equal(actionChainAllowed({ chainId: 42420, environment: "mainnet" }, mainnet), true);
  assert.equal(actionChainAllowed({ chainId: 56, environment: "mainnet" }, mainnet), true);
  assert.equal(actionChainAllowed({ chainId: 8453, environment: "mainnet" }, mainnet), true);
  assert.equal(actionChainAllowed({ chainId: 97, environment: "testnet" }, mainnet), false);
  const testnet = { name: "testnet", chainId: 42421 };
  assert.equal(actionChainAllowed({ chainId: 42421, environment: "testnet" }, testnet), true);
  assert.equal(actionChainAllowed({ chainId: 56, environment: "mainnet" }, testnet), false);
});
