import { strict as assert } from "node:assert";
import { test } from "node:test";
import { pendingSeatChanges, seatChangeText } from "./seatChangeAlerts.js";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const ZERO = "0x0000000000000000000000000000000000000000";

test("only seats with an announced replacement count (deep audit D6)", () => {
  const changes = pendingSeatChanges([
    { current: A, pending: ZERO, effectiveAt: 0n },
    { current: A, pending: B, effectiveAt: 1_765_000_000n },
    { current: A, pending: "", effectiveAt: 0 },
  ]);
  assert.deepEqual(changes, [{ seat: 2, current: A, replacement: B, effectiveAtMs: 1_765_000_000_000 }]);
});

test("the seat-change post names the seat, both wallets, when, and how to stop it", () => {
  const effectiveAtMs = Date.UTC(2026, 11, 14, 9, 0);
  const text = seatChangeText({ seat: 3, current: A, replacement: B, effectiveAtMs }, effectiveAtMs - 47 * 3_600_000);
  assert.match(text, /Seat 3 on Asset Oracle Verify/);
  assert.match(text, /0x1111…1111/);
  assert.match(text, /14 Dec, 10:00 Lagos time \(about 47 hours from now\)/);
  assert.match(text, /owner wallet can cancel it/);
  assert.match(text, new RegExp(B));
});

test("each announcement goes to both groups once, with the owner tagged in the admin group", async () => {
  const { sendSeatChangeAlerts } = await import("./seatChangeAlerts.js");
  const sent: Array<[string, string, string]> = [];
  const count = await sendSeatChangeAlerts([{ seat: 1, current: A, replacement: B, effectiveAtMs: 1_765_000_000_000 }],
    { verify: "0xABC", key: (key) => `x:${key}`, label: (text) => text },
    { notifyOnce: async (key, text, audience) => { sent.push([key, audience, text]); return true; }, ownerTagLine: () => "@owner" });
  assert.equal(count, 1);
  assert.deepEqual(sent.map(([key, audience]) => [key, audience]), [
    [`x:seat-change:0xabc:1:${B}:1765000000000`, "admin"],
    [`x:seat-change:0xabc:1:${B}:1765000000000`, "validators"],
  ]);
  assert.match(sent[0][2], /@owner$/);
  assert.doesNotMatch(sent[1][2], /@owner/);
});
