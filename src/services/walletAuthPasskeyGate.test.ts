import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";

const OWNER = "0x1111111111111111111111111111111111111111";
const USER = "0x4444444444444444444444444444444444444444";
const savedOwner = process.env.ADMIN_WALLET_ADDRESS;
process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
process.env.ADMIN_WALLET_ADDRESS = OWNER;
const { database } = await import("../config/database.js");
const { verifyWalletSession, readWalletSession } = await import("./walletAuth.js");
const { PasskeyRequiredError } = await import("./adminPasskeyPolicy.js");

type Row = Record<string, unknown>;
type Query = (sql: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount?: number | null }>;
const db = database as unknown as { query: Query };
const originalQuery = db.query;

afterEach(() => { db.query = originalQuery; });
after(() => {
  if (savedOwner === undefined) delete process.env.ADMIN_WALLET_ADDRESS;
  else process.env.ADMIN_WALLET_ADDRESS = savedOwner;
});

/** A database with one live session for `address`, and `passkeys` passkeys for every wallet. */
function fakeDatabase(options: { sessionFor: string | null; passkeyVerified: boolean; passkeys: number }) {
  const seen: string[] = [];
  db.query = async (sql, values) => {
    seen.push(sql);
    if (sql.includes("UPDATE wallet_sessions")) {
      const found = options.sessionFor !== null && values?.[1] === options.sessionFor.toLowerCase();
      return found ? { rows: [{ passkey_verified: options.passkeyVerified }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes("FROM admin_passkeys")) return { rows: [{ count: options.passkeys }], rowCount: 1 };
    throw new Error(`Unexpected query: ${sql}`);
  };
  return seen;
}

test("an owner session that skipped the passkey check is refused once a passkey exists", async () => {
  fakeDatabase({ sessionFor: OWNER, passkeyVerified: false, passkeys: 1 });
  await assert.rejects(verifyWalletSession("token", OWNER), PasskeyRequiredError);
});

test("an owner session that passed the passkey check is accepted", async () => {
  const seen = fakeDatabase({ sessionFor: OWNER, passkeyVerified: true, passkeys: 1 });
  assert.equal(await verifyWalletSession("token", OWNER), true);
  assert.equal(seen.some((sql) => sql.includes("admin_passkeys")), false);
});

test("before the owner adds a passkey, the wallet session alone still works", async () => {
  fakeDatabase({ sessionFor: OWNER, passkeyVerified: false, passkeys: 0 });
  assert.equal(await verifyWalletSession("token", OWNER), true);
});

test("ordinary wallets never need a passkey and never touch the passkey table", async () => {
  const seen = fakeDatabase({ sessionFor: USER, passkeyVerified: false, passkeys: 3 });
  assert.equal(await verifyWalletSession("token", USER), true);
  assert.equal(seen.some((sql) => sql.includes("admin_passkeys")), false);
});

test("an expired or unknown session is still just false, and reading a session skips the passkey check", async () => {
  fakeDatabase({ sessionFor: null, passkeyVerified: false, passkeys: 1 });
  assert.equal(await verifyWalletSession("token", OWNER), false);
  fakeDatabase({ sessionFor: OWNER, passkeyVerified: false, passkeys: 1 });
  assert.deepEqual(await readWalletSession("token", OWNER), { passkeyVerified: false });
  assert.equal(await readWalletSession("", OWNER), null);
});

test("the error handler passes the passkey message and code to the site", async () => {
  const { errorHandler } = await import("../middleware/errorHandler.js");
  let status = 0;
  let body: unknown;
  const res = {
    headersSent: false,
    status(code: number) { status = code; return this; },
    json(payload: unknown) { body = payload; return this; },
  };
  errorHandler(new PasskeyRequiredError(), {} as never, res as never, () => undefined);
  assert.equal(status, 403);
  assert.deepEqual(body, { error: "Confirm it's you with your fingerprint or face on the admin page first.", code: "PASSKEY_REQUIRED" });
});
