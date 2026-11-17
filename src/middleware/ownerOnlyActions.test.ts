import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";
import type { Request, Response } from "express";

const OWNER = "0x1111111111111111111111111111111111111111";
const MARKET_MAKER = "0x2222222222222222222222222222222222222222";
const ID = "11111111-1111-4111-8111-111111111111";
const originalOwner = process.env.ADMIN_WALLET_ADDRESS;

let ownerOnlyActionGuard: typeof import("./ownerOnlyActions.js").ownerOnlyActionGuard;

before(async () => {
  // ownerOnlyActions imports walletAuth, which initializes the database module.
  // These tests only exercise the middleware and never connect to PostgreSQL.
  process.env.DATABASE_URL ??= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  process.env.ADMIN_WALLET_ADDRESS = OWNER;
  ({ ownerOnlyActionGuard } = await import("./ownerOnlyActions.js"));
});

after(() => {
  if (originalOwner === undefined) delete process.env.ADMIN_WALLET_ADDRESS;
  else process.env.ADMIN_WALLET_ADDRESS = originalOwner;
});

function run(method: string, path: string, body: unknown) {
  let status = 0;
  let json: unknown;
  let passed = false;
  const res = {
    status(code: number) { status = code; return this; },
    json(payload: unknown) { json = payload; return this; },
  };
  ownerOnlyActionGuard({ method, path, body } as unknown as Request, res as unknown as Response, () => { passed = true; });
  return { status, json, passed };
}

test("both the owner and market makers may approve automated and manual proposals", () => {
  for (const address of [OWNER, MARKET_MAKER]) {
    assert.equal(run("POST", `/automated/${ID}/decision/session`, { address, status: "APPROVED" }).passed, true);
    assert.equal(run("POST", `/admin/proposals/${ID}/decision/session`, { address, status: "APPROVED" }).passed, true);
  }
});

test("both the owner and market makers may reject a proposal", () => {
  for (const address of [OWNER, MARKET_MAKER]) {
    assert.equal(run("POST", `/admin/proposals/${ID}/decision/session`, { address, status: "REJECTED" }).passed, true);
    assert.equal(run("POST", `/automated/${ID}/decision/session`, { address, status: "REJECTED" }).passed, true);
  }
});

test("only the owner may publish to testnet, with either request style", () => {
  const refused = run("POST", `/admin/proposals/${ID}/publish/session`, { address: MARKET_MAKER });
  assert.equal(refused.status, 403);
  assert.match(String((refused.json as { error: string }).error), /Only the owner wallet can publish a market/);
  assert.equal(run("POST", `/admin/proposals/${ID}/publish`, { walletAuth: { address: MARKET_MAKER } }).status, 403);
  assert.equal(run("POST", `/admin/proposals/${ID}/publish/session`, { address: OWNER }).passed, true);
  assert.equal(run("POST", `/admin/proposals/${ID}/publish`, { walletAuth: { address: OWNER } }).passed, true);
});

test("a publish request without an address is refused", () => {
  assert.equal(run("POST", `/admin/proposals/${ID}/publish/session`, {}).status, 403);
  assert.equal(run("POST", `/admin/proposals/${ID}/publish/session`, undefined).status, 403);
});

test("other routes and non-POST requests are untouched", () => {
  assert.equal(run("POST", "/proposals/session", { address: MARKET_MAKER }).passed, true);
  assert.equal(run("GET", `/admin/proposals/${ID}/publish`, undefined).passed, true);
});

test("the owner-only guard cannot be skipped with a different letter case or a trailing slash", () => {
  for (const path of [
    `/ADMIN/proposals/${ID}/publish/session`,
    `/admin/Proposals/${ID}/PUBLISH/session`,
    `/admin/proposals/${ID}/publish/session/`,
    `/admin/proposals/${ID}/publish/`,
  ]) {
    assert.equal(run("POST", path, { address: MARKET_MAKER }).status, 403, path);
  }
});
