import { strict as assert } from "node:assert";
import test from "node:test";
import { BOT_JOBS, TIMED_JOBS, boundaryHoldMs, intervalSeconds, nextRunDelayMs, jobEnvironment, lagosClock, lifecycleJobs, planLifecycleJobs, runTimes, generatorCategoryAt, GENERATOR_CATEGORY_TIMES, generatorRetryTimes, isGeneratorRetryTime } from "./botSchedule.js";
import { parseEvmChainRegistry } from "../config/chainRegistry.js";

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
  assert.deepEqual(runTimes(generator, {}), ["06:00", "06:30", "07:00", "07:30", "08:00", "08:30", "09:30", "11:00", "13:00"]);
  assert.deepEqual(runTimes(generator, { BOT_GENERATOR_TIMES: "07:00, 06:00,25:00,bad" }), ["06:00", "07:00", "09:30", "11:00", "13:00"]);
  assert.deepEqual(runTimes(generator, { BOT_GENERATOR_RETRY_TIMES: "none" }), ["06:00", "06:30", "07:00", "07:30", "08:00", "08:30"]);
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

test("every chain can share the service's automation wallet, each with its own chain settings", () => {
  const chain = (key: string, chainId: number, isDefault: boolean, manager: string) => ({
    key, chainId, name: key, environment: "mainnet", rpcUrls: [`https://${key}.example`], explorerUrl: `https://${key}-scan.example`,
    nativeCurrency: { name: key, symbol: key.toUpperCase(), decimals: 18 }, enabled: true, default: isDefault,
    contracts: { marketManager: manager, parlay: manager.replace(/1$/, "2") },
    tokens: { USDT: { address: "0x00000000000000000000000000000000000000c1", decimals: 18 } },
  });
  const chains = parseEvmChainRegistry(JSON.stringify([
    chain("asset-chain", 42420, true, "0x00000000000000000000000000000000000000a1"),
    chain("bnb", 56, false, "0x00000000000000000000000000000000000000b1"),
  ]));
  const env = {
    AUTOMATION_PRIVATE_KEY: "0xshared",
    AUTOMATION_WALLET_ADDRESS: "0x00000000000000000000000000000000000000d1",
    EVM_CHAIN_AUTOMATION_KEYS_JSON: JSON.stringify({ "42420": { contractVerified: true }, "56": { contractVerified: true } }),
    PUBLIC_SITE_URL: "https://site.example",
  };
  const jobs = lifecycleJobs(chains, env, "mainnet");
  assert.deepEqual(jobs.map((job) => job.name), ["lifecycle-asset-chain", "lifecycle-bnb"]);
  const [asset, bnb] = jobs.map((job) => jobEnvironment(job, { ...env, CUSTOM_CHAIN_ID: "99" }));
  assert.equal(asset.AUTOMATION_PRIVATE_KEY, "0xshared");
  assert.equal(bnb.AUTOMATION_PRIVATE_KEY, "0xshared");
  assert.equal(bnb.AUTOMATION_WALLET_ADDRESS, "0x00000000000000000000000000000000000000d1");
  assert.equal(asset.ASSET_ORACLE_MARKET_MANAGER_ADDRESS, "0x00000000000000000000000000000000000000a1");
  assert.equal(bnb.ASSET_ORACLE_MARKET_MANAGER_ADDRESS, "0x00000000000000000000000000000000000000b1");
  assert.equal(bnb.PARLAY_ADDRESS, "0x00000000000000000000000000000000000000b2");
  assert.equal(bnb.CUSTOM_CHAIN_ID, "56");
  assert.equal(bnb.CUSTOM_CHAIN_NATIVE_SYMBOL, "BNB");
  assert.equal(asset.CUSTOM_CHAIN_ID, undefined);
});

test("a chain without contractVerified=true is refused even with a shared wallet", () => {
  const chains = parseEvmChainRegistry(JSON.stringify([42420, 56].map((chainId, i) => ({
    key: `c${chainId}`, chainId, environment: "mainnet", rpcUrls: ["https://rpc.example"], explorerUrl: "https://scan.example",
    nativeCurrency: { name: "N", symbol: "N", decimals: 18 }, default: i === 0,
    contracts: { marketManager: "0x00000000000000000000000000000000000000a1" },
    tokens: { USDT: { address: "0x00000000000000000000000000000000000000c1", decimals: 18 } },
  }))));
  assert.throws(() => lifecycleJobs(chains, {
    AUTOMATION_PRIVATE_KEY: "0xshared",
    AUTOMATION_WALLET_ADDRESS: "0x00000000000000000000000000000000000000d1",
    EVM_CHAIN_AUTOMATION_KEYS_JSON: JSON.stringify({ "42420": { contractVerified: true } }),
  }, "mainnet"), /56 needs/);
});

