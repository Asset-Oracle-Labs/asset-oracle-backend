import {
  createPublicClient, decodeEventLog, fallback, getAddress, http, parseAbi, parseAbiItem,
  type Abi, type Address, type Log, type PublicClient,
} from "viem";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { EVM_CHAINS, type EvmChainConfig } from "../config/chainRegistry.js";
import { getPaidSubmissionConfig } from "./paidSubmissionConfig.js";
import { quickContracts } from "./quickRoundsPoints.js";
import { QUICK_ASSETS, type QuickAsset } from "./quickRoundsPrice.js";
import { keeperAddresses } from "./v6Keeper.js";
import { ensureSchema } from "./schemaSetup.js";
import {
  buildFeeLines, chainTotals, exchangeFeeRecipient, managerFeeEntries,
  type Amount, type ContractInfo, type FeeEntry, type FeeLine, type FeeRow, type ManagerLog, type TokenInfo, type TransferLog,
} from "./platformFeesLedger.js";

/**
 * Owner only: every fee the platform charges on this backend's network, per chain, and the wallets it went to
 * (owner's request, 12 Dec 2026). The testnet backend reports the testnet; the mainnet backend reports Asset Chain,
 * BNB Smart Chain and Base. Fee events are read from the chains a little at a time into platform_fee_events, so the
 * page fills in over a few minutes the first time and stays current after that. Read-only: it never sends anything.
 */

const managerEvents = parseAbi([
  "event Credited(address indexed account, address indexed token, uint256 amount)",
  "event TradingFeesReleased(uint256 indexed marketId, uint256 amount)",
  "event CreatorFeePaid(uint256 indexed marketId, address indexed creator, uint256 amount)",
  "event FeesDistributed(uint256 indexed marketId, uint256 validatorAmount, uint256 treasuryAmount)",
  "event DisputeBondForfeited(uint256 indexed marketId, address indexed disputant, uint256 amount)",
  "event DisputeBondReturned(uint256 indexed marketId, address indexed disputant, uint256 amount)",
  "event SettlementDustSwept(uint256 indexed marketId, uint256 amount)",
]);
const exchangeEvents = parseAbi([
  "event OrderFilled(uint256 indexed orderId, uint256 indexed marketId, address indexed taker, uint256 amount, uint256 paid, uint256 fee)",
]);
const quickEvents = parseAbi([
  "event Claimed(uint64 indexed round, address indexed account, uint256 payout, uint256 fee, bool refund)",
  "event FeesWithdrawn(address indexed treasury, uint256 amount)",
]);
const escrowEvents = parseAbi([
  "event ProposalFeeEscrowed(bytes32 indexed proposalId, address indexed payer, uint256 amount)",
  "event ProposalFeeReleased(bytes32 indexed proposalId, address indexed payer, address indexed treasury, uint256 amount, address reviewer)",
  "event ProposalFeeRefunded(bytes32 indexed proposalId, address indexed payer, uint256 amount, address reviewer)",
  "event ProposalFeeReclaimed(bytes32 indexed proposalId, address indexed payer, uint256 amount)",
]);
const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const views = parseAbi([
  "function treasury() view returns (address)",
  "function validatorRewardPool() view returns (address)",
  "function settlementFeeBps() view returns (uint256)",
  "function feeBps() view returns (uint256)",
  "function feesOwed() view returns (uint256)",
  "function token() view returns (address)",
  "function usdc() view returns (address)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
]);

type ScanKind = "markets" | "exchange" | "quick-rounds" | "proposal-escrow";
type PlannedContract = { kind: ScanKind; address: Address; name?: string; startBlock: bigint | null };
type PlannedChain = {
  chainId: number;
  name: string;
  confirmations: number;
  client: PublicClient;
  contracts: PlannedContract[];
  apiPlanTreasury: string | null;
  feeToken: { address: string; symbol: string; decimals: number | null } | null;
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const asAddress = (value: string | null | undefined): Address | null => (value && ADDRESS.test(value.trim()) ? getAddress(value.trim()) : null);
const block = (value: unknown): bigint | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? BigInt(value)
  : typeof value === "string" && /^\d+$/.test(value.trim()) ? BigInt(value.trim()) : null);

