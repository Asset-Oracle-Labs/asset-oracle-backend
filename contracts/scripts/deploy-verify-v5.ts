import "dotenv/config";
import { ethers } from "hardhat";
import {
  MAINNET_AUTOMATION_WALLET,
  MAINNET_CHAIN_ID,
  MAINNET_DEPLOYER,
  MAINNET_MARKET_CREATORS,
  MAINNET_MINIMUM_PER_SIDE_WHOLE_TOKENS,
  MAINNET_OWNER,
  MAINNET_TREASURY,
  MAINNET_USDT,
  MAINNET_VALIDATOR_POOL,
  MAINNET_VALIDATORS,
  STABLECOIN_CNGN,
  STABLECOIN_USDC,
  STABLECOIN_USDT,
  assertMainnetDeployConfirmed,
  required,
} from "./mainnet-config";

/**
 * Deploys Asset Oracle Verify (five validators, three matching votes) and Asset Oracle Markets V5 (results from
 * Verify), wires them together and offers ownership of both to the owner wallet.
 *
 * - On Asset Chain mainnet (42420): every wallet is checked against mainnet-config.ts, and nothing is sent without
 *   MAINNET_DEPLOY_CONFIRM. Markets use USDT. No human market creators: only the bot (and the owner) create markets.
 * - On the Enugu testnet (42421): a separate trial copy with test USDC. The live testnet app (version 3) is not
 *   touched; point a trial setup at the printed addresses.
 *
 * VERIFY_VALIDATOR_WALLETS: the five validators' public addresses, comma-separated. On mainnet the first three must
 * be the current validators (mainnet-config.ts); the other two are new wallets their holders created themselves.
 */
