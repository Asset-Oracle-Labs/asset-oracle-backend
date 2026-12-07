import { ethers } from "hardhat";

/**
 * Deploys Asset Oracle Test USDC (tUSDC) on the Enugu testnet: a free token anyone can claim, 100 every 24 hours.
 * It has no owner and no admin, so nothing needs handing over after the deploy.
 */
const ENUGU_CHAIN_ID = 42421n;

async function main() {
  const network = await ethers.provider.getNetwork();
  if (network.chainId !== ENUGU_CHAIN_ID) throw new Error(`Refusing deployment: chain ${network.chainId} is not Enugu testnet (42421).`);
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer configured. Set DEPLOYER_PRIVATE_KEY.");
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log(`Deployer ${deployer.address} has ${ethers.formatEther(balance)} RWA.`);
  if (balance < ethers.parseEther("0.2")) {
    throw new Error(`Not enough gas: send at least 1 RWA (faucet.assetchain.org) to the deployer ${deployer.address}, then run this again. Nothing was sent.`);
  }
  const Token = await ethers.getContractFactory("TestUSDC");
  const token = await Token.deploy();
  const receipt = await token.deploymentTransaction()!.wait();
  const address = await token.getAddress();
  const checks: Array<[string, boolean]> = [
    ["name is Asset Oracle Test USDC", (await token.name()) === "Asset Oracle Test USDC"],
    ["symbol is tUSDC", (await token.symbol()) === "tUSDC"],
    ["6 decimals", Number(await token.decimals()) === 6],
    ["claim is 100 tUSDC", (await token.CLAIM_AMOUNT()) === 100_000_000n],
    ["once every 24 hours", (await token.CLAIM_INTERVAL()) === 86_400n],
    ["no supply yet", (await token.totalSupply()) === 0n],
  ];
  for (const [label, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
  if (checks.some(([, ok]) => !ok)) throw new Error("Post-deploy checks failed.");
  console.log(`Asset Oracle Test USDC (tUSDC): ${address} (deployed in block ${receipt?.blockNumber} )`);
  console.log(`NEXT STEP: run "Deploy Asset Oracle Verify + Markets V5" (enugu-trial) and "Deploy Asset Oracle Quick Rounds" (enugu, each asset) with test_usdc=${address}.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
