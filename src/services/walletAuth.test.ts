import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
const { database } = await import("../config/database.js");
const { createWalletNonce, verifyWalletSignature } = await import("./walletAuth.js");

type Row = Record<string, unknown>;
type Query = (sql: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount?: number | null }>;
const db = database as unknown as { query: Query };
const originalQuery = db.query;

afterEach(() => { db.query = originalQuery; });

test("concurrent wallet nonces coexist and are consumed independently", async () => {
  const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
  const records = new Map<string, { address: string; nonce: string; expiresAt: Date }>();

  db.query = async (sql, values) => {
    const address = String(values?.[0] ?? "").toLowerCase();
    if (sql.includes('DELETE FROM wallet_auth_nonces') && sql.includes('"expiresAt" <= NOW()')) {
      for (const [key, record] of records) {
        if (record.address === address && record.expiresAt.getTime() <= Date.now()) records.delete(key);
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("INSERT INTO wallet_auth_nonces")) {
      const nonce = String(values?.[1]);
      records.set(`${address}:${nonce}`, {
        address,
        nonce,
        expiresAt: new Date(Date.now() + 5 * 60_000),
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT nonce, "expiresAt"')) {
      const nonce = String(values?.[1]);
      const record = records.get(`${address}:${nonce}`);
      return { rows: record ? [{ nonce: record.nonce, expiresAt: record.expiresAt }] : [] };
    }
    if (sql.includes("DELETE FROM wallet_auth_nonces") && sql.includes("AND nonce = $2")) {
      const nonce = String(values?.[1]);
      const key = `${address}:${nonce}`;
      const record = records.get(key);
      if (!record || record.expiresAt.getTime() <= Date.now()) return { rows: [], rowCount: 0 };
      records.delete(key);
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`Unexpected wallet-auth query: ${sql}`);
  };

  const firstNonce = await createWalletNonce(account.address);
  const secondNonce = await createWalletNonce(account.address);
  assert.notEqual(firstNonce, secondNonce);
  assert.equal(records.size, 2);

  const newline = String.fromCharCode(10);
  const firstMessage = ["Asset Oracle wallet verification", `Address: ${account.address}`, `Nonce: ${firstNonce}`].join(newline);
  const secondMessage = ["Asset Oracle wallet verification", `Address: ${account.address}`, `Nonce: ${secondNonce}`].join(newline);
  const firstSignature = await account.signMessage({ message: firstMessage });
  const secondSignature = await account.signMessage({ message: secondMessage });

  assert.equal(await verifyWalletSignature(account.address, firstSignature, firstMessage), true);
  assert.equal(records.size, 1);
  assert.equal(await verifyWalletSignature(account.address, secondSignature, secondMessage), true);
  assert.equal(records.size, 0);
  assert.equal(await verifyWalletSignature(account.address, firstSignature, firstMessage), false);
});
