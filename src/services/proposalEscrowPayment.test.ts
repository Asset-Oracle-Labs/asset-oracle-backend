import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, keccak256, stringToHex, zeroAddress, type Hex } from "viem";
import { escrowPaymentKeyV2, pickEscrowPayment, readEscrowPayment } from "./proposalEscrowPayment.js";

const payer = "0x1111111111111111111111111111111111111111";
const other = "0x2222222222222222222222222222222222222222";
const id = keccak256(stringToHex("6a0b2f6e-31f4-4f43-9c2c-1d5f2a7f0b11")) as Hex;
const v2 = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [payer, id]));

test("proposal escrow: version 2's key is keccak256(abi.encode(payer, proposalId))", () => {
  assert.equal(escrowPaymentKeyV2(payer, id), v2);
  assert.equal(escrowPaymentKeyV2(payer.toUpperCase().replace("0X", "0x"), id), v2, "case doesn't matter");
});

test("proposal escrow: only the expected payer's entry counts, under either key (AUD-I5)", () => {
  assert.deepEqual(pickEscrowPayment(payer, id, [{ key: id, payer, decision: 1 }, { key: v2, payer: zeroAddress, decision: 0 }]),
    { key: id, payer: "0x1111111111111111111111111111111111111111", decision: 1 }, "the live escrow");
  assert.deepEqual(pickEscrowPayment(payer, id, [{ key: id, payer: zeroAddress, decision: 0 }, { key: v2, payer, decision: 1 }]).key, v2, "escrow V2");
  // On the live escrow, someone who paid first for this ID made the only entry: it isn't the proposer's.
  assert.deepEqual(pickEscrowPayment(payer, id, [{ key: id, payer: other, decision: 1 }, { key: v2, payer: zeroAddress, decision: 0 }]),
    { key: id, payer: zeroAddress, decision: 0 });
});

test("proposal escrow: readEscrowPayment reads both keys and returns the payer's", async () => {
  const reads: Hex[] = [];
  const client = { readContract: async ({ args }: { args: [Hex] }) => { reads.push(args[0]); return args[0] === v2 ? [payer, 2] : [zeroAddress, 0]; } };
  const payment = await readEscrowPayment(client, "0x3333333333333333333333333333333333333333", payer, id);
  assert.deepEqual(reads.sort(), [id, v2].sort());
  assert.equal(payment.key, v2);
  assert.equal(payment.decision, 2);
});
