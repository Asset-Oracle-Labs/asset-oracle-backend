import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";
import type { Request, Response } from "express";
import { ownerOnlyActionGuard } from "./ownerOnlyActions.js";

const OWNER = "0x1111111111111111111111111111111111111111";
const MARKET_MAKER = "0x2222222222222222222222222222222222222222";
const ID = "11111111-1111-4111-8111-111111111111";
const originalOwner = process.env.ADMIN_WALLET_ADDRESS;

before(() => { process.env.ADMIN_WALLET_ADDRESS = OWNER; });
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

test("the owner may approve an automated market", () => {
  const result = run("POST", `/automated/${ID}/decision/session`, { address: OWNER, status: "APPROVED" });
  assert.equal(result.passed, true);
});

test("a market maker may not approve an automated or manual proposal", () => {
  const automated = run("POST", `/automated/${ID}/decision/session`, { address: MARKET_MAKER, status: "APPROVED" });
  assert.equal(automated.passed, false);
  assert.equal(automated.status, 403);
  const manual = run("POST", `/admin/proposals/${ID}/decision/session`, { address: MARKET_MAKER, status: "APPROVED" });
  assert.equal(manual.passed, false);
  assert.equal(manual.status, 403);
  assert.match(String((manual.json as { error: string }).error), /Only the owner wallet can approve a market/);
});

test("a market maker may still reject a proposal", () => {
  assert.equal(run("POST", `/admin/proposals/${ID}/decision/session`, { address: MARKET_MAKER, status: "REJECTED" }).passed, true);
  assert.equal(run("POST", `/automated/${ID}/decision/session`, { address: MARKET_MAKER, status: "REJECTED" }).passed, true);
});

test("only the owner may publish, with either request style", () => {
  assert.equal(run("POST", `/admin/proposals/${ID}/publish/session`, { address: MARKET_MAKER }).status, 403);
  assert.equal(run("POST", `/admin/proposals/${ID}/publish`, { walletAuth: { address: MARKET_MAKER } }).status, 403);
  assert.equal(run("POST", `/admin/proposals/${ID}/publish/session`, { address: OWNER }).passed, true);
  assert.equal(run("POST", `/admin/proposals/${ID}/publish`, { walletAuth: { address: OWNER } }).passed, true);
});

test("a protected request without an address is refused", () => {
  assert.equal(run("POST", `/admin/proposals/${ID}/publish/session`, {}).status, 403);
  assert.equal(run("POST", `/admin/proposals/${ID}/publish/session`, undefined).status, 403);
});

test("other routes and non-POST requests are untouched", () => {
  assert.equal(run("POST", "/proposals/session", { address: MARKET_MAKER }).passed, true);
  assert.equal(run("GET", `/admin/proposals/${ID}/publish`, undefined).passed, true);
  assert.equal(run("POST", `/automated/${ID}/decision/session`, { address: MARKET_MAKER, status: "REJECTED" }).passed, true);
});
