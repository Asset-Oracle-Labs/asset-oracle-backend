import "dotenv/config";
import { ethers } from "hardhat";
import { MAINNET_DEPLOYER, MAINNET_OWNER, MAINNET_TREASURY, MAINNET_VALIDATOR_POOL, assertOwnerPinned } from "./mainnet-config";
import { BASE_CHAIN_ID, BASE_USDT, BASE_USDT_DECIMALS } from "./base-config";

// Read-only Base Mainnet preflight. This script never submits transactions.
async function main() {
  console.log("Asset Oracle: read-only Base Mainnet preflight");
  const network = await ethers.provider.getNetwork();
  if (network.chainId !== BASE_CHAIN_ID) throw new Error(`Wrong network: expected chain ID ${BASE_CHAIN_ID}, received ${network.chainId}`);
  console.log(`PASS chain ID: ${network.chainId}`);
  assertOwnerPinned();

  const code = await ethers.provider.getCode(BASE_USDT);
  if (code === "0x") throw new Error(`No contract code at Base USDT address ${BASE_USDT}`);
  const token = new ethers.Contract(BASE_USDT, [
    "function symbol() view returns (string)",
    "function decimals() view returns (uint8)",
    "function name() view returns (string)"
  ], ethers.provider);
  const [symbol, decimals, name] = await Promise.all([token.symbol(), token.decimals(), token.name()]);
  if (String(symbol) !== "USDT") throw new Error(`Base token symbol mismatch: expected USDT, received ${symbol}`);
  if (Number(decimals) !== BASE_USDT_DECIMALS) throw new Error(`Base USDT decimals mismatch: expected ${BASE_USDT_DECIMALS}, received ${decimals}`);
  console.log(`PASS Base USDT: ${name} (${symbol}), ${decimals} decimals at ${BASE_USDT}`);
  console.log("NOTICE: this is the bridged Base USDT representation, not a Tether-issued Base deployment.");

  const expected = [
    ["OWNER_WALLET_ADDRESS", MAINNET_OWNER],
    ["TREASURY_ADDRESS", MAINNET_TREASURY],
    ["VALIDATOR_REWARD_POOL_ADDRESS", MAINNET_VALIDATOR_POOL],
    ["USDT_TOKEN_ADDRESS", BASE_USDT]
  ] as const;
  for (const [key, address] of expected) {
    const value = process.env[key]?.trim();
    if (value && ethers.getAddress(value) !== ethers.getAddress(address)) throw new Error(`${key} must be ${address}`);
    console.log(`${value ? "PASS" : "INFO"} ${key}: ${value ? address : "not set (optional for deployment preflight)"}`);
  }

  const balance = await ethers.provider.getBalance(MAINNET_DEPLOYER);
  console.log(`INFO deployer ${MAINNET_DEPLOYER} balance: ${ethers.formatEther(balance)} ETH`);
  const [deployer] = await ethers.getSigners();
  if (deployer && deployer.address.toLowerCase() !== MAINNET_DEPLOYER.toLowerCase()) {
    throw new Error(`DEPLOYER_PRIVATE_KEY must belong to the pinned deployer ${MAINNET_DEPLOYER}`);
  }
  console.log("BASE PREFLIGHT PASSED. Read-only checks only; no transactions were submitted.");
}

main().catch((error) => {
  console.error("BASE PREFLIGHT FAILED:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
