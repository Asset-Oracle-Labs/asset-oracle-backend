import { formatUnits, getAddress, isAddress, parseAbi, type Address } from "viem";
import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { createEvmPublicClient, getEnabledEvmChains, type EvmChainConfig } from "../config/chainRegistry.js";
import { QUICK_ASSETS, configuredQuickAssets, type QuickAsset } from "./quickRoundsPrice.js";
import { isPlannedChange, loadSecurityFindings, type PlannedChange } from "./securityFindings.js";
import {
  CONTRACT_LABELS, NEW_RELEASE_ONLY, POT_CANCEL_WINDOW_MS, THIN_QUICK_ASSETS, disputeTimes, expectedGatewayFor,
  formatUsd8, isoFromSeconds, nonZero, quickRoundAlerts,
  type ChainSecurity, type ContractState, type Dispute, type PendingChange, type QuickPrice, type RewardsWeek, type SecurityReport,
} from "./ownerSecurityRules.js";

/**
 * Owner-only Admin → Settings → Security: the audit findings (securityFindings.ts) and, for every enabled chain in
 * EVM_CHAINS_JSON, the controls that protect user funds, read live from the contracts: owners and pending owners,
 * pause switches, agent gateways, pending validator and operator changes, open disputes, Quick Rounds prices and
 * rewards weeks. Read-only: it never sends a transaction and holds no key.
 *
 * Every read is allowed to fail on its own. A contract that is an older version simply has no agent gateway or
 * pending owner (shown as n/a), and a chain whose RPC doesn't answer is shown as "Read failed" while the others load.
 * Next-release contracts a chain doesn't list yet are named as "not deployed yet"; nothing is made up for them.
 */

const OWNABLE_ABI = parseAbi([
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function paused() view returns (bool)",
  "function agentGateway() view returns (address)",
]);
const MANAGER_ABI = parseAbi(["function verify() view returns (address)"]);
const VERIFY_ABI = parseAbi([
  "function validators(uint256) view returns (address)",
  "function pendingValidator(uint256) view returns (address)",
  "function pendingValidatorEffectiveAt(uint256) view returns (uint64)",
  "function questionCount() view returns (uint256)",
  "function votesCast(uint256, uint8) view returns (uint8)",
  "function getQuestion(uint256) view returns ((address requester,uint256 ref,uint64 challengePeriod,uint64 askedAt,uint64 proposedAt,uint64 disputeFiledAt,uint64 finalizedAt,uint8 status,uint8 outcome,uint8 decidedBy,bool disputed,uint8 challengedOutcome,bytes32 evidenceHash,bytes32 disputeEvidenceHash))",
]);
const QUICK_ABI = parseAbi([
  "function operator() view returns (address)",
  "function pendingOperator() view returns (address)",
  "function pendingOperatorEffectiveAt() view returns (uint64)",
  "function lastRecordedTime() view returns (uint64)",
  "function lastRecordedPrice() view returns (uint128)",
]);
const POT_ABI = parseAbi([
  "function weekInfo(uint256) view returns (bytes32 root, uint256 total, uint256 claimed, uint64 postedAt, bool cancelled, bool closed)",
]);

const STATUS_DISPUTED = 3;
const DISPUTE_ROUND = 1;
/** How many of the latest Verify questions are checked for an open dispute on each refresh. */
const QUESTIONS_TO_CHECK = 60;
/** The page is read by one person; a short cache keeps a burst of refreshes from hammering the RPCs. */
const CACHE_MS = 60_000;
const READ_TIMEOUT_MS = 12_000;

type Target = { key: string; name: string; address: Address };
type Client = ReturnType<typeof createEvmPublicClient>;

function asAddress(value: string | null | undefined): Address | null {
  const trimmed = value?.trim();
  return trimmed && isAddress(trimmed) ? getAddress(trimmed) : null;
}

/** Resolves to undefined instead of throwing, so one missing function doesn't stop the rest of the page. */
async function maybe<T>(read: Promise<T>): Promise<T | undefined> {
  try { return await read; } catch { return undefined; }
}

