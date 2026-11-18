import type { Hex } from "viem";
import { NETWORK } from "../config/network.js";

/** Faucet settings, kept free of database imports so they can be tested on their own. */
export type FaucetConfig = {
  enabled: boolean;
  amountWhole: number;
  privateKey: Hex | null;
  reason: string | null;
};

/** Reads the faucet settings. Pure, so it can be tested. */
export function readFaucetConfig(env: NodeJS.ProcessEnv = process.env, isTestnet = NETWORK.name === "testnet"): FaucetConfig {
  const amountWhole = Math.min(100, Math.max(1, Math.trunc(Number(env.TEST_USDC_FAUCET_AMOUNT || "10")) || 10));
  const raw = env.TEST_USDC_FAUCET_PRIVATE_KEY?.trim();
  const privateKey = raw && /^0x[0-9a-fA-F]{64}$/.test(raw) ? (raw as Hex) : null;
  if (!isTestnet) return { enabled: false, amountWhole, privateKey: null, reason: "The faucet exists only on testnet." };
  if (!privateKey) return { enabled: false, amountWhole, privateKey: null, reason: "The faucet wallet is not set up yet." };
  return { enabled: true, amountWhole, privateKey, reason: null };
}

