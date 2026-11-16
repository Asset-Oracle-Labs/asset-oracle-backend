/** Timing helpers for the always-on bot (botSupervisor.ts). Pure, so they can be tested. */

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
  /** Settings the worker needs, applied only when the owner has not set them. */
  env: Record<string, string>;
};

/**
 * The three workers GitHub Actions used to start on a schedule.
 * - lifecycle: publishes approved markets, settles, finalises, sends Telegram alerts. Every minute.
 * - resolution: reads fresh results and prepares validator recommendations. Every 5 minutes, because each run
 *   calls the data providers and their free plans are limited.
 * - evidence: collects provider evidence for every market that is ready. Every minute: most runs only read the database,
 *   and a provider is called only for a ready market that has no evidence yet.
 */
export const BOT_JOBS: readonly BotJob[] = [
  {
    name: "lifecycle",
    script: "dist/workers/automateMarketLifecycle.js",
    intervalEnv: "BOT_LIFECYCLE_INTERVAL_SECONDS",
    defaultSeconds: 60,
    minSeconds: 30,
    timeoutSeconds: 540,
    env: {
      ASSET_CHAIN_RPC_URL: "https://enugu-rpc.assetchain.org",
      ASSET_CHAIN_ID: "42421",
      ASSET_CHAIN_EXPLORER_URL: "https://scan-testnet.assetchain.org",
    },
  },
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
    defaultSeconds: 60,
    minSeconds: 30,
    timeoutSeconds: 480,
    env: {
      MARKET_EVIDENCE_WORKER_ENABLED: "true",
      MARKET_EVIDENCE_MAX_PER_RUN: "100",
    },
  },
];

/** The interval for a job in seconds: the owner's setting, never below the job's safe minimum. */
export function intervalSeconds(job: BotJob, env: NodeJS.ProcessEnv): number {
  const configured = Number(env[job.intervalEnv]);
  const wanted = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : job.defaultSeconds;
  return Math.max(job.minSeconds, wanted);
}

/** The environment a job's process receives: the job's defaults, overridden by anything the owner has set. */
export function jobEnvironment(job: BotJob, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...env };
  for (const [key, value] of Object.entries(job.env)) {
    if (merged[key] === undefined || merged[key] === "") merged[key] = value;
  }
  merged.DATABASE_SSL_REJECT_UNAUTHORIZED ??= "true";
  return merged;
}
