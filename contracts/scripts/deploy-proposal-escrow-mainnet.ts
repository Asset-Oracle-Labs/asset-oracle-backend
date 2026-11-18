import "dotenv/config";
import { ethers } from "hardhat";
import {
  MAINNET_CHAIN_ID,
  MAINNET_DEPLOYER,
  MAINNET_OWNER,
  assertOwnerPinned,
  MAINNET_TREASURY,
  MAINNET_USDT,
  PROPOSAL_FEE_WHOLE_TOKENS,
  assertMainnetDeployConfirmed,
  required,
} from "./mainnet-config";

// Mainnet counterpart of deploy-manual-proposal-escrow.ts. Deploys ProposalFeeEscrow,
// whose fee is 10 * 10**decimals of USDT as read on-chain.
// Usage (only after the owner approves):
//   MAINNET_DEPLOY_CONFIRM=deploy-to-asset-chain-mainnet-42420 npm run deploy:proposal-escrow:mainnet
async function main() {
  const network = await ethers.provider.getNetwork();
  if (network.chainId !== MAINNET_CHAIN_ID) throw new Error(`Wrong network: expected ${MAINNET_CHAIN_ID}, received ${network.chainId}`);
  assertMainnetDeployConfirmed();

  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer configured. Set DEPLOYER_PRIVATE_KEY in contracts/.env.");
  if (deployer.address.toLowerCase() !== MAINNET_DEPLOYER.toLowerCase()) throw new Error(`Refusing escrow deployment: DEPLOYER_PRIVATE_KEY must belong to the pinned deployer ${MAINNET_DEPLOYER}.`);
  const admin = ethers.getAddress(required("OWNER_WALLET_ADDRESS"));
  const treasury = ethers.getAddress(required("TREASURY_ADDRESS"));
  const usdtAddress = ethers.getAddress(required("USDT_TOKEN_ADDRESS"));
  assertOwnerPinned();
  if (admin.toLowerCase() !== MAINNET_OWNER.toLowerCase()) throw new Error("Refusing escrow deployment: owner does not match the confirmed admin wallet.");
  if (treasury.toLowerCase() !== MAINNET_TREASURY.toLowerCase()) throw new Error("Refusing escrow deployment: Treasury does not match the confirmed Treasury wallet.");
  if (usdtAddress.toLowerCase() !== MAINNET_USDT.toLowerCase()) throw new Error("Refusing escrow deployment: mainnet escrow must use the approved USDT contract.");

  if ((await ethers.provider.getCode(usdtAddress)) === "0x") throw new Error("USDT contract has no code on Asset Chain mainnet.");
  const token = new ethers.Contract(usdtAddress, ["function decimals() view returns (uint8)"], ethers.provider);
  const decimals = Number(await token.decimals());
  const expectedFee = PROPOSAL_FEE_WHOLE_TOKENS * 10n ** BigInt(decimals);

  console.log("Read-only checks passed. Deploying ProposalFeeEscrow.");
  console.log("Deployer:", deployer.address);
  console.log("Reviewer/admin:", admin);
  console.log("Treasury:", treasury);
  console.log(`USDT: ${usdtAddress} (${decimals} decimals, read on-chain)`);

  const Factory = await ethers.getContractFactory("ProposalFeeEscrow");
  const escrow = await Factory.deploy(admin, usdtAddress, treasury);
  await escrow.waitForDeployment();
  const tx = escrow.deploymentTransaction();
  if (!tx) throw new Error("Escrow deployment transaction unavailable.");
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) throw new Error("Escrow deployment did not confirm successfully.");

  const deployedAddress = await escrow.getAddress();
  const runtime = await ethers.provider.getCode(deployedAddress);
  if (runtime === "0x") throw new Error("Escrow deployment address has no runtime bytecode.");
  if ((await escrow.treasury()).toLowerCase() !== treasury.toLowerCase()) throw new Error("Escrow Treasury verification failed.");
  if ((await escrow.usdc()).toLowerCase() !== usdtAddress.toLowerCase()) throw new Error("Escrow token verification failed.");
  if (Number(await escrow.tokenDecimals()) !== decimals) throw new Error("Escrow token decimals verification failed.");
  if ((await escrow.PROPOSAL_FEE()) !== expectedFee) throw new Error("Escrow fee verification failed.");
  if (!(await escrow.hasRole(await escrow.REVIEWER_ROLE(), admin))) throw new Error("Configured admin is not an escrow reviewer.");

  console.log("ProposalFeeEscrow deployed and verified.");
  console.log("Escrow address (ASSET_ORACLE_MAINNET_PAID_SUBMISSION_ESCROW_ADDRESS):", deployedAddress);
  console.log("Deployment transaction:", tx.hash);
  console.log("Deployment block:", receipt.blockNumber);
  console.log("Runtime bytecode hash:", ethers.keccak256(runtime));
  console.log(`Proposal fee: ${expectedFee} atomic units (10 USDT).`);
  console.log("No market manager was deployed or changed by this script.");
}

main().catch(error => {
  console.error("Escrow deployment failed:", error);
  process.exitCode = 1;
});
