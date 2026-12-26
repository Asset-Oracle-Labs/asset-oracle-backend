import type { Address } from "viem";
import { createEvmPublicClient } from "../config/chainRegistry.js";
import { ToolError } from "./protocol.js";

const TRADING_FEE_ABI = [
  { type: "function", name: "tradingFeeBps", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
] as const;

/** The contracts never charge more than 10% (Markets V7's own fee is 2%); anything else read back is refused. */
const MAX_TRADING_FEE_BPS = 1_000n;

/**
 * The trading fee a market contract charges on top of each stake: 1% on Markets V5 (testnet) and V6 (BNB Smart Chain,
 * Base), 2% on Markets V7 (Asset Chain mainnet since 26 Dec 2026). Read from the contract itself, so an approval this
 * connector prepares always covers what the contract takes.
 */
export async function readTradingFeeBps(chainId: number, manager: Address): Promise<bigint> {
  let bps: bigint;
  try {
    bps = await createEvmPublicClient(chainId).readContract({ address: manager, abi: TRADING_FEE_ABI, functionName: "tradingFeeBps" });
  } catch {
    throw new ToolError("The market contract's trading fee couldn't be read. Try again shortly.");
  }
  if (bps <= 0n || bps > MAX_TRADING_FEE_BPS) throw new ToolError("The market contract reported an unexpected trading fee. Try again shortly.");
  return bps;
}
