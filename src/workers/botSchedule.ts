/** Timing helpers for the always-on bot (botSupervisor.ts). Pure, so they can be tested. */
import { NETWORK } from "../config/network.js";
import { EVM_CHAINS } from "../config/chainRegistry.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { botJobIdleTimeoutMs, botJobPoolMax } from "../config/databaseLimits.js";

export type BotJob = {
  name: string;
  /** The compiled worker, run as its own short-lived process. */
  script: string;
  /** Environment variable that overrides the interval, in seconds. */
  intervalEnv: string;
  defaultSeconds: number;
  minSeconds: number;
  /** A run that takes longer than this is stopped so it cannot block the next one. */
  timeoutSeconds: number;
  /**
   * Also start a run this many seconds after every multiple of `everySeconds` (Unix time), as well as on the interval.
   * Quick Rounds uses it to read each round's closing price about 2 seconds after the round ends.
   */
  wakeAfterBoundary?: { everySeconds: number; offsetSeconds: number; quietBeforeSeconds?: number };
  /** Settings the worker needs, applied only when the owner has not set them. */
  env: Record<string, string>;
  /**
   * Chain-scoped settings for one chain's lifecycle job when several chains share this one service. They always win
   * over the service's own settings, so a BNB or Base job never falls back to the Asset Chain values set on the
   * service. A null value removes that setting for the job.
   */
  chainEnv?: Record<string, string | null>;
};

/** A lifecycle job that could not be set up, with a reason that holds no secret (shown on Health and in Telegram). */
export type LifecycleSetupProblem = { job: string; chainId: number; reason: string };

type ChainCredentials = Record<string, { privateKey?: string; walletAddress?: string; contractVerified?: boolean }>;

const LIFECYCLE_BASE = {
  script: "dist/workers/automateMarketLifecycle.js",
  intervalEnv: "BOT_LIFECYCLE_INTERVAL_SECONDS",
  defaultSeconds: 60,
  minSeconds: 30,
  timeoutSeconds: 540,
};

function readChainCredentials(env: NodeJS.ProcessEnv): ChainCredentials {
  try {
    const raw = env.EVM_CHAIN_AUTOMATION_KEYS_JSON?.trim();
    if (!raw) throw new Error("EVM_CHAIN_AUTOMATION_KEYS_JSON is required when multiple mainnet chains are enabled.");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("EVM_CHAIN_AUTOMATION_KEYS_JSON must be an object keyed by chain ID.");
    return parsed as ChainCredentials;
  } catch (error) {
    // JSON.parse's own message can quote part of the text, and that text holds private keys.
    if (error instanceof SyntaxError) throw new Error("EVM_CHAIN_AUTOMATION_KEYS_JSON is not valid JSON.");
    throw new Error(error instanceof Error ? error.message : "Invalid EVM_CHAIN_AUTOMATION_KEYS_JSON.");
  }
}

