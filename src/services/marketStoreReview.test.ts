import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
process.env.ASSET_ORACLE_MARKET_MANAGER_ADDRESS ??= "0x6647685320a72415a0dd101c6e80B28854c445f9";
process.env.ASSET_ORACLE_NEW_CONTRACT_VERIFIED ??= "true";
const { database } = await import("../config/database.js");
const {
  closeExpiredChangeRequest,
  listExpiredChangeRequests,
  listPublishedMarkets,
  getPublishedMarketByOnchainId,
  requestProposalChanges,
  resubmitProposalAfterChanges,
  setProposalReviewNote,
} = await import("./marketStore.js");

type Row = Record<string, unknown>;
type Query = (sql: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount?: number | null }>;
const db = database as unknown as { query: Query };
const originalQuery = db.query;

const baseRow: Row = {
  id: "11111111-1111-4111-8111-111111111111",
  walletAddress: "0x1111111111111111111111111111111111111111",
  question: "Will the test pass?",
  description: "A test proposal",
  category: "Crypto",
  closesAt: "2027-01-01T00:00:00.000Z",
  resolvesAt: "2027-01-02T00:00:00.000Z",
  resolutionRule: { sourceId: "test", metric: "price", comparison: "ABOVE", targetValue: 1, observationTime: "2027-01-02T00:00:00.000Z", description: "Test rule" },
  status: "CHANGES_REQUESTED",
  submittedAt: "2026-10-12T00:00:00.000Z",
  origin: "MANUAL",
  visibility: "PRIVATE",
  review_note: "Please name the data source.",
  changes_requested_at: "2026-11-15T10:00:00.000Z",
};

const input = {
  question: "Will the test pass tomorrow?",
  description: "An updated test proposal",
  category: "Digital Assets" as const,
  closesAt: "2027-01-01T00:00:00.000Z",
  resolvesAt: "2027-01-02T00:00:00.000Z",
  resolutionRule: { sourceId: "test", metric: "price", comparison: "ABOVE" as const, targetValue: 1, observationTime: "2027-01-02T00:00:00.000Z", description: "Updated rule" },
};

afterEach(() => { db.query = originalQuery; });

test("requesting changes only applies to a pending manual proposal and records the reason and time", async () => {
  let sql = "";
  let values: unknown[] = [];
  db.query = async (statement, params) => { sql = statement; values = params ?? []; return { rows: [baseRow] }; };
  const result = await requestProposalChanges(baseRow.id as string, "Please name the data source.");
  assert.match(sql, /status = 'CHANGES_REQUESTED'/);
  assert.match(sql, /changes_requested_at = NOW\(\)/);
  assert.match(sql, /AND status = 'PENDING_APPROVAL'/);
  assert.match(sql, /origin = 'MANUAL'/);
  assert.deepEqual(values, [baseRow.id, "Please name the data source."]);
  assert.equal(result?.status, "CHANGES_REQUESTED");
  assert.equal(result?.reviewNote, "Please name the data source.");
  assert.equal(result?.changesRequestedAt, "2026-11-15T10:00:00.000Z");
});

test("resubmitting is limited to the owner wallet, the waiting status and the time window", async () => {
  let sql = "";
  let values: unknown[] = [];
  db.query = async (statement, params) => { sql = statement; values = params ?? []; return { rows: [{ ...baseRow, status: "PENDING_APPROVAL" }] }; };
  const result = await resubmitProposalAfterChanges(baseRow.id as string, baseRow.walletAddress as string, input, 3_600_000);
  assert.match(sql, /status = 'CHANGES_REQUESTED'/);
  assert.match(sql, /lower\("walletAddress"\) = lower\(\$2\)/);
  assert.match(sql, /changes_requested_at > NOW\(\) - \(\$10::double precision \* INTERVAL '1 millisecond'\)/);
  assert.equal(values[9], 3_600_000);
  assert.equal(result?.status, "PENDING_APPROVAL");
});

test("resubmitting returns nothing when the window has passed or the wallet is not the owner", async () => {
  db.query = async () => ({ rows: [] });
  assert.equal(await resubmitProposalAfterChanges(baseRow.id as string, baseRow.walletAddress as string, input, 3_600_000), undefined);
});

test("expired change requests are found by age and limited in number", async () => {
  let sql = "";
  let values: unknown[] = [];
  db.query = async (statement, params) => { sql = statement; values = params ?? []; return { rows: [baseRow] }; };
  const result = await listExpiredChangeRequests(3_600_000, 500);
  assert.match(sql, /status = 'CHANGES_REQUESTED'/);
  assert.match(sql, /changes_requested_at <= NOW\(\)/);
  assert.deepEqual(values, [3_600_000, 100]);
  assert.equal(result.length, 1);
});

test("closing an expired request rejects it and keeps the note", async () => {
  let sql = "";
  db.query = async (statement) => { sql = statement; return { rows: [{ ...baseRow, status: "REJECTED" }] }; };
  const result = await closeExpiredChangeRequest(baseRow.id as string, "Closed automatically.");
  assert.match(sql, /SET status = 'REJECTED'/);
  assert.match(sql, /AND status = 'CHANGES_REQUESTED'/);
  assert.equal(result?.status, "REJECTED");
});

test("a reason can only be attached to a rejected proposal or a change request", async () => {
  let sql = "";
  db.query = async (statement) => { sql = statement; return { rows: [] }; };
  assert.equal(await setProposalReviewNote(baseRow.id as string, "Too vague."), undefined);
  assert.match(sql, /status IN \('REJECTED', 'CHANGES_REQUESTED'\)/);
});

test("public listings never carry the reviewer's private note", async () => {
  db.query = async () => ({ rows: [{ ...baseRow, status: "APPROVED", visibility: "PUBLIC" }] });
  const [market] = await listPublishedMarkets();
  assert.equal("reviewNote" in market, false);
  assert.equal("changesRequestedAt" in market, false);
});


test("published market listing applies SQL category filtering and a bounded row limit", async () => {
  let sql = "";
  let values: unknown[] = [];
  db.query = async (statement, params) => { sql = statement; values = params ?? []; return { rows: [baseRow] }; };
  const result = await listPublishedMarkets({ limit: 100, category: "Digital Assets" });
  assert.match(sql, /visibility = 'PUBLIC'/);
  assert.match(sql, /LOWER\(category\)/);
  assert.match(sql, /LIMIT \$2/);
  assert.deepEqual(values, ["digital assets", 100]);
  assert.equal(result.length, 1);
  assert.equal("reviewNote" in result[0], false);
});

test("published market detail lookup is constrained to one public on-chain market", async () => {
  let sql = "";
  let values: unknown[] = [];
  db.query = async (statement, params) => { sql = statement; values = params ?? []; return { rows: [{ ...baseRow, status: "APPROVED", visibility: "PUBLIC", onchain_market_id: "1", onchain_tx_hash: "0x" + "a".repeat(64), onchain_manager_address: "0x" + "b".repeat(40) }] }; };
  const result = await getPublishedMarketByOnchainId("1");
  assert.match(sql, /onchain_market_id = \$1/);
  assert.match(sql, /visibility = 'PUBLIC'/);
  assert.match(sql, /LIMIT 1/);
  assert.deepEqual(values, ["1", "0x6647685320a72415a0dd101c6e80B28854c445f9"]);
  assert.equal(result?.onchainMarketId, "1");
});
