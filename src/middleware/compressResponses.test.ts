import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import { chooseEncoding, compressResponses } from "./compressResponses.js";

async function call(path: string, acceptEncoding?: string) {
  const app = express();
  app.use(compressResponses());
  const big = { markets: Array.from({ length: 300 }, (_, i) => ({ id: i, question: `Will market ${i} settle above the line?` })) };
  app.get("/big", (_req, res) => res.json(big));
  app.get("/small", (_req, res) => res.json({ ok: true }));
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const response = await new Promise<{ headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
      import("node:http").then(({ get }) => get({ port, path, headers: acceptEncoding ? { "accept-encoding": acceptEncoding } : {} }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      }).on("error", reject));
    });
    return { ...response, big };
  } finally {
    server.close();
  }
}

test("compressResponses: gzips large JSON for clients that accept gzip", async () => {
  const { headers, body, big } = await call("/big", "gzip, deflate");
  assert.equal(headers["content-encoding"], "gzip");
  assert.match(String(headers.vary), /Accept-Encoding/);
  assert.deepEqual(JSON.parse(gunzipSync(body).toString("utf8")), big);
  assert.ok(body.length < JSON.stringify(big).length / 3);
});

test("compressResponses: prefers brotli when offered", async () => {
  const { headers, body, big } = await call("/big", "gzip, deflate, br");
  assert.equal(headers["content-encoding"], "br");
  assert.deepEqual(JSON.parse(brotliDecompressSync(body).toString("utf8")), big);
});

test("compressResponses: sends plain JSON to clients that do not accept compression, and for small bodies", async () => {
  const plain = await call("/big");
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.deepEqual(JSON.parse(plain.body.toString("utf8")), plain.big);
  const small = await call("/small", "gzip");
  assert.equal(small.headers["content-encoding"], undefined);
});

test("compressResponses: reads Accept-Encoding weights", () => {
  assert.equal(chooseEncoding("br;q=0, gzip"), "gzip");
  assert.equal(chooseEncoding("identity"), null);
  assert.equal(chooseEncoding("*"), "br");
  assert.equal(chooseEncoding(undefined), null);
});