/** The chains this backend reports, with every fee contract it knows of on each. */
export function plannedChains(env: NodeJS.ProcessEnv = process.env): PlannedChain[] {
  const paid = getPaidSubmissionConfig(env);
  const exchangeEnv = keeperAddresses(env).exchange;
  const legacyStart = block(env.ASSET_ORACLE_INDEXER_START_BLOCK);
  const homeChainId = NETWORK.chainId;
  const useRegistry = Boolean(env.EVM_CHAINS_JSON?.trim()) && NETWORK.name === "mainnet";
  const chains: EvmChainConfig[] = useRegistry ? EVM_CHAINS.filter((chain) => chain.enabled) : [];
  const out: PlannedChain[] = [];

  const homeExtras = (list: PlannedContract[]) => {
    for (const { asset, address } of quickContracts(env)) {
      const at = asAddress(address);
      const upper = asset === "BTC" ? "" : `_${asset}`;
      if (at) list.push({ kind: "quick-rounds", address: at, name: QUICK_ASSETS[asset as QuickAsset]?.name ?? asset, startBlock: block(env[`QUICK_ROUNDS${upper}_START_BLOCK`]) });
    }
    if (paid.escrowAddress && paid.chainId === homeChainId) list.push({ kind: "proposal-escrow", address: paid.escrowAddress, startBlock: null });
    if (exchangeEnv) list.push({ kind: "exchange", address: exchangeEnv, startBlock: null });
  };
  const dedupe = (list: PlannedContract[]) => {
    const seen = new Set<string>();
    return list.filter((item) => {
      const key = `${item.kind}:${item.address.toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  if (chains.length === 0) {
    const list: PlannedContract[] = [];
    const manager = asAddress(CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS);
    if (manager) list.push({ kind: "markets", address: manager, startBlock: legacyStart });
    homeExtras(list);
    out.push({
      chainId: homeChainId, name: NETWORK.chainName, confirmations: 3,
      client: createPublicClient({ transport: http(getRpcUrl(env), { timeout: 20_000 }) }) as unknown as PublicClient,
      contracts: dedupe(list),
      apiPlanTreasury: NETWORK.name === "mainnet" && paid.chainId === homeChainId ? paid.treasuryAddress : null,
      feeToken: { address: NETWORK.feeToken.address, symbol: NETWORK.feeToken.symbol, decimals: NETWORK.feeToken.decimals ?? null },
    });
    return out;
  }

  for (const chain of chains) {
    const list: PlannedContract[] = [];
    const home = chain.chainId === homeChainId;
    const starts = chain.deploymentBlocks;
    const manager = asAddress(chain.contracts.marketManager) ?? (home ? asAddress(CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS) : null);
    if (manager) list.push({ kind: "markets", address: manager, startBlock: block(starts.marketManager) ?? (home ? legacyStart : null) });
    const exchange = asAddress(chain.contracts.positionExchange);
    if (exchange) list.push({ kind: "exchange", address: exchange, startBlock: block(starts.positionExchange) });
    const quick = asAddress(chain.contracts.quickRounds);
    if (quick) list.push({ kind: "quick-rounds", address: quick, name: "Bitcoin", startBlock: block(starts.quickRounds) });
    const escrow = asAddress(chain.contracts.proposalEscrow);
    if (escrow) list.push({ kind: "proposal-escrow", address: escrow, startBlock: block(starts.proposalEscrow) });
    if (home) homeExtras(list);
    const token = Object.values(chain.tokens)[0] ?? null;
    out.push({
      chainId: chain.chainId, name: chain.name, confirmations: chain.confirmations,
      client: createPublicClient({ transport: fallback(chain.rpcUrls.map((url) => http(url, { timeout: 20_000, retryCount: 1 }))) }) as unknown as PublicClient,
      contracts: dedupe(list),
      apiPlanTreasury: paid.chainId === chain.chainId ? paid.treasuryAddress : null,
      feeToken: token ? { address: token.address, symbol: token.symbol, decimals: token.decimals } : null,
    });
  }
  return out;
}

async function createTables(): Promise<void> {
  await database.query(`CREATE TABLE IF NOT EXISTS platform_fee_events (
    chain_id INTEGER NOT NULL, contract TEXT NOT NULL, kind TEXT NOT NULL, recipient TEXT NOT NULL, token TEXT NOT NULL,
    amount NUMERIC(78, 0) NOT NULL, tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, sub_index INTEGER NOT NULL,
    block_number BIGINT NOT NULL, block_timestamp TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (chain_id, contract, tx_hash, log_index, sub_index))`);
  await database.query("CREATE INDEX IF NOT EXISTS platform_fee_events_chain_idx ON platform_fee_events (chain_id, contract)");
  await database.query(`CREATE TABLE IF NOT EXISTS platform_fee_cursors (
    chain_id INTEGER NOT NULL, contract TEXT NOT NULL, kind TEXT NOT NULL, last_scanned_block BIGINT NOT NULL,
    PRIMARY KEY (chain_id, contract))`);
}
const ensureTables = () => ensureSchema("platform-fees", createTables);

/** Where a contract was deployed: its configured block, else a search of when its code first appears, else null. */
async function deploymentBlock(client: PublicClient, address: Address, head: bigint): Promise<bigint | null> {
  try {
    if (!(await client.getCode({ address, blockNumber: head }))) return null;
    let lo = 0n;
    let hi = head;
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      const code = await client.getCode({ address, blockNumber: mid });
      if (code && code !== "0x") hi = mid; else lo = mid + 1n;
    }
    return lo;
  } catch {
    return null; // The RPC keeps no old state: fall back to the configured start.
  }
}

const MAX_RANGE = (() => {
  const raw = Number(process.env.PLATFORM_FEES_BLOCKS_PER_CALL);
  return BigInt(Number.isSafeInteger(raw) && raw >= 10 && raw <= 100_000 ? raw : 2_000);
})();
const MIN_RANGE = 25n;

function eventsFor(kind: ScanKind): Abi {
  if (kind === "markets") return managerEvents;
  if (kind === "exchange") return exchangeEvents;
  if (kind === "quick-rounds") return quickEvents;
  return escrowEvents;
}

type Decoded = { eventName: string; args: Record<string, unknown>; log: Log };

function decode(kind: ScanKind, logs: readonly Log[]): Decoded[] {
  const abi = eventsFor(kind);
  const out: Decoded[] = [];
  for (const log of logs) {
    try {
      const event = decodeEventLog({ abi, data: log.data, topics: log.topics });
      if (!event.eventName) continue;
      out.push({ eventName: event.eventName, args: event.args as unknown as Record<string, unknown>, log });
    } catch { /* not one of ours */ }
  }
  return out;
}

async function readAddress(client: PublicClient, address: Address, fn: "treasury" | "validatorRewardPool" | "token" | "usdc"): Promise<string | null> {
  try { return ((await client.readContract({ address, abi: views, functionName: fn })) as string).toLowerCase(); } catch { return null; }
}
async function readNumber(client: PublicClient, address: Address, fn: "settlementFeeBps" | "feeBps" | "feesOwed"): Promise<bigint | null> {
  try { return (await client.readContract({ address, abi: views, functionName: fn })) as bigint; } catch { return null; }
}

/** Turns one batch of logs into fee entries for the contract. */
async function entriesFor(chain: PlannedChain, contract: PlannedContract, logs: readonly Log[], live: { treasury: string | null; token: string | null }): Promise<FeeEntry[]> {
  const decoded = decode(contract.kind, logs);
  const at = (d: Decoded) => ({ txHash: (d.log.transactionHash ?? "0x").toLowerCase(), logIndex: d.log.logIndex ?? 0, blockNumber: (d.log.blockNumber ?? 0n).toString() });
  const treasury = live.treasury ?? "unknown";
  const token = live.token ?? chain.feeToken?.address.toLowerCase() ?? "unknown";
  if (contract.kind === "markets") {
    const managerLogs = decoded.map((d): ManagerLog => {
      const base = { txHash: at(d).txHash, logIndex: at(d).logIndex, blockNumber: d.log.blockNumber ?? 0n };
      const a = d.args;
      switch (d.eventName) {
        case "Credited": return { name: "Credited", account: String(a.account), token: String(a.token), amount: a.amount as bigint, ...base };
        case "TradingFeesReleased": return { name: "TradingFeesReleased", amount: a.amount as bigint, ...base };
        case "CreatorFeePaid": return { name: "CreatorFeePaid", creator: String(a.creator), amount: a.amount as bigint, ...base };
        case "FeesDistributed": return { name: "FeesDistributed", validatorAmount: a.validatorAmount as bigint, treasuryAmount: a.treasuryAmount as bigint, ...base };
        case "DisputeBondForfeited": return { name: "DisputeBondForfeited", amount: a.amount as bigint, ...base };
        case "DisputeBondReturned": return { name: "DisputeBondReturned", ...base };
        default: return { name: "SettlementDustSwept", amount: a.amount as bigint, ...base };
      }
    });
    return managerFeeEntries(managerLogs, { treasury, token });
  }
  const out: FeeEntry[] = [];
  for (const d of decoded) {
    const where = at(d);
    const a = d.args;
    if (contract.kind === "exchange") {
      const fee = a.fee as bigint;
      if (fee <= 0n) continue;
      let recipient: string | null = null;
      try {
        const receipt = await chain.client.getTransactionReceipt({ hash: d.log.transactionHash! });
        const transfers: TransferLog[] = [];
        for (const log of receipt.logs) {
          try {
            const t = decodeEventLog({ abi: [transferEvent], data: log.data, topics: log.topics });
            transfers.push({ token: log.address, from: String(t.args.from), to: String(t.args.to), value: t.args.value, logIndex: log.logIndex ?? 0 });
          } catch { /* not a transfer */ }
        }
        recipient = exchangeFeeRecipient(transfers, where.logIndex, fee, token);
      } catch { /* receipt unavailable: use the treasury now */ }
      out.push({ kind: "exchange", recipient: recipient ?? treasury, token, amount: fee.toString(), ...where, subIndex: 0 });
    } else if (contract.kind === "quick-rounds") {
      if (d.eventName === "Claimed") {
        const fee = a.fee as bigint;
        if (fee > 0n) out.push({ kind: "quick-rounds-charged", recipient: contract.address.toLowerCase(), token, amount: fee.toString(), ...where, subIndex: 0 });
      } else {
        out.push({ kind: "quick-rounds-sent", recipient: String(a.treasury).toLowerCase(), token, amount: (a.amount as bigint).toString(), ...where, subIndex: 0 });
      }
    } else {
      const amount = (a.amount as bigint).toString();
      if (d.eventName === "ProposalFeeEscrowed") out.push({ kind: "proposal-escrowed", recipient: contract.address.toLowerCase(), token, amount, ...where, subIndex: 0 });
      else if (d.eventName === "ProposalFeeReleased") out.push({ kind: "proposal-kept", recipient: String(a.treasury).toLowerCase(), token, amount, ...where, subIndex: 0 });
      else out.push({ kind: "proposal-returned", recipient: String(a.payer).toLowerCase(), token, amount, ...where, subIndex: 0 });
    }
  }
  return out;
}

/** Reads forward from the cursor until caught up or out of time. Never throws; returns a problem in words, if any. */
async function scanContract(chain: PlannedChain, contract: PlannedContract, head: bigint, deadline: number): Promise<string | null> {
  const key = contract.address.toLowerCase();
  let cursor = await database.query<{ last_scanned_block: string }>(
    "SELECT last_scanned_block::text FROM platform_fee_cursors WHERE chain_id = $1 AND contract = $2", [chain.chainId, key]);
  if (!cursor.rows[0]) {
    const start = contract.startBlock ?? await deploymentBlock(chain.client, contract.address, head)
      ?? chain.contracts.find((c) => c.kind === "markets")?.startBlock ?? null;
    if (start === null) return "start block unknown";
    await database.query(
      "INSERT INTO platform_fee_cursors (chain_id, contract, kind, last_scanned_block) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
      [chain.chainId, key, contract.kind, (start > 0n ? start - 1n : 0n).toString()]);
    cursor = await database.query("SELECT last_scanned_block::text FROM platform_fee_cursors WHERE chain_id = $1 AND contract = $2", [chain.chainId, key]);
  }
  let last = BigInt(cursor.rows[0]!.last_scanned_block);
  const live = {
    treasury: await readAddress(chain.client, contract.address, "treasury"),
    token: contract.kind === "proposal-escrow"
      ? (await readAddress(chain.client, contract.address, "token")) ?? (await readAddress(chain.client, contract.address, "usdc"))
      : contract.kind === "markets" ? chain.feeToken?.address.toLowerCase() ?? null : await readAddress(chain.client, contract.address, "token"),
  };
  let range = MAX_RANGE;
  const times = new Map<bigint, Date>();
  while (last < head && Date.now() < deadline) {
    const from = last + 1n;
    const to = from + range - 1n < head ? from + range - 1n : head;
    let logs: Log[];
    try {
      // Every log of the contract in the range; decode() keeps only the fee events.
      logs = await chain.client.getLogs({ address: contract.address, fromBlock: from, toBlock: to });
    } catch (error) {
      if (range > MIN_RANGE) { range = range / 2n; continue; }
      return `couldn't read its history (${error instanceof Error ? error.message.slice(0, 80) : "RPC error"})`;
    }
    const entries = await entriesFor(chain, contract, logs, live);
    for (const entry of entries) {
      const n = BigInt(entry.blockNumber);
      if (!times.has(n)) times.set(n, new Date(Number((await chain.client.getBlock({ blockNumber: n })).timestamp) * 1000));
    }
    const db = await database.connect();
    try {
      await db.query("BEGIN");
      for (const e of entries) {
        await db.query(
          `INSERT INTO platform_fee_events (chain_id, contract, kind, recipient, token, amount, tx_hash, log_index, sub_index, block_number, block_timestamp)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT DO NOTHING`,
          [chain.chainId, key, e.kind, e.recipient, e.token, e.amount, e.txHash, e.logIndex, e.subIndex, e.blockNumber, times.get(BigInt(e.blockNumber))]);
      }
      await db.query("UPDATE platform_fee_cursors SET last_scanned_block = $3 WHERE chain_id = $1 AND contract = $2", [chain.chainId, key, to.toString()]);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      return `couldn't save its fees (${error instanceof Error ? error.message.slice(0, 80) : "database error"})`;
    } finally {
      db.release();
    }
    last = to;
    if (range < MAX_RANGE) range = range * 2n > MAX_RANGE ? MAX_RANGE : range * 2n;
  }
  return null;
}

const problems = new Map<string, string>();
let scanning: Promise<void> | null = null;
let lastScan = 0;

/** One pass over every chain (chains in parallel), for at most `budgetMs`. Single flight; at most every 30 s. */
export function scanPlatformFees(budgetMs = 120_000, now = Date.now()): Promise<void> {
  if (scanning) return scanning;
  if (now - lastScan < 30_000) return Promise.resolve();
  lastScan = now;
  const deadline = now + budgetMs;
  scanning = (async () => {
    try {
      await ensureTables();
      await Promise.all(plannedChains().map(async (chain) => {
        let head: bigint;
        try {
          head = (await chain.client.getBlockNumber()) - BigInt(chain.confirmations);
        } catch {
          problems.set(`${chain.chainId}`, "Its RPC didn't answer, so new fees aren't read for now.");
          return;
        }
        problems.delete(`${chain.chainId}`);
        for (const contract of chain.contracts) {
          const problem = await scanContract(chain, contract, head, deadline).catch((error) => `scan failed (${error instanceof Error ? error.message.slice(0, 80) : "error"})`);
          const key = `${chain.chainId}:${contract.address.toLowerCase()}`;
          if (problem) problems.set(key, problem); else problems.delete(key);
        }
      }));
    } catch (error) {
      console.error("Platform fee scan failed:", error instanceof Error ? error.message : "Unknown error");
    } finally {
      scanning = null;
    }
  })();
  return scanning;
}

const tokenCache = new Map<string, TokenInfo>();
async function tokenInfo(chain: PlannedChain, token: string): Promise<TokenInfo> {
  const key = `${chain.chainId}:${token}`;
  const cached = tokenCache.get(key);
  if (cached) return cached;
  let info: TokenInfo | null = null;
  if (chain.feeToken && chain.feeToken.address.toLowerCase() === token && chain.feeToken.decimals !== null) {
    info = { symbol: chain.feeToken.symbol, decimals: chain.feeToken.decimals };
  } else if (ADDRESS.test(token)) {
    try {
      const [decimals, symbol] = await Promise.all([
        chain.client.readContract({ address: token as Address, abi: views, functionName: "decimals" }),
        chain.client.readContract({ address: token as Address, abi: views, functionName: "symbol" }),
      ]);
      info = { symbol: String(symbol), decimals: Number(decimals) };
    } catch { /* below */ }
  }
  if (!info) return { symbol: chain.feeToken?.symbol ?? "tokens", decimals: chain.feeToken?.decimals ?? 18 };
  tokenCache.set(key, info);
  return info;
}

export type ChainFees = {
  chainId: number;
  name: string;
  upToDate: boolean;
  problems: string[];
  lines: FeeLine[];
  totals: { allTime: Amount[]; last30Days: Amount[] };
};
export type PlatformFeesReport = { network: "testnet" | "mainnet"; generatedAt: string; chains: ChainFees[] };

/** Owner only: the whole report. Waits up to `waitMs` for new fees to be read, then answers with what it has. */
export async function getPlatformFeesReport(waitMs = 8_000, now = Date.now()): Promise<PlatformFeesReport> {
  await ensureTables();
  const scan = scanPlatformFees(120_000, now);
  await Promise.race([scan, new Promise((resolve) => setTimeout(resolve, waitMs))]);
  const chains = await Promise.all(plannedChains().map(async (chain): Promise<ChainFees> => {
    const rows = (await database.query<{ contract: string; kind: FeeRow["kind"]; recipient: string; token: string; amount: string; at: Date }>(
      `SELECT contract, kind, recipient, token, amount::text, block_timestamp AS at FROM platform_fee_events WHERE chain_id = $1`, [chain.chainId])).rows
      .map((row): FeeRow => ({ ...row, at: new Date(row.at).getTime() }));
    const cursors = new Map((await database.query<{ contract: string; last_scanned_block: string }>(
      "SELECT contract, last_scanned_block::text FROM platform_fee_cursors WHERE chain_id = $1", [chain.chainId])).rows.map((r) => [r.contract, BigInt(r.last_scanned_block)]));
    let head: bigint | null = null;
    try { head = (await chain.client.getBlockNumber()) - BigInt(chain.confirmations); } catch { /* unknown */ }

    const contracts: ContractInfo[] = await Promise.all(chain.contracts.map(async (c): Promise<ContractInfo> => {
      const info: ContractInfo = { kind: c.kind, address: c.address, name: c.name, treasury: await readAddress(chain.client, c.address, "treasury") };
      if (c.kind === "markets") {
        info.validatorPool = await readAddress(chain.client, c.address, "validatorRewardPool");
        const bps = await readNumber(chain.client, c.address, "settlementFeeBps");
        info.settlementFeeBps = bps === null ? null : Number(bps);
      } else if (c.kind === "exchange" || c.kind === "quick-rounds") {
        const bps = await readNumber(chain.client, c.address, "feeBps");
        info.feeBps = bps === null ? null : Number(bps);
      }
      if (c.kind === "quick-rounds") {
        const owed = await readNumber(chain.client, c.address, "feesOwed");
        info.heldNow = owed === null ? null : owed.toString();
        info.token = await readAddress(chain.client, c.address, "token");
      }
      if (c.kind === "proposal-escrow") {
        const mine = rows.filter((row) => row.contract === c.address.toLowerCase());
        const sum = (kind: FeeRow["kind"]) => mine.filter((row) => row.kind === kind).reduce((acc, row) => acc + BigInt(row.amount), 0n);
        const held = sum("proposal-escrowed") - sum("proposal-kept") - sum("proposal-returned");
        info.heldNow = held > 0n ? held.toString() : "0";
        info.token = mine[0]?.token ?? null;
      }
      return info;
    }));

    if (chain.apiPlanTreasury) {
      try {
        const plans = await database.query<{ tx_hash: string; token_address: string; amount_atomic: string; paid_at: Date }>(
          "SELECT tx_hash, token_address, amount_atomic, paid_at FROM api_plan_payments WHERE chain_id = $1", [chain.chainId]);
        for (const p of plans.rows) {
          rows.push({ contract: "api-plans", kind: "api-plan", recipient: chain.apiPlanTreasury.toLowerCase(), token: p.token_address.toLowerCase(), amount: p.amount_atomic, at: new Date(p.paid_at).getTime() });
        }
      } catch { /* no plan payments table yet */ }
      contracts.push({ kind: "api-plans", address: "api-plans", treasury: chain.apiPlanTreasury });
    }

    const tokens = new Map<string, TokenInfo>();
    for (const token of new Set([...rows.map((row) => row.token), ...contracts.map((c) => c.token).filter((t): t is string => Boolean(t))])) {
      tokens.set(token, await tokenInfo(chain, token));
    }
    const lines = buildFeeLines({ rows, contracts, tokens, now });
    const chainProblems = [...problems.entries()]
      .filter(([key]) => key === `${chain.chainId}` || key.startsWith(`${chain.chainId}:`))
      .map(([key, problem]) => {
        if (key === `${chain.chainId}`) return problem;
        const address = key.split(":")[1];
        const which = chain.contracts.find((c) => c.address.toLowerCase() === address);
        return `${which?.kind ?? "contract"} ${address.slice(0, 6)}…${address.slice(-4)}: ${problem}`;
      });
    if (chain.contracts.length === 0) chainProblems.push("No fee contracts are configured for this chain on this backend.");
    const upToDate = head !== null && chain.contracts.every((c) => (cursors.get(c.address.toLowerCase()) ?? -1n) >= head! - 10n);
    return { chainId: chain.chainId, name: chain.name, upToDate, problems: chainProblems, lines, totals: chainTotals(lines) };
  }));
  return { network: NETWORK.name === "mainnet" ? "mainnet" : "testnet", generatedAt: new Date(now).toISOString(), chains };
}
