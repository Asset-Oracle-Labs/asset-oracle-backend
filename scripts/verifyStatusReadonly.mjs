// Read-only: Verify questions, their votes (outcome, evidence fingerprint, matching count) and the markets they decide.
import { createPublicClient, encodeFunctionData, http, parseAbi, parseAbiItem } from "viem";
const client = createPublicClient({ transport: http(process.env.RPC) });
const manager = process.env.MANAGER || "0x6647685320a72415a0dd101c6e80b28854c445f9";
const vAbi = parseAbi([
  "function questionCount() view returns (uint256)",
  "function getQuestion(uint256) view returns ((address requester,uint256 ref,uint64 challengePeriod,uint64 askedAt,uint64 proposedAt,uint64 disputeFiledAt,uint64 finalizedAt,uint8 status,uint8 outcome,uint8 decidedBy,bool disputed,uint8 challengedOutcome,bytes32 evidenceHash,bytes32 disputeEvidenceHash))",
]);
const mAbi = parseAbi([
  "function verifyQuestionId(uint256) view returns (uint256)",
  "function marketCount() view returns (uint256)",
  "function verify() view returns (address)",
]);
const t = (s) => (Number(s) ? new Date(Number(s) * 1000).toISOString().slice(0, 16) : "-");
const S = ["NONE", "VOTING", "PROPOSED", "DISPUTED", "FINAL"], O = ["-", "YES", "NO", "INVALID"], D = ["-", "VOTES", "SPLIT", "DEADLINE", "DISPUTE_TIMEOUT"];
const verify = process.env.VERIFY || await client.readContract({ address: manager, abi: mAbi, functionName: "verify" });
console.log("manager:", manager, "| Verify:", verify);
const count = await client.readContract({ address: verify, abi: vAbi, functionName: "questionCount" });
console.log("questions:", count.toString(), "| now:", new Date().toISOString().slice(0, 16));
const ev = parseAbiItem("event VoteSubmitted(uint256 indexed questionId, uint8 round, address indexed validator, uint8 outcome, bytes32 evidenceHash, uint8 matchingVotes)");
const latest = await client.getBlockNumber();
const logs = [];
for (let from = BigInt(process.env.FROM_BLOCK); from <= latest; from += 5000n) {
  const to = from + 4999n > latest ? latest : from + 4999n;
  logs.push(...await client.getLogs({ address: verify, event: ev, fromBlock: from, toBlock: to }));
}
for (let id = 1n; id <= count; id++) {
  const q = await client.readContract({ address: verify, abi: vAbi, functionName: "getQuestion", args: [id] });
  console.log(`Q${id} market=${q.ref} ${S[q.status]} outcome=${O[q.outcome]} by=${D[q.decidedBy]} window=${Number(q.challengePeriod) / 3600}h asked=${t(q.askedAt)} proposed=${t(q.proposedAt)} final=${t(q.finalizedAt)} requester=${q.requester}`);
  for (const l of logs.filter((x) => x.args.questionId === id)) console.log(`   vote ${l.args.validator.slice(0, 8)} ${O[l.args.outcome]} fp=${l.args.evidenceHash.slice(0, 12)} matching=${l.args.matchingVotes} block=${l.blockNumber}`);
}
const n = await client.readContract({ address: manager, abi: mAbi, functionName: "marketCount" });
console.log("markets on manager:", n.toString());
for (const id of (process.env.MARKETS || "").split(",").filter(Boolean)) {
  const qid = await client.readContract({ address: manager, abi: mAbi, functionName: "verifyQuestionId", args: [BigInt(id)] }).catch(() => "unreadable");
  console.log(`market ${id} -> question ${qid}`);
}

// Dry run (eth_call, nothing sent): would finalizeMarket succeed for these markets right now? Prints the revert data.
for (const id of (process.env.SIMULATE || "").split(",").filter(Boolean)) {
  const data = encodeFunctionData({ abi: parseAbi(["function finalizeMarket(uint256)"]), functionName: "finalizeMarket", args: [BigInt(id)] });
  try {
    await client.call({ to: manager, data, account: "0x000000000000000000000000000000000000dEaD" });
    console.log(`simulate finalizeMarket(${id}): would succeed`);
  } catch (e) {
    const raw = e?.cause?.data ?? e?.data ?? e?.walk?.((x) => x?.data)?.data ?? "";
    console.log(`simulate finalizeMarket(${id}): reverts ${typeof raw === "string" ? raw.slice(0, 74) : JSON.stringify(raw)} | ${e.shortMessage ?? e.message}`.slice(0, 600));
  }
}
