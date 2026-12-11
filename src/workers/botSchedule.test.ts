import { strict as assert } from "node:assert";
import test from "node:test";
import { BOT_JOBS, TIMED_JOBS, intervalSeconds, jobEnvironment, lagosClock, runTimes } from "./botSchedule.js";

const job = (name: string) => BOT_JOBS.find((item) => item.name === name)!;

test("jobs use their default interval and never go below the safe minimum", () => {
  assert.equal(intervalSeconds(job("lifecycle"), {}), 60);
  assert.equal(intervalSeconds(job("resolution"), {}), 300);
  assert.equal(intervalSeconds(job("evidence"), {}), 120);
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

test("the generator runs at 06:00–08:30 Lagos time unless the owner sets valid times", () => {
  const generator = TIMED_JOBS.find((item) => item.name === "generator")!;
  assert.deepEqual(runTimes(generator, {}), ["06:00", "06:30", "07:00", "07:30", "08:00", "08:30"]);
  assert.deepEqual(runTimes(generator, { BOT_GENERATOR_TIMES: "07:00, 06:00,25:00,bad" }), ["06:00", "07:00"]);
  assert.equal(jobEnvironment(generator, {}).MARKET_PROPOSAL_GENERATOR_ENABLED, "true");
  assert.match(generator.script, /^dist\/workers\/[A-Za-z]+\.js$/);
});

test("Lagos clock is one hour ahead of UTC", () => {
  assert.deepEqual(lagosClock(new Date("2026-11-18T05:30:20Z")), { day: "2026-11-18", minute: "06:30" });
  assert.deepEqual(lagosClock(new Date("2026-11-18T23:15:00Z")), { day: "2026-11-19", minute: "00:15" });
});

test("a chain's job in a shared service always uses its own chain settings", () => {
  const job = {
    env: {},
    chainEnv: {
      ASSET_CHAIN_ID: "56",
      ASSET_ORACLE_MARKET_MANAGER_ADDRESS: "0x00000000000000000000000000000000000000b1",
      PARLAY_ADDRESS: null,
    },
  };
  const env = jobEnvironment(job, {
    ASSET_CHAIN_ID: "42420",
    ASSET_ORACLE_MARKET_MANAGER_ADDRESS: "0x00000000000000000000000000000000000000a1",
    PARLAY_ADDRESS: "0x00000000000000000000000000000000000000a2",
    DATABASE_URL: "x",
  });
  assert.equal(env.ASSET_CHAIN_ID, "56");
  assert.equal(env.ASSET_ORACLE_MARKET_MANAGER_ADDRESS, "0x00000000000000000000000000000000000000b1");
  assert.equal(env.PARLAY_ADDRESS, undefined);
  assert.equal(env.DATABASE_URL, "x");
});
