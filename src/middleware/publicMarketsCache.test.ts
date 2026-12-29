import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request, Response } from "express";
import { createPublicMarketsCache } from "./publicMarketsCache.js";

// `path` is relative to the /api/markets/public mount point, as Express provides it.
function request(url: string, path = "/"): Request {
  return { method: "GET", originalUrl: url, url, path } as unknown as Request;
}

function response() {
  let statusCode = 200;
  let body: unknown;
  const res = {
    status(code: number) { statusCode = code; return this; },
    json(value: unknown) { body = value; return this; },
    get statusCode() { return statusCode; },
  } as unknown as Response;
  return {
    res,
    get statusCode() { return statusCode; },
    get body() { return body; },
  };
}

test("public markets cache serves a second query-string variant without another database read", () => {
  const cache = createPublicMarketsCache({ ttlMs: 15_000 });
  let databaseCalls = 0;

  const callEndpoint = (url: string) => {
    const res = response();
    let nextCalls = 0;
    cache(request(url), res.res, () => {
      nextCalls += 1;
      databaseCalls += 1;
      res.res.status(200).json({ markets: [{ id: "market-1" }], count: 1 });
    });
    return { ...res, nextCalls };
  };

  const first = callEndpoint("/api/markets/public?page=1");
  const second = callEndpoint("/api/markets/public?page=999");

  assert.equal(first.nextCalls, 1);
  assert.equal(second.nextCalls, 0);
  assert.equal(databaseCalls, 1);
  assert.deepEqual(second.body, { markets: [{ id: "market-1" }], count: 1 });
  assert.equal(second.statusCode, 200);
});

test("public markets cache does not cache non-200 responses", () => {
  const cache = createPublicMarketsCache({ ttlMs: 15_000 });
  let databaseCalls = 0;

  const callEndpoint = () => {
    const res = response();
    cache(request("/api/markets/public"), res.res, () => {
      databaseCalls += 1;
      res.res.status(503).json({ error: "temporarily unavailable" });
    });
  };

  callEndpoint();
  callEndpoint();
  assert.equal(databaseCalls, 2);
});

test("market verification sub-paths are never served from, or stored in, the list cache", () => {
  const cache = createPublicMarketsCache({ ttlMs: 15_000 });

  const list = response();
  cache(request("/api/markets/public"), list.res, () => {
    list.res.status(200).json({ markets: [{ id: "market-1" }], count: 1 });
  });

  const verification = response();
  let verificationHandled = 0;
  cache(request("/api/markets/public/7/verification", "/7/verification"), verification.res, () => {
    verificationHandled += 1;
    verification.res.status(200).json({ verification: { provider: "coingecko" } });
  });
  assert.equal(verificationHandled, 1);
  assert.deepEqual(verification.body, { verification: { provider: "coingecko" } });

  const listAgain = response();
  let listHandled = 0;
  cache(request("/api/markets/public"), listAgain.res, () => { listHandled += 1; });
  assert.equal(listHandled, 0);
  assert.deepEqual(listAgain.body, { markets: [{ id: "market-1" }], count: 1 });
});

test("the whole list (?include=finished) and the recent list are cached apart", () => {
  const cache = createPublicMarketsCache({ ttlMs: 15_000 });
  const call = (url: string, include?: string, body?: unknown) => {
    const res = response();
    let handled = 0;
    const req = { ...request(url), query: include ? { include } : {} } as unknown as Request;
    cache(req, res.res, () => { handled += 1; res.res.status(200).json(body); });
    return { handled, body: res.body };
  };
  assert.equal(call("/api/markets/public", undefined, { count: 1 }).handled, 1);
  const whole = call("/api/markets/public?include=finished", "finished", { count: 9 });
  assert.equal(whole.handled, 1);
  assert.deepEqual(call("/api/markets/public?include=finished", "finished").body, { count: 9 });
  assert.deepEqual(call("/api/markets/public").body, { count: 1 });
});
