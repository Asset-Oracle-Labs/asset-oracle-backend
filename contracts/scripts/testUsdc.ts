import { ethers } from "hardhat";

/** Asset Chain's own test USDC on Enugu (the original testnet token). */
export const ASSET_CHAIN_ENUGU_USDC = "0xc33741fddEBeA854d265db6F9707900Efb0211a2";

/**
 * Testnet deploys accept Asset Chain's test USDC or our own Asset Oracle Test USDC (tUSDC). A tUSDC address is
 * checked on-chain: it must be a contract named "Asset Oracle Test USDC", symbol tUSDC, 6 decimals, with the
 * 100-a-day claim. Anything else is refused.
 */
export async function assertTestnetToken(address: string): Promise<"asset-chain-usdc" | "tusdc"> {
  const token = ethers.getAddress(address);
  if (token.toLowerCase() === ASSET_CHAIN_ENUGU_USDC.toLowerCase()) return "asset-chain-usdc";
  const code = await ethers.provider.getCode(token);
  if (!code || code === "0x") throw new Error(`Refusing deployment: ${token} is not a contract.`);
  const test = await ethers.getContractAt("TestUSDC", token);
  const [name, symbol, decimals, claim] = await Promise.all([
    test.name(), test.symbol(), test.decimals(), test.CLAIM_AMOUNT(),
  ]).catch(() => { throw new Error(`Refusing deployment: ${token} is not Asset Oracle Test USDC.`); });
  if (name !== "Asset Oracle Test USDC" || symbol !== "tUSDC" || Number(decimals) !== 6 || claim !== 100_000_000n) {
    throw new Error(`Refusing deployment: ${token} is not Asset Oracle Test USDC (tUSDC, 6 decimals).`);
  }
  return "tusdc";
}
