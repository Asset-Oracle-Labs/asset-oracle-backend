import test from "node:test";
import assert from "node:assert/strict";
import type { LookupAddress } from "node:dns";
import { NOT_PUBLIC_MESSAGE, postCallback, publicOnlyLookup } from "./callbackDelivery.js";

function resolverReturning(addresses: LookupAddress[]) {
  let calls = 0;
  const resolve = (_host: string, _options: { all: true; verbatim: true }, callback: (error: NodeJS.ErrnoException | null, found: LookupAddress[]) => void) => {
    calls++;
    callback(null, addresses);
  };
  return { resolve, calls: () => calls };
}

function runLookup(addresses: LookupAddress[], options: { family?: number; all?: boolean }) {
  return new Promise<{ error: NodeJS.ErrnoException | null; address: string | LookupAddress[]; family?: number }>((done) => {
    publicOnlyLookup(resolverReturning(addresses).resolve)("partner.example", options, (error, address, family) => done({ error, address, family }));
  });
}

test("hands back the checked public address for the connection", async () => {
  const single = await runLookup([{ address: "93.184.216.34", family: 4 }], {});
  assert.equal(single.error, null);
  assert.equal(single.address, "93.184.216.34");
  assert.equal(single.family, 4);
  const all = await runLookup([{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1::1", family: 6 }], { all: true });
  assert.deepEqual(all.address, [{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1::1", family: 6 }]);
  const v6 = await runLookup([{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1::1", family: 6 }], { family: 6 });
  assert.equal(v6.address, "2606:2800:220:1::1");
});

test("refuses a host when any of its addresses is private", async () => {
  for (const addresses of [
    [{ address: "127.0.0.1", family: 4 }],
    [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }],
    [{ address: "169.254.169.254", family: 4 }],
    [{ address: "::ffff:192.168.1.1", family: 6 }],
    [],
  ]) {
    const result = await runLookup(addresses, {});
    assert.equal(result.error?.message, NOT_PUBLIC_MESSAGE);
  }
});

test("a callback to a host that resolves privately never connects", async () => {
  const resolver = resolverReturning([{ address: "127.0.0.1", family: 4 }]);
  await assert.rejects(
    postCallback("https://partner.example/hook", { "Content-Type": "application/json" }, "{}", { resolve: resolver.resolve, timeoutMs: 2_000 }),
    (error: Error) => error.message === NOT_PUBLIC_MESSAGE,
  );
  assert.equal(resolver.calls(), 1);
});
