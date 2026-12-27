import "dotenv/config";
import { ethers } from "hardhat";
import { assertTestnetToken } from "./testUsdc";
import { STABLECOIN_USDC, required } from "./mainnet-config";

/**
 * Deploys Asset Oracle Match Cards on the Enugu testnet, next to the testnet's existing Verify and Markets V5.
 *
 * It copies the testnet market's minimum stake and dispute bond for the token, lets the bot wallet open cards, and
 * offers ownership to the testnet owner wallet (the owner accepts on the site). Nothing else changes on-chain until the
 * owner, as Verify's owner, approves the new contract as a Verify requester: setRequester(<printed address>, true).
 */
const ENUGU_CHAIN_ID = 42421n;
const ENUGU = {
  owner: "0x3d3724d20d9d5db5a40819869057b37465a0c67d",
  treasury: "0x650fBE31b1710b27Ea9eBe03862BC93145Fb3d77",
  validatorPool: "0xb86e97b85e816ed0fe170a2dc3b5558232792553",
};
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function main() {
  const network = await ethers.provider.getNetwork();
  if (network.chainId !== ENUGU_CHAIN_ID) throw new Error(`Refusing deployment: chain ${network.chainId} is not the Enugu testnet (42421).`);
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer configured. Set DEPLOYER_PRIVATE_KEY.");

  const owner = ethers.getAddress(required("OWNER_WALLET_ADDRESS"));
  const treasury = ethers.getAddress(required("TREASURY_ADDRESS"));
  const validatorPool = ethers.getAddress(required("VALIDATOR_REWARD_POOL_ADDRESS"));
  const bot = ethers.getAddress(required("AUTOMATION_WALLET_ADDRESS"));
  const verifyAddress = ethers.getAddress(required("VERIFY_ADDRESS"));
  const managerAddress = ethers.getAddress(required("MARKET_MANAGER_ADDRESS"));
  const tokenAddress = ethers.getAddress(required("USDC_TOKEN_ADDRESS"));

  if (!same(owner, ENUGU.owner)) throw new Error(`Refusing deployment: the Enugu owner must be ${ENUGU.owner}.`);
  if (!same(treasury, ENUGU.treasury)) throw new Error(`Refusing deployment: the Enugu treasury must be ${ENUGU.treasury}.`);
  if (!same(validatorPool, ENUGU.validatorPool)) throw new Error(`Refusing deployment: the Enugu validator pool must be ${ENUGU.validatorPool}.`);
  if (same(deployer.address, owner)) throw new Error("Refusing deployment: use a dedicated deployment wallet, not the owner wallet.");
  console.log(`Testnet token: ${await assertTestnetToken(tokenAddress)} ${tokenAddress}`);

  const verify = await ethers.getContractAt("AssetOracleVerify", verifyAddress);
  if (!(await verify.validatorRosterConfigured())) throw new Error("Refusing deployment: Verify has no validators configured.");
  const manager = await ethers.getContractAt("AssetOracleMarketManagerV5", managerAddress);
  if (!same(await manager.verify(), verifyAddress)) throw new Error("Refusing deployment: Markets V5 does not use this Verify.");
  const minStake = await manager.minimumStake(STABLECOIN_USDC);
  const bond = await manager.disputeBond(STABLECOIN_USDC);
  const token = await ethers.getContractAt("MockStablecoin", tokenAddress);
  const decimals = Number(await token.decimals());

  const Cards = await ethers.getContractFactory("AssetOracleMatchCards", deployer);
  // Testnet keeps the fees it has run with since 26 Dec 2026: 1% on staking, 10% of the losing stakes.
  const cards = await Cards.deploy(deployer.address, verifyAddress, treasury, validatorPool, 100, 1_000);
  await cards.waitForDeployment();
  const address = await cards.getAddress();
  console.log(`Match Cards deployed: ${address}`);

  await (await cards.configureToken(tokenAddress, true, decimals, minStake, bond)).wait();
  await (await cards.setCardCreator(bot, true)).wait();
  await (await cards.transferOwnership(owner)).wait();

  console.log(`Token ${tokenAddress}: ${decimals} decimals, minimum stake ${minStake}, dispute bond ${bond} (copied from Markets V5).`);
  console.log(`Card creator: ${bot}. Ownership offered to ${owner}; accept it on the site.`);
  console.log(`Owner step on Verify ${verifyAddress}: setRequester(${address}, true).`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
