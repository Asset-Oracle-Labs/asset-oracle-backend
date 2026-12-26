import { encodeAbiParameters, getAddress, keccak256, zeroAddress, type Address, type Hex } from "viem";

/**
 * Proposal fee escrow payments, on either escrow version.
 *
 * Version 1 (the live escrow) stores a payment under the proposal ID's hash. Version 2 (ProposalFeeEscrowV2, deep
 * audit D10) stores it under keccak256(abi.encode(payer, proposalId)), so someone who pays first for another person's
 * proposal ID only makes their own entry. `approveAndRelease`, `rejectAndRefund`, `proposalPayments` and `paidAt` take
 * that key; `submitProposalFee`, `reclaimAfterTimeout` and the events still use the proposal ID.
 *
 * Both keys are read, and only the entry paid by the expected wallet counts, so the backend works on either version
 * and never acts on an entry someone else made (fix review AUD-I5: approve or refund only paymentKey(author, id)).
 */

/** Pure: Version 2's storage key for a payment. */
export function escrowPaymentKeyV2(payer: string, proposalIdHash: Hex): Hex {
  return keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [getAddress(payer), proposalIdHash]));
}

export const proposalPaymentsAbi = [
  { type: "function", name: "proposalPayments", stateMutability: "view", inputs: [{ name: "", type: "bytes32" }], outputs: [{ name: "payer", type: "address" }, { name: "decision", type: "uint8" }] },
] as const;

export type EscrowPayment = { key: Hex; payer: Address; decision: number };

/** Pure: from the two entries read, the one the expected wallet paid, or an empty entry under the version-1 key. */
export function pickEscrowPayment(payer: string, proposalIdHash: Hex, entries: { key: Hex; payer: string; decision: number }[]): EscrowPayment {
  const match = entries.find((entry) => entry.payer.toLowerCase() === payer.toLowerCase() && entry.decision !== 0);
  if (match) return { key: match.key, payer: getAddress(match.payer), decision: match.decision };
  return { key: proposalIdHash, payer: zeroAddress, decision: 0 };
}

/**
 * Reads the payment `payer` made for a proposal, under whichever key holds it. `decision` is 0 when that wallet paid
 * nothing for the proposal. `key` is what `approveAndRelease`, `rejectAndRefund` and `paidAt` take.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export async function readEscrowPayment(client: { readContract: (args: any) => Promise<any> }, escrow: Address, payer: string, proposalIdHash: Hex): Promise<EscrowPayment> {
/* eslint-enable @typescript-eslint/no-explicit-any */
  const keys = [proposalIdHash, escrowPaymentKeyV2(payer, proposalIdHash)];
  const records = await Promise.all(keys.map((key) => client.readContract({ address: escrow, abi: proposalPaymentsAbi, functionName: "proposalPayments", args: [key] }) as Promise<readonly [Address, number]>));
  return pickEscrowPayment(payer, proposalIdHash, records.map((record, i) => ({ key: keys[i], payer: record[0], decision: Number(record[1]) })));
}
