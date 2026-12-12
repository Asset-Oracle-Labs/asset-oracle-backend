import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";

const OWNER = "0x1111111111111111111111111111111111111111";
const USER = "0x4444444444444444444444444444444444444444";
const savedOwner = process.env.ADMIN_WALLET_ADDRESS;
process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
process.env.ADMIN_WALLET_ADDRESS = OWNER;
const { database } = await import("../config/database.js");
const { verifyWalletSession, readWalletSession } = await import("./walletAuth.js");

type Query = (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
const db = database as unknown as { query: Query };
const originalQuery = db.query;

afterEach(() => { db.query = originalQuery; });
after(() => {
  if (savedOwner === undefined) delete process.env.ADMIN_WALLET_ADDRESS;
  else process.env.ADMIN_WALLET_ADDRESS = savedOwner;
});

/** A database with one live session for `sessionFor`; any other query fails the test. */
function fakeDatabase(sessionFor: string | null) {
  const seen: string[] = [];
  db.query = async (sql, values) => {
    seen.push(sql);
    if (sql.includes("UPDATE wallet_sessions")) {
      const found = sessionFor !== null && values?.[1] === sessionFor.toLowerCase();
      return found ? { rows: [{ "?column?": 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };
  return seen;
}

test("the owner wallet's sign-in alone is enough: no fingerprint check", async () => {
  const seen = fakeDatabase(OWNER);
  assert.equal(await verifyWalletSession("token", OWNER), true);
  assert.equal(seen.length, 1);
  assert.equal(seen.some((sql) => sql.includes("passkey")), false);
});

test("ordinary wallets sign in the same way", async () => {
  fakeDatabase(USER);
  assert.equal(await verifyWalletSession("token", USER), true);
});

test("a missing, expired or other wallet's session is refused", async () => {
  fakeDatabase(USER);
  assert.equal(await verifyWalletSession("token", OWNER), false);
  fakeDatabase(null);
  assert.equal(await verifyWalletSession("token", OWNER), false);
  assert.equal(await readWalletSession("", OWNER), false);
  assert.equal(await readWalletSession("token", "not-an-address"), false);
});