function chainLifecycleJob(chain: (typeof EVM_CHAINS)[number], credentials: ChainCredentials, env: NodeJS.ProcessEnv): BotJob {
  const manager = chain.contracts.marketManager
    ?? (chain.default ? CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS : undefined);
  const token = chain.tokens.USDT;
  const entry = credentials[String(chain.chainId)];
  // One automation wallet can serve every chain: a chain's entry may leave out privateKey and walletAddress, and
  // then uses the service's own AUTOMATION_PRIVATE_KEY and AUTOMATION_WALLET_ADDRESS. Each chain still needs its
  // own contractVerified=true. Nonces stay separate because each chain's job is its own process on its own RPC.
  const privateKey = entry?.privateKey?.trim() || env.AUTOMATION_PRIVATE_KEY?.trim();
  const walletAddress = entry?.walletAddress?.trim() || env.AUTOMATION_WALLET_ADDRESS?.trim();
  if (!manager || !token || !privateKey || !walletAddress || entry?.contractVerified !== true) {
    throw new Error(`Enabled lifecycle chain ${chain.chainId} needs a marketManager, USDT token, an automation wallet (its own or the service's AUTOMATION_PRIVATE_KEY/AUTOMATION_WALLET_ADDRESS), and contractVerified=true.`);
  }
  const chainEnv: Record<string, string | null> = {
    NETWORK: "mainnet",
    ASSET_CHAIN_ID: String(chain.chainId),
    ASSET_CHAIN_RPC_URL: chain.rpcUrls[0],
    ASSET_CHAIN_EXPLORER_URL: chain.explorerUrl,
    ASSET_ORACLE_MARKET_MANAGER_ADDRESS: manager,
    ASSET_ORACLE_NEW_CONTRACT_VERIFIED: "true",
    AUTOMATION_PRIVATE_KEY: privateKey,
    AUTOMATION_WALLET_ADDRESS: walletAddress,
    // Parlay and exchange housekeeping uses this chain's own contracts; off when the chain has none.
    PARLAY_ADDRESS: chain.contracts.parlay ?? null,
    POSITION_EXCHANGE_ADDRESS: chain.contracts.positionExchange ?? null,
  };
  const customKeys = [
    "CUSTOM_CHAIN_ID", "CUSTOM_CHAIN_NAME", "CUSTOM_CHAIN_RPC_URL", "CUSTOM_CHAIN_EXPLORER_URL",
    "CUSTOM_CHAIN_FEE_TOKEN_ADDRESS", "CUSTOM_CHAIN_FEE_TOKEN_SYMBOL", "CUSTOM_CHAIN_SITE_URLS", "CUSTOM_CHAIN_NATIVE_SYMBOL",
  ];
  if (!chain.default) {
    chainEnv.CUSTOM_CHAIN_ID = String(chain.chainId);
    chainEnv.CUSTOM_CHAIN_NAME = chain.name;
    chainEnv.CUSTOM_CHAIN_RPC_URL = chain.rpcUrls[0];
    chainEnv.CUSTOM_CHAIN_EXPLORER_URL = chain.explorerUrl;
    chainEnv.CUSTOM_CHAIN_FEE_TOKEN_ADDRESS = token.address;
    chainEnv.CUSTOM_CHAIN_FEE_TOKEN_SYMBOL = "USDT";
    chainEnv.CUSTOM_CHAIN_NATIVE_SYMBOL = chain.nativeCurrency.symbol;
    chainEnv.CUSTOM_CHAIN_SITE_URLS = env.PUBLIC_SITE_URL?.trim() || NETWORK.corsOrigins[0];
  } else {
    // The Asset Chain job must never pick up another chain's override.
    for (const key of customKeys) chainEnv[key] = null;
  }
  return { ...LIFECYCLE_BASE, name: `lifecycle-${chain.key}`, env: {}, chainEnv };
}

/**
 * The lifecycle jobs to run, and the chains left out because their settings are incomplete. One chain's bad or
 * missing settings no longer stop the bot: that chain is skipped and reported, and every other job (feeds, evidence,
 * Quick Rounds, the other chains) keeps running. Before, the error was thrown while the bot loaded, so a single bad
 * setting stopped every job.
 */
export function planLifecycleJobs(chains: typeof EVM_CHAINS = EVM_CHAINS, env: NodeJS.ProcessEnv = process.env, networkName: string = NETWORK.name): { jobs: BotJob[]; problems: LifecycleSetupProblem[] } {
  // Keep the existing testnet deployment isolated from the mainnet registry.
  if (networkName === "testnet" || chains.length <= 1) {
    return {
      jobs: [{
        ...LIFECYCLE_BASE, name: "lifecycle",
        env: {
          ASSET_CHAIN_RPC_URL: NETWORK.defaultRpcUrl,
          ASSET_CHAIN_ID: String(NETWORK.chainId),
          ASSET_CHAIN_EXPLORER_URL: NETWORK.explorerUrl,
        },
      }],
      problems: [],
    };
  }
  const enabled = chains.filter((chain) => chain.enabled);
  let credentials: ChainCredentials;
  try {
    credentials = readChainCredentials(env);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Invalid EVM_CHAIN_AUTOMATION_KEYS_JSON.";
    return { jobs: [], problems: enabled.map((chain) => ({ job: `lifecycle-${chain.key}`, chainId: chain.chainId, reason })) };
  }
  const jobs: BotJob[] = [];
  const problems: LifecycleSetupProblem[] = [];
  for (const chain of enabled) {
    try {
      jobs.push(chainLifecycleJob(chain, credentials, env));
    } catch (error) {
      problems.push({ job: `lifecycle-${chain.key}`, chainId: chain.chainId, reason: error instanceof Error ? error.message : "Invalid lifecycle settings." });
    }
  }
  return { jobs, problems };
}

