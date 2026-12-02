import { ethers } from "hardhat";

/**
 * Deploys Asset Oracle Quick Rounds (5-minute BTC up/down) on the Enugu testnet.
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

async function main() {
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

  const Quick = await ethers.getContractFactory("QuickRounds");
  const quick = await Quick.deploy(ENUGU.owner, ENUGU.usdc, operator, ENUGU.treasury);
  const receipt = await quick.deploymentTransaction()!.wait();
  const address = await quick.getAddress();

  const checks: Array<[string, boolean]> = [
    ["owner is the testnet owner", (await quick.owner()).toLowerCase() === ENUGU.owner.toLowerCase()],
    ["operator set", (await quick.operator()).toLowerCase() === operator.toLowerCase()],
    ["treasury set", (await quick.treasury()).toLowerCase() === ENUGU.treasury.toLowerCase()],
    ["token is test USDC", (await quick.token()).toLowerCase() === ENUGU.usdc.toLowerCase()],
    ["stakes 1 to 100", (await quick.minStake()) === 1_000_000n && (await quick.maxStake()) === 100_000_000n],
    ["fee 10% of profit", (await quick.feeBps()) === 1_000n],
    ["5% price limit between boundaries", (await quick.MAX_MOVE_BPS()) === 500n],
    ["48-hour delay to change the operator", (await quick.OPERATOR_CHANGE_DELAY()) === 172_800n],
  ];
  for (const [label, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
  if (checks.some(([, ok]) => !ok)) throw new Error("Post-deploy checks failed.");
  console.log(`Asset Oracle Quick Rounds: ${address} (deployed in block ${receipt?.blockNumber} )`);
  console.log(`Start block for the site's history: VITE_TESTNET_QUICK_ROUNDS_START_BLOCK=${receipt?.blockNumber}`);
  console.log("NEXT STEP: set QUICK_ROUNDS_ADDRESS and QUICK_ROUNDS_OPERATOR_PRIVATE_KEY on the testnet backend, and VITE_TESTNET_QUICK_ROUNDS_ADDRESS plus VITE_TESTNET_QUICK_ROUNDS_START_BLOCK on the testnet frontend.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