const ENUGU_CHAIN_ID = 42421n;
const ENUGU = {
  owner: "0x3d3724d20d9d5db5a40819869057b37465a0c67d",
  treasury: "0x650fBE31b1710b27Ea9eBe03862BC93145Fb3d77",
  validatorPool: "0xb86e97b85e816ed0fe170a2dc3b5558232792553",
  usdc: "0xc33741fddEBeA854d265db6F9707900Efb0211a2",
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function main() {
  const network = await ethers.provider.getNetwork();
  const mainnet = network.chainId === MAINNET_CHAIN_ID;
  if (!mainnet && network.chainId !== ENUGU_CHAIN_ID) {
    throw new Error(`Refusing deployment: chain ${network.chainId} is neither Asset Chain mainnet (42420) nor Enugu testnet (42421).`);
  }
  if (mainnet) assertMainnetDeployConfirmed();

  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer configured. Set DEPLOYER_PRIVATE_KEY.");

  const owner = ethers.getAddress(required("OWNER_WALLET_ADDRESS"));
  const treasury = ethers.getAddress(required("TREASURY_ADDRESS"));
  const validatorPool = ethers.getAddress(required("VALIDATOR_REWARD_POOL_ADDRESS"));
  const bot = ethers.getAddress(required(mainnet ? "MAINNET_AUTOMATION_WALLET_ADDRESS" : "AUTOMATION_WALLET_ADDRESS"));
  const tokenAddress = ethers.getAddress(required(mainnet ? "USDT_TOKEN_ADDRESS" : "USDC_TOKEN_ADDRESS"));
  const stablecoinKind = mainnet ? STABLECOIN_USDT : STABLECOIN_USDC;

  if (mainnet) {
    if (!same(owner, MAINNET_OWNER)) throw new Error(`Refusing deployment: OWNER_WALLET_ADDRESS must be ${MAINNET_OWNER}.`);
    if (!same(deployer.address, MAINNET_DEPLOYER)) throw new Error(`Refusing deployment: the deployer must be ${MAINNET_DEPLOYER}.`);
    if (!same(treasury, MAINNET_TREASURY)) throw new Error(`Refusing deployment: TREASURY_ADDRESS must be ${MAINNET_TREASURY}.`);
    if (!same(validatorPool, MAINNET_VALIDATOR_POOL)) throw new Error(`Refusing deployment: VALIDATOR_REWARD_POOL_ADDRESS must be ${MAINNET_VALIDATOR_POOL}.`);
    if (!same(bot, MAINNET_AUTOMATION_WALLET)) throw new Error(`Refusing deployment: the bot wallet must be ${MAINNET_AUTOMATION_WALLET}.`);
    if (!same(tokenAddress, MAINNET_USDT)) throw new Error(`Refusing deployment: mainnet must use USDT ${MAINNET_USDT}.`);
  } else {
    if (!same(owner, ENUGU.owner)) throw new Error(`Refusing deployment: the Enugu trial owner must be ${ENUGU.owner}.`);
    if (!same(treasury, ENUGU.treasury)) throw new Error(`Refusing deployment: the Enugu treasury must be ${ENUGU.treasury}.`);
    if (!same(validatorPool, ENUGU.validatorPool)) throw new Error(`Refusing deployment: the Enugu validator pool must be ${ENUGU.validatorPool}.`);
    if (!same(tokenAddress, ENUGU.usdc)) throw new Error(`Refusing deployment: the Enugu trial must use test USDC ${ENUGU.usdc}.`);
  }
  if (same(deployer.address, owner)) throw new Error("Refusing deployment: use a dedicated deployment wallet, not the owner wallet.");

  // The five Verify validators.
  const validators = required("VERIFY_VALIDATOR_WALLETS").split(",").map((value) => value.trim()).filter(Boolean)
    .map((value) => ethers.getAddress(value));
  if (validators.length !== 5) throw new Error(`Refusing deployment: VERIFY_VALIDATOR_WALLETS must hold exactly 5 addresses (got ${validators.length}).`);
  if (new Set(validators.map((address) => address.toLowerCase())).size !== 5) throw new Error("Refusing deployment: the 5 validators must be different wallets.");
  if (mainnet && MAINNET_VALIDATORS.some((address, index) => !same(address, validators[index]))) {
    throw new Error(`Refusing deployment: the first three validators must be the current mainnet validators, in order: ${MAINNET_VALIDATORS.join(", ")}.`);
  }
  const reserved = [owner, deployer.address, bot, treasury, validatorPool, ...(mainnet ? MAINNET_MARKET_CREATORS : [])];
  for (const validator of validators) {
    if (validator === ethers.ZeroAddress || reserved.some((other) => same(other, validator))) {
      throw new Error(`Refusing deployment: validator ${validator} is also the owner, deployer, bot, treasury, reward pool or a former market-creator wallet. Each validator needs its own new wallet.`);
    }
  }
  if (same(bot, owner) || same(bot, deployer.address)) throw new Error("Refusing deployment: the bot wallet must be its own wallet.");

  // Token decimals are read on-chain, never assumed.
  if ((await ethers.provider.getCode(tokenAddress)) === "0x") throw new Error("Refusing deployment: no contract at the token address.");
  const token = new ethers.Contract(tokenAddress, ["function decimals() view returns (uint8)", "function symbol() view returns (string)"], ethers.provider);
  const decimals = Number(await token.decimals());
  const symbol = String(await token.symbol());
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error(`Refusing deployment: unexpected token decimals ${decimals}.`);

  console.log(`Network: ${mainnet ? "Asset Chain mainnet" : "Enugu testnet (trial copy)"}`);
  console.log("Deployer (temporary):", deployer.address);
  console.log("Owner:", owner);
  console.log(`Token: ${tokenAddress} (${symbol}, ${decimals} decimals)`);
  console.log("Verify validators:", validators.join(", "));

  // 1. Verify, with its five validators.
  const Verify = await ethers.getContractFactory("AssetOracleVerify");
  const verify = await Verify.deploy(deployer.address);
  await verify.waitForDeployment();
  const verifyAddress = await verify.getAddress();
  const verifyReceipt = await verify.deploymentTransaction()!.wait();
  await (await verify.configureValidators(validators as unknown as [string, string, string, string, string])).wait();

  // 2. Markets V5, pointing at Verify.
  const Manager = await ethers.getContractFactory("AssetOracleMarketManagerV5");
  const manager = await Manager.deploy(deployer.address, treasury, validatorPool, verifyAddress);
  await manager.waitForDeployment();
  const managerAddress = await manager.getAddress();
  const managerReceipt = await manager.deploymentTransaction()!.wait();
  await (await manager.configureStablecoin(stablecoinKind, tokenAddress, decimals)).wait();

  // 3. Verify accepts questions from Markets V5.
  await (await verify.setRequester(managerAddress, true)).wait();

  // 4. Only the bot (and the owner) create markets: no human market creators.
  await (await manager.setMarketCreator(bot, true)).wait();
  await (await manager.setAutomatedMarketCreator(bot, true)).wait();

  // 5. Same market settings as version 4: 2-token minimum stake, 5-token dispute deposit, 5 tokens per side.
  const unit = 10n ** BigInt(decimals);
  await (await manager.setMinimumStake(stablecoinKind, 2n * unit)).wait();
  await (await manager.setDisputeBond(stablecoinKind, 5n * unit)).wait();
  await (await manager.setMinimumPerSide(stablecoinKind, MAINNET_MINIMUM_PER_SIDE_WHOLE_TOKENS * unit)).wait();

  // 6. Check everything before handing over.
  if (!(await manager.validatorRosterConfigured())) throw new Error("Refusing ownership transfer: Markets V5 does not see Verify as ready.");
  if (!same(await manager.verify(), verifyAddress)) throw new Error("Refusing ownership transfer: Markets V5 points at the wrong Verify.");
  const onChainValidators = await verify.getValidators();
  validators.forEach((address, index) => {
    if (!same(onChainValidators[index], address)) throw new Error(`Refusing ownership transfer: validator ${index + 1} did not verify.`);
  });
  const configured = await manager.stablecoins(stablecoinKind);
  if (!same(configured.token, tokenAddress) || Number(configured.decimals) !== decimals || !configured.enabled) {
    throw new Error("Refusing ownership transfer: the token configuration did not verify.");
  }
  for (const kind of [STABLECOIN_USDC, STABLECOIN_USDT, STABLECOIN_CNGN].filter((kind) => kind !== stablecoinKind)) {
    if ((await manager.stablecoins(kind)).enabled) throw new Error(`Refusing ownership transfer: stablecoin ${kind} must stay disabled.`);
  }
  const creatorRole = await manager.MARKET_CREATOR_ROLE();
  const automatedRole = await manager.AUTOMATED_MARKET_CREATOR_ROLE();
  const resolverRole = await manager.ORACLE_RESOLVER_ROLE();
  const adminRole = ethers.ZeroHash;
  if (!(await manager.hasRole(creatorRole, bot)) || !(await manager.hasRole(automatedRole, bot))) {
    throw new Error("Refusing ownership transfer: the bot does not have both market-creation roles.");
  }

  // 7. Two-step hand-over: the owner gets the market roles now, the deployer drops all of its own, and the owner
  //    completes the transfer by calling acceptOwnership() on BOTH contracts.
  await (await manager.setMarketCreator(owner, true)).wait();
  await (await manager.setAutomatedMarketCreator(owner, true)).wait();
  await (await manager.grantRole(adminRole, owner)).wait();
  for (const role of [creatorRole, resolverRole, automatedRole, adminRole]) {
    if (await manager.hasRole(role, deployer.address)) await (await manager.renounceRole(role, deployer.address)).wait();
  }
  const managerOffer = await (await manager.transferOwnership(owner)).wait();
  const verifyOffer = await (await verify.transferOwnership(owner)).wait();
  if (!same(await manager.pendingOwner(), owner) || !same(await verify.pendingOwner(), owner)) {
    throw new Error("CRITICAL: the pending owner did not verify on one of the contracts.");
  }
  for (const role of [creatorRole, resolverRole, automatedRole, adminRole]) {
    if (await manager.hasRole(role, deployer.address)) throw new Error("CRITICAL: the deployer still holds a role on Markets V5.");
  }

  console.log("");
  console.log("Asset Oracle Verify:", verifyAddress, "(deployed in block", verifyReceipt?.blockNumber, ")");
  console.log("Asset Oracle Markets V5:", managerAddress, "(deployed in block", managerReceipt?.blockNumber, ")");
  console.log("Ownership offered to", owner, "- transactions", managerOffer?.hash, verifyOffer?.hash);
  console.log("PASS: Verify has 5 validators and accepts Markets V5; the bot creates markets; the deployer holds no roles.");
  console.log("NEXT STEP: the owner wallet calls acceptOwnership() on BOTH contracts.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