/** The lifecycle jobs; throws when any enabled chain's settings are incomplete (planLifecycleJobs skips it instead). */
export function lifecycleJobs(chains: typeof EVM_CHAINS = EVM_CHAINS, env: NodeJS.ProcessEnv = process.env, networkName: string = NETWORK.name): BotJob[] {
  const plan = planLifecycleJobs(chains, env, networkName);
  if (plan.problems.length) throw new Error(plan.problems[0].reason);
  return plan.jobs;
}

const LIFECYCLE_PLAN = planLifecycleJobs();
/** Lifecycle chains the bot left out at start because their settings are incomplete (empty when all is well). */
export const BOT_SETUP_PROBLEMS: readonly LifecycleSetupProblem[] = LIFECYCLE_PLAN.problems;

/**
 * The three workers GitHub Actions used to start on a schedule.
 * - lifecycle: publishes approved markets, settles, finalises, sends Telegram alerts. Every minute.
 * - resolution: reads fresh results and prepares validator recommendations. Every 5 minutes, because each run
 *   calls the data providers and their free plans are limited.
 * - evidence: collects provider evidence for every market that is ready. Every 2 minutes: most runs only read the
 *   database, and a provider is called only for a ready market that has no evidence yet.
 */
export const BOT_JOBS: readonly BotJob[] = [
  ...LIFECYCLE_PLAN.jobs,
  {
    name: "resolution",
    script: "dist/workers/marketResolutionVerificationWorker.js",
    intervalEnv: "BOT_RESOLUTION_INTERVAL_SECONDS",
    defaultSeconds: 300,
    minSeconds: 120,
    timeoutSeconds: 480,
    env: {
      MARKET_RESOLUTION_VERIFICATION_WORKER_ENABLED: "true",
      MARKET_RESOLUTION_REQUIRE_TARGET_IDS: "false",
      MARKET_RESOLUTION_MAX_PER_RUN: "30",
    },
  },
  {
    name: "evidence",
    script: "dist/workers/marketEvidenceWorker.js",
    intervalEnv: "BOT_EVIDENCE_INTERVAL_SECONDS",
    defaultSeconds: 120,
    minSeconds: 30,
    timeoutSeconds: 480,
    env: {
      MARKET_EVIDENCE_WORKER_ENABLED: "true",
      MARKET_EVIDENCE_MAX_PER_RUN: "100",
    },
  },
  {
    // Reads Start / Stop messages sent to the bot so people can connect Telegram alerts.
    name: "telegram",
    script: "dist/workers/telegramUpdatesWorker.js",
    intervalEnv: "BOT_TELEGRAM_INTERVAL_SECONDS",
    defaultSeconds: 10,
    minSeconds: 5,
    timeoutSeconds: 60,
    env: {},
  },
  {
    // Asset Oracle Verify: evidence for partner questions, finalizing results, dispute timeouts. It exits at once
    // unless VERIFY_ENABLED=true, so it costs nothing while Verify is off. It is never switched on from here.
    name: "verify",
    script: "dist/workers/verifyResolutionWorker.js",
    intervalEnv: "BOT_VERIFY_INTERVAL_SECONDS",
    defaultSeconds: 120,
    minSeconds: 30,
    timeoutSeconds: 300,
    env: {},
  },
  {
    // Asset Oracle Data: reads each data feed when it is due and stores the value with its fingerprint. It exits at
    // once unless DATA_FEEDS_ENABLED=true, so it uses no provider quota until the owner switches it on.
    name: "data",
    script: "dist/workers/dataFeedWorker.js",
    intervalEnv: "BOT_DATA_INTERVAL_SECONDS",
    defaultSeconds: 300,
    minSeconds: 60,
    timeoutSeconds: 300,
    env: {},
  },
  {
    // Quick Rounds (5-minute up/down): records each asset's price at each 5-minute boundary with its own operator
    // wallet. Owner, 28 Dec 2026: woken 2 seconds after every boundary, so a round is settled within seconds of its end
    // (from the exchanges' trades); the 30-second runs catch up anything that waited for the 1-minute candles. It exits
    // at once unless QUICK_ROUNDS_OPERATOR_PRIVATE_KEY and at least one Quick Rounds address are set.
    name: "quick-rounds",
    script: "dist/workers/quickRoundsWorker.js",
    intervalEnv: "BOT_QUICK_ROUNDS_INTERVAL_SECONDS",
    defaultSeconds: 30,
    minSeconds: 15,
    timeoutSeconds: 180,
    // No interval run starts in the 40 seconds before a wake: such a run (up to about 35 s on testnet) held up the
    // wake run, so results came about 16 s after the round ended (owner, 28 Dec 2026).
    // Owner, 28 Dec 2026: the wake run starts 10 s before the round's end; the worker gets ready, then waits until 2 s
    // after it (quickRoundsWorker.ts, warmStart).
    wakeAfterBoundary: { everySeconds: 300, offsetSeconds: -10, quietBeforeSeconds: 40 },
    env: {},
  },
  {
    // Match cards (owner, 27 Dec 2026): opens, closes, settles and pays the cards on their own, apart from the lifecycle
    // job, so a slow lifecycle run can't hold them up. It exits at once unless MATCH_CARDS_ADDRESS is set (testnet).
    name: "match-cards",
    script: "dist/workers/matchCardWorker.js",
    intervalEnv: "BOT_MATCH_CARDS_INTERVAL_SECONDS",
    defaultSeconds: 120,
    minSeconds: 60,
    timeoutSeconds: 420,
    env: {},
  },
];

