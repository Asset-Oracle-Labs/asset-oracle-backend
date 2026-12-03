import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { assignStakes, holderBonusSettings, isoWeekKey, monthStart, bonusWalletAddress } = await import("./holderBonus.js");
const { operatingWallets } = await import("./opsMonitor.js");

const KEY = `0x${"0".repeat(63)}1`; // the well-known test key 1, never funded

test("settings: off without the bonus wallet key; defaults match the plan", () => {
  assert.equal(holderBonusSettings({}).on, false);
  const settings = holderBonusSettings({ HOLDER_BONUS_PRIVATE_KEY: KEY });
  assert.equal(settings.on, true);
  assert.equal(settings.shalomMin, 50_000);
  assert.equal(settings.predictions, 10);
  assert.equal(settings.monthlyCap, 50);
  assert.equal(settings.nftContract.toLowerCase(), "0x518673e084a25c0d2a186794f4da0f87543ac0e2");
  assert.equal(settings.shalomToken.toLowerCase(), "0xf20f989caf263c513f9183b4fed88f14fc04c8db");
  assert.equal(holderBonusSettings({ HOLDER_BONUS_PRIVATE_KEY: KEY, HOLDER_BONUS_ENABLED: "false" }).on, false);
  assert.equal(holderBonusSettings({ HOLDER_BONUS_PRIVATE_KEY: KEY, HOLDER_BONUS_PREDICTIONS: "-3" }).predictions, 10);
  assert.equal(bonusWalletAddress({ HOLDER_BONUS_PRIVATE_KEY: KEY }), "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf");
});

test("stakes: SHALOM bonus first, then NFT; only stakes after the claim; at most the limit each", () => {
  const stakes = Array.from({ length: 25 }, (_, index) => ({ txHash: `0x${index}`, logIndex: 0, at: 1_000 + index }));
  const both = assignStakes([{ kind: "nft", claimedAt: 0, used: 0 }, { kind: "shalom", claimedAt: 0, used: 0 }], stakes, 10);
  assert.equal(both.length, 20);
  assert.ok(both.slice(0, 10).every((stake) => stake.kind === "shalom"));
  assert.ok(both.slice(10).every((stake) => stake.kind === "nft"));

  const partlyUsed = assignStakes([{ kind: "shalom", claimedAt: 0, used: 8 }], stakes, 10);
  assert.equal(partlyUsed.length, 2);

  const late = assignStakes([{ kind: "nft", claimedAt: 1_020, used: 0 }], stakes, 10);
  assert.equal(late.length, 5);
  assert.equal(late[0].at, 1_020);
});

test("dates: month start and week key", () => {
  assert.equal(monthStart(Date.UTC(2026, 11, 4, 12)).toISOString(), "2026-12-01T00:00:00.000Z");
  assert.equal(isoWeekKey(Date.UTC(2026, 11, 4)), "2026-W49");
  assert.equal(isoWeekKey(Date.UTC(2027, 0, 1)), "2026-W53");
});

test("the bonus wallet is watched for gas like the other operating wallets", () => {
  const wallets = operatingWallets({ HOLDER_BONUS_PRIVATE_KEY: KEY });
  assert.ok(wallets.some((wallet) => wallet.role === "bonus" && wallet.address === "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf"));
});
