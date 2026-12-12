import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
const { database } = await import("../config/database.js");
process.env.WALLET_AUTH_CONTRACT_WALLETS = "false";
const { createWalletNonce, createWalletSession, MAX_OPEN_NONCES_PER_ADDRESS, PRIVILEGED_SESSION_HOURS, verifyWalletSignature, buildSignInMessage, resolveSignInOrigin } = await import("./walletAuth.js");

type Row = Record<string, unknown>;
type Query = (sql: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount?: number | null }>;
const db = database as unknown as { query: Query };
const originalQuery = db.query;

afterEach(() => { db.query = originalQuery; });

test("concurrent wallet nonces coexist and are consumed independently", async () => {
  const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
  const records = new Map<string, { address: string; nonce: string; expiresAt: Date; message: string }>();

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
        expiresAt: values?.[2] as Date,
        message: String(values?.[3]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT nonce, "expiresAt"')) {
      const nonce = String(values?.[1]);
      const record = records.get(`${address}:${nonce}`);
      return { rows: record ? [{ nonce: record.nonce, expiresAt: record.expiresAt, message: record.message }] : [] };
    }
    if (sql.includes("DELETE FROM wallet_auth_nonces") && sql.includes("NOT IN")) return { rows: [], rowCount: 0 };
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

  const first = await createWalletNonce(account.address);
  const second = await createWalletNonce(account.address);
  assert.notEqual(first.nonce, second.nonce);
  assert.equal(records.size, 2);

  const firstSignature = await account.signMessage({ message: first.message });
  const secondSignature = await account.signMessage({ message: second.message });

  assert.equal(await verifyWalletSignature(account.address, firstSignature, first.message), true);
  assert.equal(await verifyWalletSignature(account.address, firstSignature, first.message, 1), false);
  assert.equal(records.size, 1);
  assert.equal(await verifyWalletSignature(account.address, secondSignature, second.message), true);
  assert.equal(records.size, 0);
  assert.equal(await verifyWalletSignature(account.address, firstSignature, first.message), false);
});

test("the sign-in message follows EIP-4361 and names the site, chain and nonce", async () => {
  const account = privateKeyToAccount(`0x${"22".repeat(32)}`);
  const message = buildSignInMessage({
    address: account.address.toLowerCase(),
    origin: new URL("https://app.example.com"),
    chainId: 42421,
    nonce: "a".repeat(64),
    issuedAt: new Date("2026-11-17T10:00:00.000Z"),
    expiresAt: new Date("2026-11-17T10:05:00.000Z"),
  });
  const lines = message.split("\n");
  assert.equal(lines[0], "app.example.com wants you to sign in with your Ethereum account:");
  assert.equal(lines[1], account.address);
  assert.ok(lines.includes("URI: https://app.example.com"));
  assert.ok(lines.includes("Chain ID: 42421"));
  assert.ok(lines.includes(`Nonce: ${"a".repeat(64)}`));
  assert.ok(lines.includes("Expiration Time: 2026-11-17T10:05:00.000Z"));
});

test("an unknown Origin header never becomes the signed domain", () => {
  const chosen = resolveSignInOrigin("https://phishing.example");
  assert.notEqual(chosen.host, "phishing.example");
});

test("a signature over any message other than the one issued is rejected", async () => {
  const account = privateKeyToAccount(`0x${"33".repeat(32)}`);
  const records = new Map<string, { nonce: string; expiresAt: Date; message: string }>();
  db.query = async (sql, values) => {
    if (sql.includes("INSERT INTO wallet_auth_nonces")) {
      records.set(String(values?.[1]), { nonce: String(values?.[1]), expiresAt: values?.[2] as Date, message: String(values?.[3]) });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT nonce, "expiresAt"')) {
      const record = records.get(String(values?.[1]));
      return { rows: record ? [record] : [] };
    }
    if (sql.includes("DELETE FROM wallet_auth_nonces")) return { rows: [], rowCount: 1 };
    throw new Error(`Unexpected wallet-auth query: ${sql}`);
  };

  const issued = await createWalletNonce(account.address);
  // Same nonce, but the old message format: must not be accepted.
  const legacy = ["Asset Oracle wallet verification", `Address: ${account.address}`, `Nonce: ${issued.nonce}`, ""].join("\n");
  assert.equal(await verifyWalletSignature(account.address, await account.signMessage({ message: legacy }), legacy), false);
  // Issued message signed by a different wallet: must not be accepted.
  const other = privateKeyToAccount(`0x${"44".repeat(32)}`);
  assert.equal(await verifyWalletSignature(account.address, await other.signMessage({ message: issued.message }), issued.message), false);
});

test("privileged sessions are created with a 12-hour limit; normal ones without", async () => {
  const inserts: Array<{ sql: string; values: unknown[] }> = [];
  (database as unknown as { query: (sql: string, values?: unknown[]) => Promise<unknown> }).query = async (sql, values) => {
    inserts.push({ sql, values: values ?? [] });
    return { rows: [{ expires_at: new Date() }], rowCount: 1 };
  };
  await createWalletSession("0x00000000000000000000000000000000000000a1", { privileged: true });
  await createWalletSession("0x00000000000000000000000000000000000000a2");
  assert.match(inserts[0]!.sql, /max_hours/);
  assert.equal(inserts[0]!.values[2], PRIVILEGED_SESSION_HOURS);
  assert.equal(PRIVILEGED_SESSION_HOURS, 12);
  assert.doesNotMatch(inserts[1]!.sql, /max_hours/);
});

test("a wallet keeps at most 10 open sign-in requests; the newest stay (deep audit D13)", async () => {
  const account = privateKeyToAccount(`0x${"55".repeat(32)}`);
  const open: Array<{ nonce: string; expiresAt: Date; order: number }> = [];
  let counter = 0;
  db.query = async (sql, values) => {
    if (sql.includes("INSERT INTO wallet_auth_nonces")) {
      open.push({ nonce: String(values?.[1]), expiresAt: values?.[2] as Date, order: counter++ });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("NOT IN")) {
      assert.equal(values?.[1], MAX_OPEN_NONCES_PER_ADDRESS);
      open.sort((a, b) => b.order - a.order);
      const removed = open.splice(Number(values?.[1]));
      return { rows: [], rowCount: removed.length };
    }
    if (sql.includes("DELETE FROM wallet_auth_nonces")) return { rows: [], rowCount: 0 };
    throw new Error(`Unexpected wallet-auth query: ${sql}`);
  };
  let last = "";
  for (let i = 0; i < 12; i++) last = (await createWalletNonce(account.address)).nonce;
  assert.equal(MAX_OPEN_NONCES_PER_ADDRESS, 10);
  assert.equal(open.length, 10);
  assert.ok(open.some((item) => item.nonce === last));
});