test("one chain's incomplete settings skip only that chain's job instead of stopping the bot", () => {
  const chains = parseEvmChainRegistry(JSON.stringify([42420, 56].map((chainId, i) => ({
    key: `c${chainId}`, chainId, environment: "mainnet", rpcUrls: ["https://rpc.example"], explorerUrl: "https://scan.example",
    nativeCurrency: { name: "N", symbol: "N", decimals: 18 }, default: i === 0,
    contracts: { marketManager: "0x00000000000000000000000000000000000000a1" },
    tokens: { USDT: { address: "0x00000000000000000000000000000000000000c1", decimals: 18 } },
  }))));
  const env = {
    AUTOMATION_PRIVATE_KEY: "0xshared",
    AUTOMATION_WALLET_ADDRESS: "0x00000000000000000000000000000000000000d1",
    EVM_CHAIN_AUTOMATION_KEYS_JSON: JSON.stringify({ "42420": { contractVerified: true } }),
  };
  const plan = planLifecycleJobs(chains, env, "mainnet");
  assert.deepEqual(plan.jobs.map((job) => job.name), ["lifecycle-c42420"]);
  assert.deepEqual(plan.problems.map((problem) => [problem.job, problem.chainId]), [["lifecycle-c56", 56]]);
  assert.match(plan.problems[0].reason, /56 needs/);

  const broken = planLifecycleJobs(chains, { ...env, EVM_CHAIN_AUTOMATION_KEYS_JSON: "{\"42420\": 0xsecret" }, "mainnet");
  assert.deepEqual(broken.jobs, []);
  assert.equal(broken.problems.length, 2);
  assert.equal(broken.problems[0].reason, "EVM_CHAIN_AUTOMATION_KEYS_JSON is not valid JSON.");
  assert.ok(!broken.problems.some((problem) => problem.reason.includes("0xsecret")));
});

test("each job gets a small database pool that gives idle connections back quickly", () => {
  // The service's DB_POOL_MAX (meant for the API) doesn't apply to the jobs: they share the pooler's 15 clients.
  const env = jobEnvironment(job("quick-rounds"), { DB_POOL_MAX: "10", DB_IDLE_TIMEOUT_MS: "10000" });
  assert.equal(env.DB_POOL_MAX, "3");
  assert.equal(env.DB_IDLE_TIMEOUT_MS, "1000");
  assert.equal(jobEnvironment(job("lifecycle"), { BOT_JOB_DB_POOL_MAX: "4" }).DB_POOL_MAX, "4");
  // A job holds one connection for its lock for the whole run, so it never gets fewer than 2.
  assert.equal(jobEnvironment(job("evidence"), { BOT_JOB_DB_POOL_MAX: "1" }).DB_POOL_MAX, "2");
  for (const item of [...BOT_JOBS, ...TIMED_JOBS]) assert.equal(jobEnvironment(item, {}).DB_POOL_MAX, "3");
});

test("each generator run time has its own category, so daily markets close at the same time every day", () => {
  assert.equal(generatorCategoryAt("06:00", {}), "Digital Assets");
  assert.equal(generatorCategoryAt("06:30", {}), "Economics");
  assert.equal(generatorCategoryAt("07:00", {}), "RWA");
  assert.equal(generatorCategoryAt("07:30", {}), "Regional");
  assert.equal(generatorCategoryAt("08:00", {}), "Sports");
  assert.equal(generatorCategoryAt("08:30", {}), "Sports");
  assert.equal(generatorCategoryAt("09:15", {}), undefined, "an unscheduled time takes the next category in turn");
  assert.equal(generatorCategoryAt(undefined, {}), undefined);
  // Every default run time is covered, and every category has a time.
  const generator = TIMED_JOBS.find((job) => job.name === "generator")!;
  for (const time of runTimes(generator, {})) assert.ok(GENERATOR_CATEGORY_TIMES[time] || isGeneratorRetryTime(time, {}), time);
  assert.deepEqual(new Set(Object.values(GENERATOR_CATEGORY_TIMES)), new Set(["Digital Assets", "Economics", "RWA", "Regional", "Sports"]));
  // The owner's list replaces the defaults; bad entries are ignored.
  const env = { BOT_GENERATOR_CATEGORIES: "06:00=Sports, 07:00=Weather,bad,06:30=RWA" };
  assert.equal(generatorCategoryAt("06:00", env), "Sports");
  assert.equal(generatorCategoryAt("06:30", env), "RWA");
  assert.equal(generatorCategoryAt("07:00", env), undefined);
});

