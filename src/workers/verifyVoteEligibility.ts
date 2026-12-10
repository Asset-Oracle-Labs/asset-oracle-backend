import { getAddress } from "viem";
import { createEvmPublicClient, verifyEvmChainRpc } from "../config/chainRegistry.js";
import { isActionableVerifyVote } from "./resolutionPolicy.js";

const marketManagerAbi = [{
  type: "function", name: "getMarket", stateMutability: "view",
  inputs: [{ name: "marketId", type: "uint256" }],
  outputs: [{
    name: "market", type: "tuple", components: [
      { name: "id", type: "uint256" }, { name: "creator", type: "address" },
      { name: "marketType", type: "uint8" }, { name: "stablecoin", type: "uint8" },
      { name: "question", type: "string" }, { name: "resolutionRules", type: "string" },
      { name: "evidenceSource", type: "string" }, { name: "closeTime", type: "uint64" },
      { name: "challengePeriod", type: "uint64" }, { name: "resolvedAt", type: "uint64" },
      { name: "totalYes", type: "uint256" }, { name: "totalNo", type: "uint256" },
      { name: "totalStaked", type: "uint256" }, { name: "outcome", type: "uint8" },
      { name: "status", type: "uint8" }, { name: "evidenceHash", type: "bytes32" },
    ],
  }],
}, {
  type: "function", name: "verify", stateMutability: "view", inputs: [], outputs: [{ type: "address" }],
}, {
  type: "function", name: "verifyQuestionId", stateMutability: "view",
  inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ type: "uint256" }],
}] as const;

const verifyAbi = [{
  type: "function", name: "getQuestion", stateMutability: "view",
  inputs: [{ name: "questionId", type: "uint256" }],
  outputs: [{
    type: "tuple", components: [
      { name: "requester", type: "address" }, { name: "ref", type: "uint256" },
      { name: "challengePeriod", type: "uint64" }, { name: "askedAt", type: "uint64" },
      { name: "proposedAt", type: "uint64" }, { name: "disputeFiledAt", type: "uint64" },
      { name: "finalizedAt", type: "uint64" }, { name: "status", type: "uint8" },
      { name: "outcome", type: "uint8" }, { name: "decidedBy", type: "uint8" },
      { name: "disputed", type: "bool" }, { name: "challengedOutcome", type: "uint8" },
      { name: "evidenceHash", type: "bytes32" }, { name: "disputeEvidenceHash", type: "bytes32" },
    ],
  }],
}] as const;

export type ActionableVerifyQuestion = { questionId: bigint; askedAt: bigint };

const verifiedChainIds = new Set<number>();

/** Return a question only while the on-chain manager is CLOSED and Verify is actively accepting votes. */
export async function readActionableVerifyQuestion(input: {
  chainId: number;
  managerAddress: string;
  marketId: string;
}): Promise<ActionableVerifyQuestion | null> {
  if (!Number.isSafeInteger(input.chainId) || input.chainId <= 0 || !/^0x[0-9a-fA-F]{40}$/.test(input.managerAddress)) {
    throw new Error("Invalid chain or manager scope while checking Verify vote eligibility.");
  }
  const manager = getAddress(input.managerAddress);
  if (!verifiedChainIds.has(input.chainId)) {
    await verifyEvmChainRpc(input.chainId);
    verifiedChainIds.add(input.chainId);
  }
  const client = createEvmPublicClient(input.chainId);
  const marketId = BigInt(input.marketId);
  const [market, verifyAddress, questionId] = await Promise.all([
    client.readContract({ address: manager, abi: marketManagerAbi, functionName: "getMarket", args: [marketId] }),
    client.readContract({ address: manager, abi: marketManagerAbi, functionName: "verify" }),
    client.readContract({ address: manager, abi: marketManagerAbi, functionName: "verifyQuestionId", args: [marketId] }),
  ]);
  if (questionId === 0n || /^0x0{40}$/i.test(verifyAddress)) return null;
  const question = await client.readContract({
    address: getAddress(verifyAddress), abi: verifyAbi, functionName: "getQuestion", args: [questionId],
  });
  if (!isActionableVerifyVote(market.status, questionId, question.status)) return null;
  return { questionId, askedAt: question.askedAt };
}
