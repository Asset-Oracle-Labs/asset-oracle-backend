import { NETWORK } from "../config/network.js";

/**
 * The proposal generator's advisory lock. Must be unique per worker: evidence = 4242182, resolution verification =
 * 4242183, lifecycle = 42421001. Sharing an ID makes one worker silently skip its run. Testnet keeps its historical
 * lock number; mainnet gets its own so the two never block each other on a shared database. The lifecycle bot takes
 * the same lock before it finishes a stopped run's approvals, so it never works beside a running generator.
 */
export const GENERATOR_LOCK_ID = NETWORK.name === "testnet" ? 4242184 : 4242184 + 100_000;
