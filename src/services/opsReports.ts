import { database } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { getFeeTokenDecimals } from "./feeToken.js";
import { currentManager, readManyPools } from "./crowdOdds.js";
import { sendDigestOnce } from "./botAlerts.js";
import { notifyOnce } from "./telegramNotifier.js";
import { readWalletGas } from "./opsMonitor.js";
import { adminCard, type Fact } from "./adminMessages.js";
import { formatShortLagos } from "./botDigests.js";

/**
 * Owner reports for Milestone 1: markets that should have settled but have not, and a short daily summary on
 * Telegram. Read-only; never throws.
 */

const HOUR = 3_600_000;
/** A market still open or closed this long after its resolution time is reported. */
export const UNSETTLED_AFTER_HOURS = 24;

type Row = { id: string; onchain_market_id: string; question: string; resolvesAt: Date };

/** Pure: which markets are overdue — still OPEN (0) or CLOSED (1) on-chain well after their resolution time. */
export function overdueMarkets<T extends { resolvesAt: Date; status: number | null }>(rows: readonly T[], now: number, afterHours = UNSETTLED_AFTER_HOURS): T[] {
  return rows.filter((row) => row.status !== null && (row.status === 0 || row.status === 1) && row.resolvesAt.getTime() <= now - afterHours * HOUR);
}

/** Tells the owner, once per market, about markets that have not settled a day after they should have. */
export async function reportUnsettledMarkets(now = Date.now()): Promise<number> {
  try {
    const manager = currentManager();
    if (!manager) return 0;
    const rows = await database.query<Row>(
      `SELECT id, onchain_market_id, question, "resolvesAt" FROM market_proposals
        WHERE status = 'APPROVED' AND onchain_chain_id = ${NETWORK.chainId} AND lower(onchain_manager_address) = $1
          AND onchain_market_id ~ '^[1-9][0-9]*$'
          AND "resolvesAt" <= NOW() - make_interval(hours => $2) AND "resolvesAt" >= NOW() - INTERVAL '30 days'
        ORDER BY "resolvesAt" ASC LIMIT 100`,
      [manager.toLowerCase(), UNSETTLED_AFTER_HOURS],
    );
    if (rows.rows.length === 0) return 0;
    const pools = await readManyPools(manager, rows.rows.map((row) => row.onchain_market_id));
    const overdue = overdueMarkets(rows.rows.map((row) => ({ ...row, resolvesAt: new Date(row.resolvesAt), status: pools.get(row.onchain_market_id)?.status ?? null })), now);
    return await sendDigestOnce(
      overdue,
      (row) => `unsettled:${manager.toLowerCase()}:${row.onchain_market_id}`,
      (group) => adminCard({
        icon: "⏰", title: `${group.length} market${group.length === 1 ? " has" : "s have"} not settled`,
        lines: [`More than ${UNSETTLED_AFTER_HOURS} hours have passed since the result was due.`],
        table: {
          columns: [{ header: "ID", width: 5 }, { header: "Result due", width: 11 }, { header: "Market", width: 24 }],
          rows: group.map((row) => [`#${row.onchain_market_id}`, formatShortLagos(new Date(row.resolvesAt).getTime()), row.question.slice(0, 120)]),
        },
        action: "Check the validators' votes in Verify and the bot's logs on Render.",
      }),
      "admin",
    );
  } catch (error) {
    console.warn("Unsettled-market check skipped:", error instanceof Error ? error.message : "unknown error");
    return 0;
  }
}

/** Pure: Lagos date and hour (UTC+1, no daylight saving). */
export function lagosNow(now: number): { date: string; hour: number } {
  const lagos = new Date(now + HOUR);
  return { date: lagos.toISOString().slice(0, 10), hour: lagos.getUTCHours() };
}

