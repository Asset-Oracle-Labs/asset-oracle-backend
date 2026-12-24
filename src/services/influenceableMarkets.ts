/**
 * Markets whose deciding number a player can move with their own money or traffic (deep security audit D1,
 * 12 Dec 2026). A fair settlement process can't fix a number that was bought, so these markets carry a
 * "can be influenced" label and low stake caps, kept well below what moving the number would pay.
 *
 * - AfriFlux money in and wallets: depositing your own stablecoins, or depositing from many wallets, moves the figure.
 * - AssetClaw (Asset Chain tokens and NFTs): trading or minting yourself moves volume, trades, sales, mints and the
 *   chain Pulse; buying or selling into a thin pool moves the price.
 * - Asset Chain token pool readings (price, volume, market cap) and token transfer counts: a thin pool or cheap
 *   transfers move them.
 * - Wikipedia page views: traffic bots can add views.
 * - Asset Chain network figures: cheap transactions add to the day's count, trading with oneself adds DEX volume, and
 *   parking money in the chain's few pools moves its value locked.
 *
 * The caps are enforced by the website and the agent connector before a stake is prepared. The contracts don't know
 * about them, so a stake sent straight to the contract can still pass; the caps keep ordinary play small on these
 * markets.
 */

export type InfluenceKind = "deposits" | "own-trading" | "thin-price" | "transfers" | "page-views";

export type MarketInfluence = {
  kind: InfluenceKind;
  /** One plain sentence for the market page: how a player could move the number. */
  note: string;
  /** Most one wallet may stake on this market, in whole tokens. */
  maxStakePerWallet: number;
  /** Most the whole market may hold, both sides together, in whole tokens. */
  maxPool: number;
};

const NOTES: Record<InfluenceKind, string> = {
  deposits: "A player could move this figure by depositing their own money, or depositing from many wallets.",
  "own-trading": "A player could move this figure by trading with themselves.",
  "thin-price": "This token trades thinly, so a single buy or sell can move its price.",
  transfers: "A player could move this count by sending many cheap transfers.",
  "page-views": "Automated traffic can add page views.",
};

const ASSET_CHAIN_POOL_PRICE_METRICS = new Set(["price_usd", "market_cap_usd"]);
const ASSET_CHAIN_POOL_ACTIVITY_METRICS = new Set(["volume_24h_usd"]);
// Mints, the chain Pulse and whale trades move with on-chain activity a player can make themselves.
const ASSETCLAW_ACTIVITY_METRICS = /volume|trades|sales|txns|holders|mints|pulse/i;

/** Pure: how a player could move this market's deciding number, or null when they can't (within reason). */
export function influenceKind(rule: { sourceId?: unknown; metric?: unknown } | null | undefined): InfluenceKind | null {
  const source = typeof rule?.sourceId === "string" ? rule.sourceId.trim().toLowerCase() : "";
  const metric = typeof rule?.metric === "string" ? rule.metric.trim() : "";
  if (!source) return null;
  if (source === "afriflux") return "deposits";
  if (source === "wikipedia") return "page-views";
  if (source === "assetclaw") return ASSETCLAW_ACTIVITY_METRICS.test(metric) ? "own-trading" : "thin-price";
  // Asset Chain network markets (25 Dec 2026): cheap transactions add to the count; trading with oneself adds DEX
  // volume; parking money in the chain's pools moves its value locked.
  if (source === "assetchain-network") return metric === "dex_volume_usd" ? "own-trading" : metric === "tvl_usd" ? "deposits" : "transfers";
  if (source === "assetchain") {
    if (ASSET_CHAIN_POOL_PRICE_METRICS.has(metric)) return "thin-price";
    if (ASSET_CHAIN_POOL_ACTIVITY_METRICS.has(metric)) return "own-trading";
    if (metric === "transfers_24h") return "transfers";
  }
  return null;
}

function wholeTokens(value: string | undefined, fallback: number): number {
  const parsed = Number(value?.trim());
  return Number.isFinite(parsed) && parsed >= 2 && parsed <= 1_000_000 ? Math.floor(parsed) : fallback;
}

/** Defaults proposed with the audit fix; the owner can change them in the server settings. */
export const DEFAULT_MAX_STAKE_PER_WALLET = 25;
export const DEFAULT_MAX_POOL = 250;

export function influenceCaps(env: NodeJS.ProcessEnv = process.env): { maxStakePerWallet: number; maxPool: number } {
  const maxStakePerWallet = wholeTokens(env.INFLUENCEABLE_MAX_STAKE_PER_WALLET, DEFAULT_MAX_STAKE_PER_WALLET);
  const maxPool = Math.max(maxStakePerWallet, wholeTokens(env.INFLUENCEABLE_MAX_POOL, DEFAULT_MAX_POOL));
  return { maxStakePerWallet, maxPool };
}

/** The label and caps for a market, or null for an ordinary market. */
export function marketInfluence(rule: { sourceId?: unknown; metric?: unknown } | null | undefined, env: NodeJS.ProcessEnv = process.env): MarketInfluence | null {
  const kind = influenceKind(rule);
  if (!kind) return null;
  return { kind, note: NOTES[kind], ...influenceCaps(env) };
}

/**
 * Pure: how much more this wallet may stake on an influenceable market, in whole tokens, given what it already holds
 * there and what the market holds in total. Zero means nothing more.
 */
export function influenceRoom(influence: Pick<MarketInfluence, "maxStakePerWallet" | "maxPool">, walletStaked: number, marketStaked: number): number {
  const wallet = Math.max(0, influence.maxStakePerWallet - Math.max(0, walletStaked));
  const pool = Math.max(0, influence.maxPool - Math.max(0, marketStaked));
  return Math.min(wallet, pool);
}

/**
 * Deep audit D5: a person's proposal (not one the bot generated) that settles on a number a player can move waits for
 * the owner wallet alone. This is the owner's Telegram note for each such proposal still waiting, once per proposal.
 */
export function ownerOnlyProposalNotes(
  proposals: ReadonlyArray<{ id: string; status: string; question: unknown; resolutionRule: unknown }>,
  card: (input: { icon: string; title: string; lines?: string[]; facts?: Array<[string, string]>; action?: string }) => string,
  env: NodeJS.ProcessEnv = process.env,
): Array<{ key: string; text: string }> {
  const notes: Array<{ key: string; text: string }> = [];
  for (const proposal of proposals) {
    if (proposal.status !== "PENDING_APPROVAL") continue;
    const influence = marketInfluence(proposal.resolutionRule as { sourceId?: unknown; metric?: unknown } | null, env);
    if (!influence) continue;
    notes.push({
      key: `owner-only-proposal:${proposal.id}`,
      text: card({
        icon: "⚠️", title: "A proposal waits for you: a player could move its number",
        lines: [influence.note, "Only the owner wallet can approve it. Market creators can still reject it."],
        facts: [["Market", String(proposal.question ?? "").replace(/[<>&]/g, "").slice(0, 200)]],
        action: "Check it in Admin → Proposals before approving.",
      }),
    });
  }
  return notes;
}
