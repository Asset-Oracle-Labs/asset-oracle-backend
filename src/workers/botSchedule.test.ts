import { strict as assert } from "node:assert";
import test from "node:test";
import { BOT_JOBS, intervalSeconds, jobEnvironment } from "./botSchedule.js";

const job = (name: string) => BOT_JOBS.find((item) => item.name === name)!;

test("jobs use their default interval and never go below the safe minimum", () => {
  assert.equal(intervalSeconds(job("lifecycle"), {}), 60);
  assert.equal(intervalSeconds(job("resolution"), {}), 300);
  assert.equal(intervalSeconds(job("evidence"), {}), 900);
  assert.equal(intervalSeconds(job("lifecycle"), { BOT_LIFECYCLE_INTERVAL_SECONDS: "10" }), 30);
  assert.equal(intervalSeconds(job("resolution"), { BOT_RESOLUTION_INTERVAL_SECONDS: "30" }), 120);
  assert.equal(intervalSeconds(job("lifecycle"), { BOT_LIFECYCLE_INTERVAL_SECONDS: "45" }), 45);
  assert.equal(intervalSeconds(job("lifecycle"), { BOT_LIFECYCLE_INTERVAL_SECONDS: "abc" }), 60);
});

test("a worker gets its defaults only where the owner set nothing", () => {
  const env = jobEnvironment(job("lifecycle"), { ASSET_CHAIN_ID: "999", DATABASE_URL: "x" });
  assert.equal(env.ASSET_CHAIN_ID, "999");
  assert.equal(env.ASSET_CHAIN_RPC_URL, "https://enugu-rpc.assetchain.org");
  assert.equal(env.DATABASE_SSL_REJECT_UNAUTHORIZED, "true");
  assert.equal(jobEnvironment(job("resolution"), {}).MARKET_RESOLUTION_VERIFICATION_WORKER_ENABLED, "true");
  assert.equal(jobEnvironment(job("evidence"), {}).MARKET_EVIDENCE_WORKER_ENABLED, "true");
  assert.equal(jobEnvironment(job("evidence"), { DATABASE_SSL_REJECT_UNAUTHORIZED: "false" }).DATABASE_SSL_REJECT_UNAUTHORIZED, "false");
});

test("every job points at a compiled worker", () => {
  for (const item of BOT_JOBS) assert.match(item.script, /^dist\/workers\/[A-Za-z]+\.js$/);
});