function withTimeout<T>(work: Promise<T>, label: string): Promise<T> {
  return Promise.race([
    work,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} did not answer in ${READ_TIMEOUT_MS / 1000} seconds.`)), READ_TIMEOUT_MS)),
  ]);
}

/** The default chain keeps its older settings (env addresses) for anything EVM_CHAINS_JSON doesn't list. */
function isHomeChain(chain: EvmChainConfig): boolean {
  return chain.default || chain.chainId === NETWORK.chainId;
}

/** Every contract this chain lists, in the page's order, with Quick Rounds per asset last. */
export function chainTargets(chain: EvmChainConfig, env: NodeJS.ProcessEnv = process.env): Target[] {
  const contracts = chain.contracts as Readonly<Record<string, string | undefined>>;
  const home = isHomeChain(chain);
  const fallback: Record<string, string | undefined> = home ? {
    marketManager: CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS || undefined,
    positionExchange: env.POSITION_EXCHANGE_ADDRESS,
    parlay: env.PARLAY_ADDRESS,
    rewardsPot: env.REWARDS_POT_ADDRESS,
  } : {};
  const targets: Target[] = [];
  for (const [key, name] of Object.entries(CONTRACT_LABELS)) {
    const address = asAddress(contracts[key] ?? fallback[key]);
    if (address) targets.push({ key, name, address });
  }
  const quick = new Map<QuickAsset, Address>();
  for (const asset of Object.keys(QUICK_ASSETS) as QuickAsset[]) {
    const address = asAddress(contracts[`quickRounds${asset}`]);
    if (address) quick.set(asset, address);
  }
  if (home) {
    for (const item of configuredQuickAssets(env)) {
      const address = asAddress(item.address);
      if (address && !quick.has(item.asset)) quick.set(item.asset, address);
    }
  }
  for (const [asset, address] of quick) targets.push({ key: `quickRounds${asset}`, name: `Quick Rounds ${asset}`, address });
  return targets;
}

async function readContractState(client: Client, target: Target, allowance: Address | null): Promise<ContractState> {
  const code = await maybe(client.getCode({ address: target.address }));
  const hasCode = Boolean(code && code !== "0x");
  const address = target.address;
  const [owner, pendingOwner, paused, gateway] = hasCode ? await Promise.all([
    maybe(client.readContract({ address, abi: OWNABLE_ABI, functionName: "owner" })),
    maybe(client.readContract({ address, abi: OWNABLE_ABI, functionName: "pendingOwner" })),
    maybe(client.readContract({ address, abi: OWNABLE_ABI, functionName: "paused" })),
    maybe(client.readContract({ address, abi: OWNABLE_ABI, functionName: "agentGateway" })),
  ]) : [undefined, undefined, undefined, undefined];
  const ownerAddress = nonZero(owner ?? null);
  const ownerCode = ownerAddress ? await maybe(client.getCode({ address: getAddress(ownerAddress) })) : undefined;
  return {
    key: target.key,
    name: target.name,
    address: target.address,
    hasCode,
    owner: ownerAddress,
    ownerIsContract: ownerAddress ? (ownerCode === undefined ? null : ownerCode !== "0x") : null,
    pendingOwner: nonZero(pendingOwner ?? null),
    paused: typeof paused === "boolean" ? paused : null,
    agentGateway: gateway === undefined ? null : (nonZero(gateway) ?? ""),
    expectedGateway: expectedGatewayFor(target.key, allowance),
  };
}

async function readValidatorChanges(client: Client, verify: Address, chainId: number, planned: readonly PlannedChange[]): Promise<PendingChange[]> {
  const changes: PendingChange[] = [];
  for (const seat of [0n, 1n, 2n, 3n, 4n]) {
    const next = nonZero(await maybe(client.readContract({ address: verify, abi: VERIFY_ABI, functionName: "pendingValidator", args: [seat] })) ?? null);
    if (!next) continue;
    const [current, effectiveAt] = await Promise.all([
      maybe(client.readContract({ address: verify, abi: VERIFY_ABI, functionName: "validators", args: [seat] })),
      maybe(client.readContract({ address: verify, abi: VERIFY_ABI, functionName: "pendingValidatorEffectiveAt", args: [seat] })),
    ]);
    changes.push({
      contract: "Verify", kind: "VALIDATOR", detail: `Validator seat ${Number(seat) + 1}`,
      current: nonZero(current ?? null), next, effectiveAt: isoFromSeconds(effectiveAt ?? null),
      planned: isPlannedChange(planned, chainId, "Verify", next),
    });
  }
  return changes;
}

async function readDisputes(client: Client, verify: Address): Promise<{ disputes: Dispute[]; check: ChainSecurity["disputeCheck"]; checked: number }> {
  const count = await maybe(client.readContract({ address: verify, abi: VERIFY_ABI, functionName: "questionCount" }));
  if (count === undefined) return { disputes: [], check: "unsupported", checked: 0 };
  const ids: bigint[] = [];
  for (let id = count; id >= 1n && ids.length < QUESTIONS_TO_CHECK; id -= 1n) ids.push(id);
  const disputes: Dispute[] = [];
  let failed = 0;
  for (let i = 0; i < ids.length; i += 10) {
    const batch = await Promise.all(ids.slice(i, i + 10).map(async (id) => ({
      id, question: await maybe(client.readContract({ address: verify, abi: VERIFY_ABI, functionName: "getQuestion", args: [id] })),
    })));
    for (const { id, question } of batch) {
      if (!question) { failed += 1; continue; }
      if (Number(question.status) !== STATUS_DISPUTED || !question.disputeFiledAt) continue;
      const votes = await maybe(client.readContract({ address: verify, abi: VERIFY_ABI, functionName: "votesCast", args: [id, DISPUTE_ROUND] }));
      disputes.push({ questionId: id.toString(), marketId: question.ref.toString(), votes: Number(votes ?? 0), ...disputeTimes(question.disputeFiledAt) });
    }
  }
  // An older Verify decodes no question at all with this layout.
  if (ids.length > 0 && failed === ids.length) return { disputes: [], check: "unsupported", checked: 0 };
  return { disputes, check: failed ? "failed" : "ok", checked: ids.length - failed };
}

async function readQuickRounds(client: Client, target: Target, chainId: number, planned: readonly PlannedChange[], paused: boolean | null, now: number): Promise<{ price: QuickPrice; pending: PendingChange | null }> {
  const asset = target.key.slice("quickRounds".length);
  const address = target.address;
  const [operator, pendingOperator, effectiveAt, lastTime, lastPrice] = await Promise.all([
    maybe(client.readContract({ address, abi: QUICK_ABI, functionName: "operator" })),
    maybe(client.readContract({ address, abi: QUICK_ABI, functionName: "pendingOperator" })),
    maybe(client.readContract({ address, abi: QUICK_ABI, functionName: "pendingOperatorEffectiveAt" })),
    maybe(client.readContract({ address, abi: QUICK_ABI, functionName: "lastRecordedTime" })),
    maybe(client.readContract({ address, abi: QUICK_ABI, functionName: "lastRecordedPrice" })),
  ]);
  const lastRecordedAt = isoFromSeconds(lastTime ?? null);
  const next = nonZero(pendingOperator ?? null);
  return {
    price: {
      asset, address: target.address, thinPair: THIN_QUICK_ASSETS.has(asset),
      lastPrice: lastPrice ? formatUsd8(lastPrice) : null,
      lastRecordedAt,
      paused,
      alerts: quickRoundAlerts({ lastRecordedAtMs: lastRecordedAt ? Date.parse(lastRecordedAt) : null, paused }, now),
    },
    pending: next ? {
      contract: target.name, kind: "OPERATOR", detail: "Price operator", current: nonZero(operator ?? null), next,
      effectiveAt: isoFromSeconds(effectiveAt ?? null), planned: isPlannedChange(planned, chainId, target.name, next),
    } : null,
  };
}

async function readRewardsWeeks(client: Client, pot: Address, chain: EvmChainConfig): Promise<RewardsWeek[]> {
  const decimals = Object.values(chain.tokens)[0]?.decimals ?? 18;
  const symbol = Object.values(chain.tokens)[0]?.symbol ?? "USDT";
  let rows: { week_id: string; root: string | null }[] = [];
  try {
    rows = (await database.query<{ week_id: string; root: string | null }>(
      `SELECT week_id::text, root FROM rewards_weeks WHERE chain_id = $1 AND status = 'POSTED' ORDER BY week_id DESC LIMIT 4`,
      [chain.chainId],
    )).rows;
  } catch {
    return []; // No rewards table yet: nothing has been posted on any chain.
  }
  const weeks: RewardsWeek[] = [];
  for (const row of rows) {
    const info = await maybe(client.readContract({ address: pot, abi: POT_ABI, functionName: "weekInfo", args: [BigInt(row.week_id)] }));
    if (!info || !info[3]) continue;
    const [root, total, , postedAt, cancelled] = info;
    const postedMs = Number(postedAt) * 1000;
    weeks.push({
      weekId: row.week_id,
      total: `${Number(formatUnits(total, decimals)).toLocaleString("en-US", { maximumFractionDigits: 2 })} ${symbol}`,
      postedAt: new Date(postedMs).toISOString(),
      cancellableUntil: new Date(postedMs + POT_CANCEL_WINDOW_MS).toISOString(),
      cancelled,
      rootMatches: row.root ? row.root.toLowerCase() === root.toLowerCase() : null,
    });
  }
  return weeks;
}

async function readChain(chain: EvmChainConfig, planned: readonly PlannedChange[], now: number): Promise<ChainSecurity> {
  const base: ChainSecurity = {
    key: chain.key, chainId: chain.chainId, name: chain.name, explorerUrl: chain.explorerUrl,
    readOk: true, readError: null, newReleaseDeployed: false, notDeployed: [],
    contracts: [], pending: [], disputes: [], disputeCheck: "none", questionsChecked: 0, quickRounds: [], rewardsWeeks: [],
  };
  const targets = chainTargets(chain);
  base.notDeployed = NEW_RELEASE_ONLY.filter((key) => !targets.some((target) => target.key === key)).map((key) => CONTRACT_LABELS[key]);
  try {
    const client = createEvmPublicClient(chain.chainId);
    const chainId = await withTimeout(client.getChainId(), `${chain.name}'s RPC`);
    if (chainId !== chain.chainId) throw new Error(`The RPC answered for chain ${chainId}, not ${chain.chainId}. Nothing was read.`);

    const allowanceTarget = targets.find((target) => target.key === "agentAllowance");
    const allowanceCode = allowanceTarget ? await maybe(client.getCode({ address: allowanceTarget.address })) : undefined;
    const allowance = allowanceTarget && allowanceCode && allowanceCode !== "0x" ? allowanceTarget.address : null;
    base.newReleaseDeployed = Boolean(allowance);

    base.contracts = await withTimeout(Promise.all(targets.map((target) => readContractState(client, target, allowance))), `${chain.name}'s contracts`);
    for (const contract of base.contracts) {
      if (contract.pendingOwner) {
        base.pending.push({
          contract: contract.name, kind: "OWNERSHIP", detail: "Ownership", current: contract.owner, next: contract.pendingOwner,
          effectiveAt: null, planned: isPlannedChange(planned, chain.chainId, contract.name, contract.pendingOwner),
        });
      }
    }

    // Verify: the chain's own entry, or the one the Markets contract points to.
    const manager = targets.find((target) => target.key === "marketManager")?.address;
    const verify = targets.find((target) => target.key === "verify")?.address
      ?? (manager ? asAddress(await maybe(client.readContract({ address: manager, abi: MANAGER_ABI, functionName: "verify" })) ?? null) : null);
    if (verify) {
      base.pending.push(...await withTimeout(readValidatorChanges(client, verify, chain.chainId, planned), `${chain.name}'s Verify`));
      const disputes = await withTimeout(readDisputes(client, verify), `${chain.name}'s disputes`);
      base.disputes = disputes.disputes;
      base.disputeCheck = disputes.check;
      base.questionsChecked = disputes.checked;
    }

    for (const target of targets.filter((item) => item.key.startsWith("quickRounds"))) {
      const paused = base.contracts.find((contract) => contract.key === target.key)?.paused ?? null;
      const { price, pending } = await withTimeout(readQuickRounds(client, target, chain.chainId, planned, paused, now), `${target.name}`);
      base.quickRounds.push(price);
      if (pending) base.pending.push(pending);
    }

    const pot = targets.find((target) => target.key === "rewardsPot")?.address;
    if (pot) base.rewardsWeeks = await withTimeout(readRewardsWeeks(client, pot, chain), `${chain.name}'s rewards pot`);
  } catch (error) {
    base.readOk = false;
    base.readError = error instanceof Error ? error.message.slice(0, 200) : "Could not read the chain.";
  }
  return base;
}

let cached: { at: number; report: SecurityReport } | null = null;

export async function getOwnerSecurity(now: number = Date.now()): Promise<SecurityReport> {
  if (cached && now - cached.at < CACHE_MS) return cached.report;
  const loaded = loadSecurityFindings();
  const planned = loaded.document?.plannedChanges ?? [];
  const chains = await Promise.all(getEnabledEvmChains().map((chain) => readChain(chain, planned, now)));
  const report: SecurityReport = {
    network: NETWORK.name,
    checkedAt: new Date(now).toISOString(),
    findingsSource: loaded.source,
    findingsError: loaded.error,
    audit: loaded.document?.audit ?? null,
    findings: loaded.document?.findings ?? [],
    keyHolders: loaded.document?.keyHolders ?? [],
    signOff: loaded.document?.signOff ?? [],
    chains,
  };
  cached = { at: now, report };
  return report;
}