test("three retry runs follow the morning runs, and the owner can change or switch them off", () => {
  assert.deepEqual(generatorRetryTimes({}), ["09:30", "11:00", "13:00"]);
  assert.deepEqual(generatorRetryTimes({ BOT_GENERATOR_RETRY_TIMES: "12:00, 10:00,bad" }), ["10:00", "12:00"]);
  assert.deepEqual(generatorRetryTimes({ BOT_GENERATOR_RETRY_TIMES: "none" }), []);
  assert.equal(isGeneratorRetryTime("09:30", {}), true);
  assert.equal(isGeneratorRetryTime("06:00", {}), false);
  // A category's own time always stays that category's run.
  assert.equal(isGeneratorRetryTime("06:00", { BOT_GENERATOR_RETRY_TIMES: "06:00" }), false);
  assert.equal(isGeneratorRetryTime(undefined, {}), false);
});

test("match cards run as their own job, apart from the lifecycle job", () => {
  const cards = job("match-cards");
  assert.equal(cards.script, "dist/workers/matchCardWorker.js");
  assert.ok(cards.timeoutSeconds < job("lifecycle").timeoutSeconds);
  assert.equal(intervalSeconds(cards, {}), 120);
  assert.equal(intervalSeconds(cards, { BOT_MATCH_CARDS_INTERVAL_SECONDS: "10" }), 60);
});

test("quick rounds starts 10 seconds before every 5-minute boundary, and no interval run starts in the 40 s before that", () => {
  const quick = job("quick-rounds");
  assert.deepEqual(quick.wakeAfterBoundary, { everySeconds: 300, offsetSeconds: -10, quietBeforeSeconds: 40 });
  const T = 1_796_000_100_000; // a 5-minute boundary, in ms
  // An interval run started 70 s before the boundary: its next 30 s start would fall in the quiet window, so the next
  // run is the wake, 10 s before the boundary.
  assert.equal(nextRunDelayMs(quick, 30_000, T - 70_000, T - 69_000), 59_000);
  // Interval runs well before the window keep their 30 s.
  assert.equal(nextRunDelayMs(quick, 30_000, T - 120_000, T - 110_000), 20_000);
  // The wake run itself (it waits inside until 2 s after the boundary): the next run comes on the usual interval.
  assert.equal(nextRunDelayMs(quick, 30_000, T - 10_000, T + 5_000), 15_000);
  // A run that started just before the wake time and ran past it: the next run starts at once (1 s floor).
  assert.equal(nextRunDelayMs(quick, 30_000, T - 11_000, T - 5_000), 1_000);
  // Other jobs keep their plain interval.
  assert.equal(nextRunDelayMs(job("lifecycle"), 60_000, T - 10_000, T - 9_000), 59_000);
});

test("other jobs don't start in the 15 s before a 5-minute boundary, or while its Quick Rounds run is going", () => {
  const T = 1_796_000_100_000; // a 5-minute boundary, in ms
  assert.equal(boundaryHoldMs(T - 20_000, false), 0);
  assert.equal(boundaryHoldMs(T - 15_000, false), 15_000);
  assert.equal(boundaryHoldMs(T - 3_000, false), 3_000);
  // At the boundary with the Quick Rounds run going: wait in 1-second steps until it ends, at most 45 s after.
  assert.equal(boundaryHoldMs(T, true), 1_000);
  assert.equal(boundaryHoldMs(T + 20_000, true), 1_000);
  assert.equal(boundaryHoldMs(T + 44_500, true), 500);
  assert.equal(boundaryHoldMs(T + 45_000, true), 0);
  // The run is over: start at once.
  assert.equal(boundaryHoldMs(T + 5_000, false), 0);
  // Just before the boundary with a run going (the wake run starts 10 s early): wait past the boundary, then recheck.
  assert.equal(boundaryHoldMs(T - 8_000, true), 9_000);
  // A Quick Rounds run started 10 s before the boundary counts as the boundary's run.
  assert.ok(boundaryHoldMs(T - 10_000, true) > 0);
});
