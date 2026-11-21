import test from "node:test";
import assert from "node:assert/strict";
import { isVerifyValidator, verifyValidators, verifyVotesToDecide } from "./verifyValidatorSet.js";

const FIVE = [1, 2, 3, 4, 5].map((n) => `0x${String(n).repeat(40)}`);

test("Verify's own list comes from VERIFY_VALIDATOR_ADDRESSES, cleaned", () => {
  const env = { VERIFY_VALIDATOR_ADDRESSES: ` ${FIVE.join(" , ").toUpperCase().replace(/0X/g, "0x")}, not-an-address, ${FIVE[0]}` };
  assert.deepEqual(verifyValidators(env), FIVE);
  assert.equal(isVerifyValidator(FIVE[4].toUpperCase().replace("0X", "0x"), env), true);
  assert.equal(isVerifyValidator(`0x${"9".repeat(40)}`, env), false);
});

test("without it, Verify uses the Markets validator list", () => {
  assert.ok(verifyValidators({}).length >= 1);
});

test("a majority decides", () => {
  assert.equal(verifyVotesToDecide(3), 2);
  assert.equal(verifyVotesToDecide(5), 3);
  assert.equal(verifyVotesToDecide(4), 3);
  assert.equal(verifyVotesToDecide(1), 2);
});
