// Read-only security check of every enabled chain in EVM_CHAINS_JSON: who owns each contract (a single key or a
// contract such as a multisig or timelock), pending owners, pause switches, agent gateways against the chain's Agent
// Allowance (AUD-M3), pending validator and Quick Rounds operator changes, the Agent Allowance's rules signer and
// ceiling, and the rewards pot's poster, guardian and treasury (AUD-M7, AUD-L7).
//
// Nothing is sent and no key is needed: every call is a view call.
//
//   EVM_CHAINS_JSON="$(cat chains.json)" node scripts/security-readonly-check.mjs
//   EVM_CHAINS_JSON=... ONLY_CHAIN=56 node scripts/security-readonly-check.mjs
//
// Exits 1 when a check fails (a gateway not set or set to the wrong address once the Agent Allowance is deployed, a
// configured address with no contract, an RPC answering for another chain), 0 otherwise. "warn" lines need a look but
// don't fail the run.
import { createPublicClient, fallback, getAddress, http, isAddress, parseAbi } from "viem";

const raw = process.env.EVM_CHAINS_JSON?.trim();
if (!raw) {
  console.error("Set EVM_CHAINS_JSON (the same value as the backend service).");
  process.exit(2);
}
const chains = JSON.parse(raw).filter((chain) => chain.enabled !== false)
  .filter((chain) => !process.env.ONLY_CHAIN || String(chain.chainId) === process.env.ONLY_CHAIN.trim());

const abi = parseAbi([
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function paused() view returns (bool)",
  "function agentGateway() view returns (address)",
  "function verify() view returns (address)",
  "function validators(uint256) view returns (address)",
  "function pendingValidator(uint256) view returns (address)",
  "function pendingValidatorEffectiveAt(uint256) view returns (uint64)",
  "function operator() view returns (address)",
  "function pendingOperator() view returns (address)",
  "function pendingOperatorEffectiveAt() view returns (uint64)",
  "function rulesSigner() view returns (address)",
  "function ceiling() view returns (uint256)",
  "function poster() view returns (address)",
  "function guardian() view returns (address)",
  "function treasury() view returns (address)",
]);
const LABELS = {
  rewardsPot: "Rewards pot", verify: "Verify", marketManager: "Markets", positionExchange: "Position exchange",
  parlay: "Parlay", agentAllowance: "Agent Allowance", results: "Results",
};
const ZERO = /^0x0{40}$/i;
const nonZero = (value) => (value && !ZERO.test(value) ? value : null);
const when = (seconds) => (Number(seconds) ? new Date(Number(seconds) * 1000).toISOString().replace(".000", "") : "-");
let failures = 0;
const line = (level, text) => {
  if (level === "FAIL") failures += 1;
  console.log(`  ${level.padEnd(4)} ${text}`);
};

