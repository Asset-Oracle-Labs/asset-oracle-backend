/**
 * Full security audit (12 Dec 2026), N5: on markets a player can move ("Can be influenced", deep audit D1), the stake
 * caps are kept by the website and the agent connector only. The contracts don't know them, so a stake sent straight
 * to the contract can go past them. Until the next contract version enforces the caps on-chain, the bot tells the
 * admin group whenever a labelled market holds more than the caps allow:
 *
 * - one wallet has staked more than the per-wallet cap on the market (from the indexed Staked events, which include
 *   stakes sent straight to the contract), once per wallet and market;
 * - the market holds more than the pool cap, both sides together (read from the contract), once per market.
 *
 * Neither can happen through the site or the agent connector, so each alert means someone went around them. The owner
 * decides what to do (watch the source, or cancel the market before it closes).
 */
import { formatUnits } from "viem";
import { escapeHtml } from "./botDigests.js";
import { influenceCaps, marketInfluence } from "./influenceableMarkets.js";

export type LabelledMarket = { marketId: string; question: string; rule: { sourceId?: unknown; metric?: unknown } | null };
export type WalletStake = { marketId: string; wallet: string; total: bigint };

export type LargeStakeFinding =
  | { type: "wallet"; marketId: string; question: string; note: string; wallet: string; amount: number; cap: number }
  | { type: "pool"; marketId: string; question: string; note: string; amount: number; cap: number };

const short = (wallet: string) => `${wallet.slice(0, 6)}…${wallet.slice(-4)}`;
const tokens = (value: bigint, decimals: number) => Number(formatUnits(value, decimals));
const shown = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 2 });

/** Pure: stakes over the caps on markets that carry the "Can be influenced" label. Ordinary markets are left out. */
export function largeStakeFindings(input: {
  markets: readonly LabelledMarket[];
  walletStakes: readonly WalletStake[];
  pools: ReadonlyMap<string, bigint>;
  decimals: number;
  env?: NodeJS.ProcessEnv;
}): LargeStakeFinding[] {
  const caps = influenceCaps(input.env);
  const out: LargeStakeFinding[] = [];
  for (const market of input.markets) {
    const influence = marketInfluence(market.rule, input.env);
    if (!influence) continue;
    const base = { marketId: market.marketId, question: market.question, note: influence.note };
    for (const stake of input.walletStakes) {
      if (stake.marketId !== market.marketId || !/^0x[0-9a-fA-F]{40}$/.test(stake.wallet)) continue;
      const amount = tokens(stake.total, input.decimals);
      if (amount > caps.maxStakePerWallet) out.push({ ...base, type: "wallet", wallet: stake.wallet.toLowerCase(), amount, cap: caps.maxStakePerWallet });
    }
    const pool = input.pools.get(market.marketId);
    if (pool !== undefined) {
      const amount = tokens(pool, input.decimals);
      if (amount > caps.maxPool) out.push({ ...base, type: "pool", amount, cap: caps.maxPool });
    }
  }
  return out;
}

/** Pure: the alert key, so each wallet (or each market's pool) is reported once. */
export function largeStakeKey(finding: LargeStakeFinding, chainId: number, manager: string): string {
  const where = `${chainId}:${manager.toLowerCase()}:${finding.marketId}`;
  return finding.type === "wallet" ? `large-stake:${where}:${finding.wallet}` : `large-pool:${where}`;
}

