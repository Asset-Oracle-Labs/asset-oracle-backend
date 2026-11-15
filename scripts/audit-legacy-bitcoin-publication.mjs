import { createPublicClient, defineChain, http, getAddress } from "viem";

const RPC_URL = "https://enugu-rpc.assetchain.org";
const CHAIN_ID = 42421;
const MANAGER = "0xa3c11c6141689050c83f2b53f7e5892bf2fffed2";
const PROPOSAL_ID = "5f2a6f8b-86dc-41ae-85f9-eb34bd0e4f51";
const EXPECTED_QUESTION = "Will Bitcoin trade above 100000 USD at resolution?";
const marketCreatedEvent = {
  type: "event", name: "MarketCreated", anonymous: false,
  inputs: [
    { name: "marketId", type: "uint256", indexed: true },
    { name: "creator", type: "address", indexed: true },
    { name: "stablecoin", type: "uint8", indexed: false },
    { name: "closeTime", type: "uint64", indexed: false },
    { name: "question", type: "string", indexed: false },
  ],
};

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

  // Read the manager's historical MarketCreated logs in bounded ranges.
  // Reverted transactions cannot emit persistent logs and are not discoverable here.
  const latestBlock = await client.getBlockNumber();
  const chunkSize = 20_000n;
  const eventMatches = [];
  let scannedFrom = 0n;
  while (scannedFrom <= latestBlock) {
    const scannedTo = scannedFrom + chunkSize - 1n > latestBlock ? latestBlock : scannedFrom + chunkSize - 1n;
    const logs = await client.getLogs({
      address: MANAGER,
      event: marketCreatedEvent,
      fromBlock: scannedFrom,
      toBlock: scannedTo,
    });
    for (const log of logs) {
      if (log.args.question === EXPECTED_QUESTION) {
        eventMatches.push({
          marketId: log.args.marketId?.toString(),
          creator: log.args.creator,
          closeTime: log.args.closeTime?.toString(),
          transactionHash: log.transactionHash,
          blockNumber: log.blockNumber?.toString(),
          logIndex: log.logIndex,
        });
      }
    }
    scannedFrom = scannedTo + 1n;
  }
  console.log(`Historical MarketCreated events scanned through block: ${latestBlock}`);
  console.log(`Historical exact-question creation events: ${eventMatches.length}`);
  console.log(JSON.stringify(eventMatches, null, 2));
  if (matches.length === 0) {
    console.log(eventMatches.length > 0
      ? "RESULT: No current market contains the UUID, but a historical MarketCreated event exists for the exact Bitcoin question. Inspect the listed transaction receipt and compare its market ID before any reconciliation."
      : "RESULT: No current market contains the UUID and no historical MarketCreated event for the exact Bitcoin question was found. This still cannot rule out an earlier reverted transaction or a transaction sent to another address.");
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