/**
 * Pure: how long the job's loop waits before its next run, in ms: until the interval since the last run started is up,
 * or, for a job woken after boundaries, until the next boundary plus its offset if that comes first. At least 1 second.
 */
export function nextRunDelayMs(job: Pick<BotJob, "wakeAfterBoundary">, everyMs: number, startedAtMs: number, nowMs: number): number {
  let wait = everyMs - (nowMs - startedAtMs);
  const wake = job.wakeAfterBoundary;
  if (wake && wake.everySeconds > 0) {
    const everyBoundaryMs = wake.everySeconds * 1000;
    const offsetMs = wake.offsetSeconds * 1000;
    // The next boundary wake after the last run started (a run that started at or after a wake already covered it).
    let nextWake = Math.floor((startedAtMs - offsetMs) / everyBoundaryMs) * everyBoundaryMs + everyBoundaryMs + offsetMs;
    if (nextWake <= startedAtMs) nextWake += everyBoundaryMs;
    // An interval run due just before the wake waits for the wake instead, so the wake run never queues behind it.
    const quietMs = (wake.quietBeforeSeconds ?? 0) * 1000;
    if (nowMs + wait >= nextWake - quietMs) wait = nextWake - nowMs;
    wait = Math.min(wait, nextWake - nowMs);
  }
  return Math.max(1000, wait);
}

