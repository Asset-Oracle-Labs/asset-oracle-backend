import { ethers } from "hardhat";
import { assertTestnetToken } from "./testUsdc";

/**
 * Deploys Asset Oracle Quick Rounds (5-minute up/down on one asset: BTC, ETH, GOLD, SOL, BNB, ZEC, HYPE, XRP or PI) on the Enugu testnet.
 * The owner wallet owns it from the start (no acceptOwnership step). The operator is a dedicated bot wallet that
 * only records prices, separate from the Markets bot so their transactions never clash.
 *
 * QUICK_ROUNDS_OPERATOR_ADDRESS: the operator (bot) wallet's public address.
 */
const ENUGU_CHAIN_ID = 42421n;
const ENUGU = {
  owner: "0x3d3724d20d9d5db5a40819869057b37465a0c67d",
  treasury: "0x650fBE31b1710b27Ea9eBe03862BC93145Fb3d77",
  usdc: "0xc33741fddEBeA854d265db6F9707900Efb0211a2",
};


/** Which asset this deployment is for (QUICK_ROUNDS_ASSET: BTC, ETH, GOLD, SOL, BNB, ZEC, HYPE, XRP or PI; default BTC). Same contract for all. */
function assetNames(prefix: "VITE_TESTNET_" | "VITE_") {
  const asset = String(process.env.QUICK_ROUNDS_ASSET ?? "BTC").trim().toUpperCase();
  if (!["BTC", "ETH", "GOLD", "SOL", "BNB", "ZEC", "HYPE", "XRP", "PI"].includes(asset)) throw new Error(`QUICK_ROUNDS_ASSET must be BTC, ETH, GOLD, SOL, BNB, ZEC, HYPE, XRP or PI (got ${asset}).`);
  const part = asset === "BTC" ? "" : `${asset}_`;
  return { asset, backend: `QUICK_ROUNDS_${part}ADDRESS`, site: `${prefix}QUICK_ROUNDS_${part}ADDRESS`, block: `${prefix}QUICK_ROUNDS_${part}START_BLOCK` };
}

async function main() {
  const names = assetNames("VITE_TESTNET_");
  const network = await ethers.provider.getNetwork();
  if (network.chainId !== ENUGU_CHAIN_ID) throw new Error(`Refusing deployment: chain ${network.chainId} is not Enugu testnet (42421).`);
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer configured. Set DEPLOYER_PRIVATE_KEY.");
  const operator = ethers.getAddress(String(process.env.QUICK_ROUNDS_OPERATOR_ADDRESS ?? "").trim());
  for (const reserved of [ENUGU.owner, ENUGU.treasury, deployer.address]) {
    if (operator.toLowerCase() === reserved.toLowerCase()) {
      throw new Error("Refusing deployment: the operator must be its own wallet, not the owner, treasury or deployer.");
    }
  }

  // QUICK_ROUNDS_TOKEN_ADDRESS: our Asset Oracle Test USDC (tUSDC); empty keeps Asset Chain's test USDC.
  const tokenAddress = ethers.getAddress(String(process.env.QUICK_ROUNDS_TOKEN_ADDRESS ?? "").trim() || ENUGU.usdc);
  console.log(`Testnet token: ${await assertTestnetToken(tokenAddress)} ${tokenAddress}`);
  const Quick = await ethers.getContractFactory("QuickRounds");
  const quick = await Quick.deploy(ENUGU.owner, tokenAddress, operator, ENUGU.treasury);
  const receipt = await quick.deploymentTransaction()!.wait();
  const address = await quick.getAddress();

  const checks: Array<[string, boolean]> = [
    ["owner is the testnet owner", (await quick.owner()).toLowerCase() === ENUGU.owner.toLowerCase()],
    ["operator set", (await quick.operator()).toLowerCase() === operator.toLowerCase()],
    ["treasury set", (await quick.treasury()).toLowerCase() === ENUGU.treasury.toLowerCase()],
    ["token is the chosen test token", (await quick.token()).toLowerCase() === tokenAddress.toLowerCase()],
    ["stakes 1 to 100", (await quick.minStake()) === 1_000_000n && (await quick.maxStake()) === 100_000_000n],
    ["fee 10% of profit", (await quick.feeBps()) === 1_000n],
    ["5% price limit between boundaries", (await quick.MAX_MOVE_BPS()) === 500n],
    ["48-hour delay to change the operator", (await quick.OPERATOR_CHANGE_DELAY()) === 172_800n],
  ];
  for (const [label, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
  if (checks.some(([, ok]) => !ok)) throw new Error("Post-deploy checks failed.");
  console.log(`Asset Oracle Quick Rounds (${names.asset}): ${address} (deployed in block ${receipt?.blockNumber} )`);
  console.log(`Start block for the site's history: ${names.block}=${receipt?.blockNumber}`);
  console.log(`NEXT STEP: set ${names.backend}=${address} on the testnet bot (same QUICK_ROUNDS_OPERATOR_PRIVATE_KEY), and ${names.site}=${address} plus ${names.block}=${receipt?.blockNumber} on the testnet site.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