/** Pure: the admin group's message for one finding. */
export function largeStakeText(finding: LargeStakeFinding, symbol: string): string {
  const head = finding.type === "wallet"
    ? `Wallet <code>${short(finding.wallet)}</code> has staked ${shown(finding.amount)} ${escapeHtml(symbol)} on market #${finding.marketId}, over the ${finding.cap} per-wallet cap.`
    : `Market #${finding.marketId} now holds ${shown(finding.amount)} ${escapeHtml(symbol)}, over its ${finding.cap} cap for both sides together.`;
  return [
    "<b>⚠️ LARGE STAKE ON A MARKET PLAYERS CAN MOVE</b>",
    head,
    `<i>${escapeHtml(finding.question.slice(0, 200))}</i>`,
    escapeHtml(finding.note),
    "The site and the agent connector refuse stakes this large, so this went straight to the contract. The contract will enforce the caps in its next version.",
    "Check the market's source before it closes. If the number looks moved, the owner wallet can cancel the market and everyone is refunded.",
    ...(finding.type === "wallet" ? [`Wallet in full: <code>${finding.wallet}</code>`] : []),
  ].join("\n");
}

type Query = <T>(sql: string, values: unknown[]) => Promise<{ rows: T[] }>;

/**
 * One pass for one chain's market contract. Reads the labelled markets still open or closed in the last two days,
 * their pools from the contract and each wallet's stakes from the event index, then posts each new finding once.
 * A failed read skips only what it covers.
 */
export async function sendLargeStakeAlerts(scope: {
  chainId: number; manager: string; decimals: number; symbol: string;
  key: (key: string) => string; label: (html: string) => string;
}, deps: {
  query: Query;
  readPool: (marketId: string) => Promise<bigint>;
  notifyOnce: (key: string, text: string, audience: "admin") => Promise<boolean>;
  ownerTagLine: () => string;
}): Promise<number> {
  const manager = scope.manager.toLowerCase();
  const published = await deps.query<{ market_id: string; question: string; rule: unknown }>(
    `SELECT cp.market_id::text AS market_id, p.question, p."resolutionRule" AS rule
       FROM market_chain_publications cp
       JOIN market_proposals p ON p.id = cp.proposal_id
      WHERE cp.chain_id = $1 AND lower(cp.manager_address) = $2
        AND p."closesAt" > NOW() - INTERVAL '2 days'
        AND lower(p."resolutionRule"->>'sourceId') IN ('afriflux', 'assetclaw', 'assetchain', 'assetchain-network', 'wikipedia')
      ORDER BY cp.published_at DESC LIMIT 200`,
    [scope.chainId, manager],
  );
  const markets: LabelledMarket[] = published.rows
    .map((row) => ({ marketId: row.market_id, question: row.question, rule: (typeof row.rule === "string" ? JSON.parse(row.rule) : row.rule) as LabelledMarket["rule"] }))
    .filter((market) => marketInfluence(market.rule) !== null);
  if (markets.length === 0) return 0;

  const ids = markets.map((market) => market.marketId);
  const walletStakes = await deps.query<{ market_id: string; wallet: string; total: string }>(
    `SELECT market_id::text AS market_id, lower(wallet_address) AS wallet, SUM(gross_amount)::text AS total
       FROM onchain_stats_events
      WHERE chain_id = $1 AND lower(manager_address) = $2 AND event_name = 'Staked' AND wallet_address IS NOT NULL
        AND market_id::text = ANY($3::text[])
      GROUP BY market_id, lower(wallet_address)`,
    [scope.chainId, manager, ids],
  ).then((result) => result.rows.map((row) => ({ marketId: row.market_id, wallet: row.wallet, total: BigInt(row.total.split(".")[0] ?? "0") })))
    .catch(() => [] as WalletStake[]); // no event index on this server: pool checks still run

  const pools = new Map<string, bigint>();
  for (const id of ids) {
    try { pools.set(id, await deps.readPool(id)); } catch { /* checked again next pass */ }
  }

  let sent = 0;
  const tag = deps.ownerTagLine();
  for (const finding of largeStakeFindings({ markets, walletStakes, pools, decimals: scope.decimals })) {
    const text = scope.label(largeStakeText(finding, scope.symbol));
    if (await deps.notifyOnce(scope.key(largeStakeKey(finding, scope.chainId, manager)), tag ? `${text}\n${tag}` : text, "admin")) sent += 1;
  }
  return sent;
}