function amount(raw: string, decimals: number | null): string {
  if (decimals === null) return "—";
  const value = Number(BigInt(raw.split(".")[0])) / 10 ** decimals;
  return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

async function scalar(sql: string, params: unknown[] = []): Promise<string | null> {
  try {
    const result = await database.query<{ v: string | null }>(sql, params);
    return result.rows[0]?.v ?? null;
  } catch {
    return null; // a table that does not exist yet (feature not used) is left out of the summary
  }
}

/** The owner's daily summary text for the last 24 hours. */
export async function buildDailySummary(now = Date.now()): Promise<string> {
  const manager = currentManager()?.toLowerCase() ?? "";
  const decimals = getFeeTokenDecimals();
  const [predictions, volume, newWallets, settled, opened, apiRequests, paidWallets, gas] = await Promise.all([
    scalar(`SELECT COUNT(*)::text AS v FROM onchain_stats_events WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'Staked' AND block_timestamp >= NOW() - INTERVAL '24 hours'`, [NETWORK.chainId, manager]),
    scalar(`SELECT COALESCE(SUM(gross_amount), 0)::text AS v FROM onchain_stats_events WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'Staked' AND block_timestamp >= NOW() - INTERVAL '24 hours'`, [NETWORK.chainId, manager]),
    scalar(`SELECT COUNT(*)::text AS v FROM (SELECT wallet_address FROM onchain_stats_events WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'Staked' AND wallet_address IS NOT NULL GROUP BY wallet_address HAVING MIN(block_timestamp) >= NOW() - INTERVAL '24 hours') first_time`, [NETWORK.chainId, manager]),
    scalar(`SELECT COUNT(*)::text AS v FROM onchain_stats_events WHERE chain_id = $1 AND manager_address = $2 AND event_name = 'MarketFinalized' AND block_timestamp >= NOW() - INTERVAL '24 hours'`, [NETWORK.chainId, manager]),
    scalar(`SELECT COUNT(*)::text AS v FROM market_publish_attempts WHERE status = 'PUBLISHED' AND created_at >= NOW() - INTERVAL '24 hours'`),
    scalar(`SELECT COALESCE(SUM(requests), 0)::text AS v FROM api_key_usage WHERE day = CURRENT_DATE`),
    scalar(`SELECT COUNT(DISTINCT wallet_address)::text AS v FROM api_plan_payments WHERE expires_at > NOW()`),
    readWalletGas().catch(() => []),
  ]);
  const { date } = lagosNow(now);
  const facts: Fact[] = [];
  if (predictions !== null) {
    facts.push(["Predictions", predictions]);
    facts.push(["Volume", `${amount(volume ?? "0", decimals)} ${NETWORK.feeToken.symbol}`]);
  }
  if (newWallets !== null) facts.push(["New wallets", newWallets]);
  facts.push(["Markets opened", opened ?? "—"]);
  facts.push(["Markets settled", settled ?? "—"]);
  if (apiRequests !== null) facts.push(["API requests today", apiRequests]);
  if (apiRequests !== null) facts.push(["Paid API plans", paidWallets ?? "0"]);
  const known = gas.filter((wallet) => wallet.balanceRwa !== null);
  const low = known.filter((wallet) => wallet.lowGas).length;
  return adminCard({
    icon: "📊", title: `Daily summary, ${date}`,
    lines: [
      "The last 24 hours.",
      predictions === null ? "On-chain figures appear once the stats indexer is switched on." : null,
    ],
    facts,
    table: known.length > 0 ? {
      columns: [{ header: "Wallet", width: 14 }, { header: "Gas (RWA)", width: 9 }, { header: "Days left", width: 9 }],
      rows: [...known]
        .sort((a, b) => Number(a.balanceRwa) - Number(b.balanceRwa))
        .map((wallet) => [`${wallet.lowGas ? "⚠️ " : ""}${wallet.label}`, Number(wallet.balanceRwa).toFixed(3), wallet.daysLeft !== null ? `~${wallet.daysLeft}` : "—"]),
    } : undefined,
    action: low > 0 ? `${low} wallet${low === 1 ? " is" : "s are"} low on gas. Send RWA to ${low === 1 ? "it" : "them"}.` : undefined,
  });
}

/** At SUMMARY_HOUR Lagos time (default 21:00) or later, once a day. */
export async function sendDailySummary(now = Date.now(), env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const hour = Math.min(23, Math.max(0, Math.trunc(Number(env.OWNER_SUMMARY_HOUR_LAGOS ?? "21")) || 21));
  const clock = lagosNow(now);
  if (env.OWNER_DAILY_SUMMARY === "false" || clock.hour < hour) return false;
  try {
    await notifyOnce(`daily-summary:${clock.date}`, await buildDailySummary(now), "admin");
    return true;
  } catch (error) {
    console.warn("Daily summary skipped:", error instanceof Error ? error.message : "unknown error");
    return false;
  }
}

