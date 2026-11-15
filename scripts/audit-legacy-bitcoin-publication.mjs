import { createPublicClient, defineChain, http, getAddress } from "viem";

const RPC_URL = "https://enugu-rpc.assetchain.org";
const CHAIN_ID = 42421;
const MANAGER = "0xa3c11c6141689050c83f2b53f7e5892bf2fffed2";
const PROPOSAL_ID = "5f2a6f8b-86dc-41ae-85f9-eb34bd0e4f51";
const EXPECTED_QUESTION = "Will Bitcoin trade above 100000 USD at resolution?";

const chain = defineChain({
  id: CHAIN_ID,
  name: "Asset Chain Enugu Testnet",
  nativeCurrency: { name: "RWA", symbol: "RWA", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  testnet: true,
});

const abi = [
  { type: "function", name: "marketCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "getMarket",
    stateMutability: "view",
    inputs: [{ name: "marketId", type: "uint256" }],
    outputs: [{
      name: "market",
      type: "tuple",
      components: [
        { name: "id", type: "uint256" },
        { name: "creator", type: "address" },
        { name: "marketType", type: "uint8" },
        { name: "stablecoin", type: "uint8" },
        { name: "question", type: "string" },
        { name: "resolutionRules", type: "string" },
        { name: "evidenceSource", type: "string" },
        { name: "closeTime", type: "uint64" },
        { name: "challengePeriod", type: "uint64" },
        { name: "resolvedAt", type: "uint64" },
        { name: "totalYes", type: "uint256" },
        { name: "totalNo", type: "uint256" },
        { name: "totalStaked", type: "uint256" },
        { name: "outcome", type: "uint8" },
        { name: "status", type: "uint8" },
        { name: "evidenceHash", type: "bytes32" },
      ],
    }],
  },
];

async function main() {
  const client = createPublicClient({ chain, transport: http(RPC_URL, { timeout: 30_000 }) });
  const actualChainId = await client.getChainId();
  if (actualChainId !== CHAIN_ID) throw new Error(`Wrong chain: expected ${CHAIN_ID}, received ${actualChainId}`);

  const code = await client.getBytecode({ address: MANAGER });
  if (!code || code === "0x") throw new Error("No contract bytecode at the recorded legacy manager address.");

  const count = await client.readContract({ address: MANAGER, abi, functionName: "marketCount" });
  if (count > 10000n) throw new Error(`Unexpected marketCount ${count}; refusing an oversized scan.`);

  console.log("READ-ONLY LEGACY PUBLICATION AUDIT");
  console.log(`Chain ID: ${actualChainId}`);
  console.log(`Manager: ${getAddress(MANAGER)}`);
  console.log(`Current market count: ${count}`);
  console.log(`Proposal UUID: ${PROPOSAL_ID}`);
  console.log("No wallet, signer, database, or transaction-writing method is used.");

  const matches = [];
  const similar = [];
  for (let id = 1n; id <= count; id++) {
    const market = await client.readContract({ address: MANAGER, abi, functionName: "getMarket", args: [id] });
    const uuidMatch = market.resolutionRules.includes(PROPOSAL_ID);
    const questionMatch = market.question === EXPECTED_QUESTION;
    if (uuidMatch) {
      matches.push({
        marketId: market.id.toString(),
        question: market.question,
        proposalUuidMatch: true,
        expectedAutomatedType: Number(market.marketType) === 1,
        marketType: Number(market.marketType),
        closeTime: Number(market.closeTime),
        challengePeriod: market.challengePeriod.toString(),
        creator: market.creator,
      });
    } else if (questionMatch) {
      similar.push({
        marketId: market.id.toString(),
        question: market.question,
        proposalUuidMatch: false,
        marketType: Number(market.marketType),
        closeTime: Number(market.closeTime),
        creator: market.creator,
      });
    }
  }

  console.log(`UUID matches: ${matches.length}`);
  console.log(JSON.stringify(matches, null, 2));
  console.log(`Same-question records without UUID match: ${similar.length}`);
  console.log(JSON.stringify(similar, null, 2));
  if (matches.length === 0) {
    console.log("RESULT: No currently existing market contains this proposal UUID. This does not prove that no earlier failed or reverted transaction was broadcast.");
  } else if (matches.length === 1 && matches[0].expectedAutomatedType) {
    console.log("RESULT: One candidate on-chain market matches the proposal UUID and automated market type. Compare its remaining fields and verify its creation receipt before reconciling the database.");
  } else {
    console.log("RESULT: Ambiguous or inconsistent match. Do not retry publication; manual review is required.");
  }
}

main().catch((error) => {
  console.error("READ-ONLY AUDIT FAILED:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
