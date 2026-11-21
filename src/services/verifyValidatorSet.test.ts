import test from "node:test";
import assert from "node:assert/strict";
import { isVerifyValidator, verifyValidators, verifyValidatorsReady, verifyVotesToDecide } from "./verifyValidatorSet.js";

const FIVE = [1, 2, 3, 4, 5].map((n) => `0x${String(n).repeat(40)}`);

test("Verify's five validators come from VERIFY_VALIDATOR_ADDRESSES, cleaned", () => {
  const env = { VERIFY_VALIDATOR_ADDRESSES: ` ${FIVE.join(" , ").toUpperCase().replace(/0X/g, "0x")}, not-an-address, ${FIVE[0]}` };
  assert.deepEqual(verifyValidators(env), FIVE);
  assert.equal(verifyValidatorsReady(env), true);
  assert.equal(isVerifyValidator(FIVE[4].toUpperCase().replace("0X", "0x"), env), true);
  assert.equal(isVerifyValidator(`0x${"9".repeat(40)}`, env), false);
});

test("without exactly five wallets, Verify has no validators (no fallback to the Markets validators)", () => {
  assert.deepEqual(verifyValidators({}), []);
  assert.deepEqual(verifyValidators({ VERIFY_VALIDATOR_ADDRESSES: FIVE.slice(0, 3).join(",") }), []);
  assert.deepEqual(verifyValidators({ VERIFY_VALIDATOR_ADDRESSES: [...FIVE, `0x${"6".repeat(40)}`].join(",") }), []);
  assert.equal(verifyValidatorsReady({}), false);
  assert.equal(isVerifyValidator(FIVE[0], { VERIFY_VALIDATOR_ADDRESSES: FIVE.slice(0, 4).join(",") }), false);
});

test("three of five decide", () => {
  assert.equal(verifyVotesToDecide(), 3);
  assert.equal(verifyVotesToDecide(5), 3);
});
