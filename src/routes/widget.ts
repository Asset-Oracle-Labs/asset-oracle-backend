import { Router } from "express";
import { createPublicClient, getAddress, http, isAddress } from "viem";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { listPublishedMarkets } from "../services/marketStore.js";

/**
 * Embeddable market widget (owner's approval, 7 Dec 2026). Other websites show a live Asset Oracle market with
 * <script src="https://<site>/widget.js" data-market="14"></script>. This read-only endpoint feeds it, open to every
 * website (CORS *), GET only, no cookies, nothing private: the question, the YES/NO split, the close time and the link.
 */
export const widgetRouter = Router();

const getMarketAbi = [{
  type: "function", name: "getMarket", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }],
  outputs: [{ name: "market", type: "tuple", components: [
    { name: "id", type: "uint256" }, { name: "creator", type: "address" }, { name: "marketType", type: "uint8" },
    { name: "stablecoin", type: "uint8" }, { name: "question", type: "string" }, { name: "resolutionRules", type: "string" },
    { name: "evidenceSource", type: "string" }, { name: "closeTime", type: "uint64" }, { name: "challengePeriod", type: "uint64" },
    { name: "resolvedAt", type: "uint64" }, { name: "totalYes", type: "uint256" }, { name: "totalNo", type: "uint256" },
    { name: "totalStaked", type: "uint256" }, { name: "outcome", type: "uint8" }, { name: "status", type: "uint8" },
    { name: "evidenceHash", type: "bytes32" },
  ] }],
}] as const;
const STATUS = ["OPEN", "CLOSED", "DISPUTED", "SETTLED", "REFUNDABLE", "CANCELLED", "ARBITRATION"] as const;
const OUTCOME = ["UNRESOLVED", "YES", "NO", "INVALID"] as const;
const cache = new Map<string, { at: number; body: unknown }>();
const missing = new Map<string, number>();
let published: { at: number; markets: Awaited<ReturnType<typeof listPublishedMarkets>> } | null = null;

/** The published list changes rarely; reading it once per 30 seconds keeps widget traffic off the database. */
async function publishedMarkets() {
  if (published && Date.now() - published.at < 30_000) return published.markets;
  const markets = await listPublishedMarkets({ limit: 2000 });
  published = { at: Date.now(), markets };
  return markets;
}

widgetRouter.use((req, res, next) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET");
  res.set("Cross-Origin-Resource-Policy", "cross-origin");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  if (req.method !== "GET") return res.sendStatus(405);
  return next();
});

widgetRouter.get("/market/:marketId", async (req, res, next) => {
  try {
    const marketId = String(req.params.marketId);
    if (!/^\d{1,9}$/.test(marketId)) return res.status(400).json({ error: "Unknown market." });
    const hit = cache.get(marketId);
    res.set("Cache-Control", "public, max-age=30");
    if (hit && Date.now() - hit.at < 30_000) return res.json(hit.body);
    const missedAt = missing.get(marketId);
    if (missedAt && Date.now() - missedAt < 30_000) return res.status(404).json({ error: "Unknown market." });
    const manager = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS;
    if (!manager || !isAddress(manager)) return res.status(503).json({ error: "Markets are not available." });
    const stored = (await publishedMarkets()).find((market) =>
      market.onchainMarketId === marketId && market.onchainManagerAddress && getAddress(market.onchainManagerAddress) === getAddress(manager));
    if (!stored) {
      if (missing.size > 10_000) missing.clear();
      missing.set(marketId, Date.now());
      return res.status(404).json({ error: "Unknown market." });
    }
    const client = createPublicClient({ transport: http(getRpcUrl(), { timeout: 10_000 }) });
    const onchain = await client.readContract({ address: getAddress(manager), abi: getMarketAbi, functionName: "getMarket", args: [BigInt(marketId)] });
    const total = onchain.totalYes + onchain.totalNo;
    const body = {
      marketId,
      question: stored.question,
      category: (stored as { category?: string }).category ?? null,
      closesAt: new Date(Number(onchain.closeTime) * 1000).toISOString(),
      status: STATUS[Number(onchain.status)] ?? "UNKNOWN",
      outcome: OUTCOME[Number(onchain.outcome)] ?? "UNRESOLVED",
      yesPercent: total > 0n ? Number((onchain.totalYes * 100n) / total) : 50,
      network: NETWORK.name,
      url: `${NETWORK.corsOrigins[0] ?? ""}/markets/${marketId}`,
    };
    cache.set(marketId, { at: Date.now(), body });
    if (cache.size > 2000) cache.clear();
    return res.json(body);
  } catch (error) {
    return next(error);
  }
});