for (const chain of chains) {
  console.log(`\n${chain.name} (chain ${chain.chainId})`);
  const client = createPublicClient({ transport: fallback(chain.rpcUrls.map((url) => http(url, { retryCount: 1 }))) });
  const read = (address, functionName, args = []) => client.readContract({ address, abi, functionName, args }).catch(() => undefined);
  try {
    const id = await client.getChainId();
    if (id !== chain.chainId) { line("FAIL", `RPC answers for chain ${id}, not ${chain.chainId}. Skipped.`); continue; }
  } catch (error) {
    line("FAIL", `RPC did not answer: ${error instanceof Error ? error.message.split("\n")[0] : "unknown error"}`);
    continue;
  }
  const contracts = Object.entries(chain.contracts ?? {})
    .filter(([, address]) => typeof address === "string" && isAddress(address))
    .map(([key, address]) => ({ key, name: LABELS[key] ?? key.replace(/^quickRounds/, "Quick Rounds "), address: getAddress(address) }));
  const allowanceEntry = contracts.find((item) => item.key === "agentAllowance");
  const allowanceCode = allowanceEntry ? await client.getCode({ address: allowanceEntry.address }).catch(() => undefined) : undefined;
  const allowance = allowanceCode && allowanceCode !== "0x" ? allowanceEntry.address : null;
  if (!allowanceEntry) line("info", "No Agent Allowance listed: the next release is not deployed on this chain yet.");
  if (!contracts.some((item) => item.key === "rewardsPot")) line("info", "No rewards pot listed yet.");

  for (const contract of contracts) {
    const code = await client.getCode({ address: contract.address }).catch(() => undefined);
    if (!code || code === "0x") { line("FAIL", `${contract.name} ${contract.address}: no contract at this address.`); continue; }
    const [owner, pendingOwner, paused, gateway] = await Promise.all([
      read(contract.address, "owner"), read(contract.address, "pendingOwner"), read(contract.address, "paused"), read(contract.address, "agentGateway"),
    ]);
    const parts = [`${contract.name} ${contract.address}`];
    let singleKeyOwner = false;
    if (nonZero(owner)) {
      const ownerCode = await client.getCode({ address: owner }).catch(() => undefined);
      singleKeyOwner = ownerCode !== undefined && (!ownerCode || ownerCode === "0x");
      parts.push(`owner ${owner} (${ownerCode === undefined ? "unknown" : singleKeyOwner ? "single key" : "contract"})`);
    } else if (owner !== undefined) parts.push("owner none");
    if (paused !== undefined) parts.push(paused ? "PAUSED" : "running");
    line("ok", parts.join(" | "));
    if (singleKeyOwner) line("warn", `${contract.name}: owned by a single key, not a multisig or timelock (AUD-M4).`);
    if (nonZero(pendingOwner)) line("warn", `${contract.name}: ownership offered to ${pendingOwner}, waiting for acceptOwnership. Check it is the timelock you planned.`);
    const gatewayTarget = ["marketManager", "positionExchange", "parlay"].includes(contract.key) || contract.key.startsWith("quickRounds");
    if (gatewayTarget && gateway !== undefined && allowance) {
      if (!nonZero(gateway)) line("FAIL", `${contract.name}: agent gateway not set. Keep the site from asking for exchange approval here (AUD-M3).`);
      else if (gateway.toLowerCase() !== allowance.toLowerCase()) line("FAIL", `${contract.name}: agent gateway is ${gateway}, not the Agent Allowance ${allowance}. It can't be changed (AUD-M3).`);
      else line("ok", `${contract.name}: agent gateway is the Agent Allowance.`);
    }
    if (contract.key.startsWith("quickRounds")) {
      const [operator, next, at] = await Promise.all([read(contract.address, "operator"), read(contract.address, "pendingOperator"), read(contract.address, "pendingOperatorEffectiveAt")]);
      if (operator) line("ok", `${contract.name}: price operator ${operator}`);
      if (nonZero(next)) line("warn", `${contract.name}: operator change to ${next}, effective ${when(at)}. Cancel it from the owner if nobody planned it.`);
    }
    if (contract.key === "agentAllowance") {
      const [signer, ceiling] = await Promise.all([read(contract.address, "rulesSigner"), read(contract.address, "ceiling")]);
      line(nonZero(signer) ? "ok" : "warn", `Agent Allowance: rules signer ${nonZero(signer) ?? "not set (every action is refused)"} | ceiling ${ceiling ?? "?"} (smallest units)`);
    }
    if (contract.key === "rewardsPot") {
      const [poster, guardian, treasury] = await Promise.all([read(contract.address, "poster"), read(contract.address, "guardian"), read(contract.address, "treasury")]);
      line("ok", `Rewards pot: poster ${poster ?? "?"} | guardian ${guardian ?? "?"} | treasury ${treasury ?? "?"}`);
      if (poster && guardian && poster.toLowerCase() === guardian.toLowerCase()) line("warn", "Rewards pot: the poster is also the guardian, so nobody else can cancel a wrong week (AUD-M7).");
      if (poster && nonZero(owner) && poster.toLowerCase() === owner.toLowerCase()) line("warn", "Rewards pot: the poster is the owner key.");
    }
  }

  const manager = contracts.find((item) => item.key === "marketManager")?.address;
  const verify = contracts.find((item) => item.key === "verify")?.address ?? (manager ? nonZero(await read(manager, "verify")) : null);
  if (verify) {
    for (let seat = 0n; seat < 5n; seat += 1n) {
      const [current, next, at] = await Promise.all([read(verify, "validators", [seat]), read(verify, "pendingValidator", [seat]), read(verify, "pendingValidatorEffectiveAt", [seat])]);
      if (nonZero(next)) line("warn", `Verify seat ${seat + 1n}: ${current ?? "?"} -> ${next}, effective ${when(at)}. Cancel it from the owner if nobody planned it.`);
    }
  }
}

console.log(failures ? `\n${failures} check(s) failed.` : "\nNo check failed.");
process.exit(failures ? 1 : 0);
