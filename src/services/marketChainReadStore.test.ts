import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
process.env.NETWORK = "mainnet";
process.env.ASSET_ORACLE_NEW_CONTRACT_VERIFIED = "true";
process.env.ASSET_ORACLE_MARKET_MANAGER_ADDRESS = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const { NETWORK } = await import("../config/network.js");
const { database } = await import("../config/database.js");
const { listPublishedMarketsForChain, getPublishedMarketByOnchainIdForChain } = await import("./marketStore.js");

type Row = Record<string, unknown>;
type Query = (sql: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount?: number | null }>;
const db = database as unknown as { query: Query };
const originalQuery = db.query;

const row: Row = {
  id: "11111111-1111-4111-8111-111111111111",
  walletAddress: null,
  question: "Will this chain-scoped read work?",
  description: "A public market on a configured EVM chain.",
  category: "Digital Assets",
  closesAt: "2027-01-01T00:00:00.000Z",
  resolvesAt: "2027-01-02T00:00:00.000Z",
  resolutionRule: { sourceId: "test", metric: "price", comparison: "ABOVE", targetValue: 1, observationTime: "2027-01-02T00:00:00.000Z", description: "Test rule" },
  status: "APPROVED",
  submittedAt: "2026-12-08T00:00:00.000Z",
  onchain_market_id: "17",
  onchain_tx_hash: `0x${"b".repeat(64)}`,
  onchain_manager_address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  onchain_chain_id: NETWORK.chainId,
  origin: "MANUAL",
  visibility: "PUBLIC",
};

afterEach(() => { db.query = originalQuery; });

test("chain-scoped catalogue maps only the requested chain publication rows", async () => {
  let sql = "";
  let values: unknown[] = [];
  db.query = async (statement, params) => {
    sql = statement;
    values = params ?? [];
    return { rows: [row] };
  };

  const markets = await listPublishedMarketsForChain({ chainId: NETWORK.chainId, limit: 25, category: "Digital Assets" });
  assert.equal(markets.length, 1);
  assert.equal(markets[0].onchainMarketId, "17");
  assert.equal(markets[0].onchainChainId, NETWORK.chainId);
  assert.equal(markets[0].visibility, "PUBLIC");
  assert.equal("reviewNote" in markets[0], false);
  assert.match(sql, /market_chain_publications/);
  assert.match(sql, /cp\.chain_id = \$1/);
  assert.match(sql, /cp\.visibility = 'PUBLIC'/);
  assert.match(sql, /p\.status = 'APPROVED'/);
  assert.equal(sql.includes("LOWER(p.category) = $3"), true);
  assert.equal(sql.includes("LIMIT $4"), true);
  assert.deepEqual(values, [NETWORK.chainId, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "digital assets", 25]);
});

test("chain-scoped lookup rejects malformed market IDs without querying", async () => {
  let called = false;
  db.query = async () => { called = true; return { rows: [] }; };
  assert.equal(await getPublishedMarketByOnchainIdForChain({ chainId: NETWORK.chainId, marketId: "0" }), undefined);
  assert.equal(called, false);
});

test("chain-scoped lookup binds the chain, configured manager and market ID", async () => {
  let sql = "";
  let values: unknown[] = [];
  db.query = async (statement, params) => {
    sql = statement;
    values = params ?? [];
    return { rows: [row] };
  };
  const market = await getPublishedMarketByOnchainIdForChain({ chainId: NETWORK.chainId, marketId: "17" });
  assert.equal(market?.onchainMarketId, "17");
  assert.match(sql, /cp\.chain_id = \$1/);
  assert.match(sql, /cp\.market_id = \$3/);
  assert.deepEqual(values, [NETWORK.chainId, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "17"]);
});