/**
 * Testnet, 28 Dec 2026: the bot runs on a small server, and every job is a separate process that takes a few seconds of
 * processor time just to start. When other jobs started around a round's end, every step of settling it (exchange,
 * database and chain reads alike) slowed down about threefold, and results came 35 to 55 seconds after the end instead
 * of 10 to 20. So no other job starts a run in the 15 seconds before a boundary or while the boundary's Quick Rounds
 * run is going (at most 45 seconds after the boundary). The other jobs wait at most about a minute, every 5 minutes.
 */
export const BOUNDARY_HOLD_BEFORE_SECONDS = 15;
export const BOUNDARY_HOLD_AFTER_SECONDS = 45;

/**
 * Pure: how long a job other than Quick Rounds waits before starting a run at `nowMs`, in ms (0 = start now).
 * `quickRoundsBusy`: the boundary's Quick Rounds run is still going. `everySeconds`: the boundary spacing (300).
 */
export function boundaryHoldMs(nowMs: number, quickRoundsBusy: boolean, everySeconds: number = 300): number {
  const everyMs = everySeconds * 1000;
  const sinceBoundary = ((nowMs % everyMs) + everyMs) % everyMs;
  const untilBoundary = everyMs - sinceBoundary;
  if (untilBoundary <= BOUNDARY_HOLD_BEFORE_SECONDS * 1000) return untilBoundary + (quickRoundsBusy ? 1000 : 0);
  if (quickRoundsBusy && sinceBoundary < BOUNDARY_HOLD_AFTER_SECONDS * 1000) return Math.min(1000, BOUNDARY_HOLD_AFTER_SECONDS * 1000 - sinceBoundary);
  return 0;
}

/** The interval for a job in seconds: the owner's setting, never below the job's safe minimum. */
export function intervalSeconds(job: BotJob, env: NodeJS.ProcessEnv): number {
  const configured = Number(env[job.intervalEnv]);
  const wanted = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : job.defaultSeconds;
  return Math.max(job.minSeconds, wanted);
}

/**
 * Jobs that run at fixed times of day (Lagos time), not on an interval.
 * - generator: makes the day's market candidates, one category per run, at 06:00–08:30 every 30
 *   minutes (BOT_GENERATOR_TIMES overrides, e.g. "06:00,06:30,07:00"). It skips markets that
 *   already exist, so a repeated run never makes duplicates. Each run time has its own category
 *   (GENERATOR_CATEGORY_TIMES below), so a category's daily markets close at the same time every day.
 */
export type TimedJob = {
  name: string;
  script: string;
  timesEnv: string;
  defaultTimes: readonly string[];
  timeoutSeconds: number;
  env: Record<string, string>;
};

export const TIMED_JOBS: readonly TimedJob[] = [
  {
    name: "generator",
    script: "dist/workers/marketProposalGeneratorWorker.js",
    timesEnv: "BOT_GENERATOR_TIMES",
    defaultTimes: ["06:00", "06:30", "07:00", "07:30", "08:00", "08:30"],
    // A full day's run creates about 80 markets at a few seconds each, so 4 minutes stopped it before the end of
    // the template list. 15 minutes still finishes well before the next half-hour run.
    timeoutSeconds: 900,
    env: { MARKET_PROPOSAL_GENERATOR_ENABLED: "true" },
  },
];

/**
 * Owner, 22 Dec 2026 ("Fix the times"): each category runs at the same Lagos time every day, so its daily markets
 * close at the same time every day. Before this the categories took turns, and each one ran 30 minutes earlier every
 * day. 08:30 is a second Sports run, for matches listed after 08:00; markets already made are skipped.
 * BOT_GENERATOR_CATEGORIES overrides, e.g. "06:00=Digital Assets,06:30=Economics". A run time with no category here
 * takes the next category in turn, as before.
 */
export const GENERATOR_CATEGORY_TIMES: Readonly<Record<string, string>> = {
  "06:00": "Digital Assets",
  "06:30": "Economics",
  "07:00": "RWA",
  "07:30": "Regional",
  "08:00": "Sports",
  "08:30": "Sports",
};

const GENERATOR_CATEGORY_NAMES = new Set(["Digital Assets", "Economics", "Regional", "RWA", "Sports"]);

/**
 * Owner, 23 Dec 2026: three retry runs after the morning runs. Each tries again only the markets that could not be
 * made earlier today (a provider down, no price yet) and any category whose run did not finish; a category where
 * everything worked makes no provider calls. BOT_GENERATOR_RETRY_TIMES overrides (empty list: "none").
 */
export const GENERATOR_RETRY_TIMES = ["09:30", "11:00", "13:00"] as const;

/** The retry run times as "HH:MM" (Lagos time). */
export function generatorRetryTimes(env: NodeJS.ProcessEnv): string[] {
  const raw = env.BOT_GENERATOR_RETRY_TIMES?.trim();
  if (raw === undefined || raw === "") return [...GENERATOR_RETRY_TIMES];
  if (raw.toLowerCase() === "none") return [];
  const times = raw.split(",").map((value) => value.trim()).filter((value) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value));
  return times.length > 0 ? [...new Set(times)].sort() : [...GENERATOR_RETRY_TIMES];
}

/** True when this Lagos time is a retry run (and not also a category's own time). */
export function isGeneratorRetryTime(minute: string | undefined, env: NodeJS.ProcessEnv): boolean {
  return minute !== undefined && generatorRetryTimes(env).includes(minute) && generatorCategoryAt(minute, env) === undefined;
}

/** The category for a generator run at this Lagos time, or undefined to take the next in turn. */
export function generatorCategoryAt(minute: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (!minute) return undefined;
  const configured: Record<string, string> = {};
  for (const entry of (env.BOT_GENERATOR_CATEGORIES ?? "").split(",")) {
    const [time, ...rest] = entry.split("=");
    const category = rest.join("=").trim();
    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(time?.trim() ?? "") && GENERATOR_CATEGORY_NAMES.has(category)) configured[time.trim()] = category;
  }
  const map = Object.keys(configured).length > 0 ? configured : GENERATOR_CATEGORY_TIMES;
  return map[minute];
}

/** The job's run times as "HH:MM" (Lagos time): the owner's list if it is valid, else the defaults. */
export function runTimes(job: TimedJob, env: NodeJS.ProcessEnv): string[] {
  const configured = (env[job.timesEnv] ?? "").split(",").map((value) => value.trim())
    .filter((value) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value));
  const times = configured.length > 0 ? configured : [...job.defaultTimes];
  // The generator's retry runs are added to its times, even when the owner has set BOT_GENERATOR_TIMES.
  if (job.name === "generator") times.push(...generatorRetryTimes(env));
  return [...new Set(times)].sort();
}

/** The current date and minute in Lagos, e.g. { day: "2026-11-18", minute: "06:30" }. */
export function lagosClock(now: Date = new Date()): { day: string; minute: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now).map((part) => [part.type, part.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, minute: `${parts.hour}:${parts.minute}` };
}

/** The environment a job's process receives: the job's defaults, overridden by anything the owner has set. */
export function jobEnvironment(job: { env: Record<string, string>; chainEnv?: Record<string, string | null> }, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...env };
  for (const [key, value] of Object.entries(job.env)) {
    if (merged[key] === undefined || merged[key] === "") merged[key] = value;
  }
  // One chain's job in a shared multi-chain service: its chain settings always replace the service's own.
  for (const [key, value] of Object.entries(job.chainEnv ?? {})) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  merged.DATABASE_SSL_REJECT_UNAUTHORIZED ??= "true";
  // Every job is its own process with its own pool, and they share the database's connection limit with the API and
  // with each other (15 clients on the Supabase pooler), so a job's pool is small and gives idle connections back
  // quickly. The service's own DB_POOL_MAX is for the API and doesn't apply here. See config/databaseLimits.ts.
  merged.DB_POOL_MAX = String(botJobPoolMax(env));
  merged.DB_IDLE_TIMEOUT_MS = String(botJobIdleTimeoutMs(env));
  return merged;
}
