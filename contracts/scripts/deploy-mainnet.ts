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
  assertOwnerPinned,
  required,
} from "./mainnet-config";

// Mainnet counterpart of deploy.ts. Deploys a fresh AssetOracleMarketManager
// configured with USDT only (the manager locks its stablecoins at the first market).
// Usage (only after preflight-mainnet passes and the owner approves):
//   MAINNET_DEPLOY_CONFIRM=deploy-to-asset-chain-mainnet-42420 npm run deploy:mainnet
async function main() {
  const network = await ethers.provider.getNetwork();
  if (network.chainId !== MAINNET_CHAIN_ID) {
    throw new Error(`Refusing deployment: expected Asset Chain mainnet chain ID ${MAINNET_CHAIN_ID}, got ${network.chainId}.`);
  }
  assertMainnetDeployConfirmed();
  assertOwnerPinned();

  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer configured. Set DEPLOYER_PRIVATE_KEY in contracts/.env.");

  const expectedValidators = MAINNET_VALIDATORS.map(address => ethers.getAddress(address));
  const owner = ethers.getAddress(required("OWNER_WALLET_ADDRESS"));
  const treasury = ethers.getAddress(required("TREASURY_ADDRESS"));
  const validatorPool = ethers.getAddress(required("VALIDATOR_REWARD_POOL_ADDRESS"));
  const resolver = ethers.getAddress(required("ORACLE_RESOLVER_ADDRESS"));
  const automationWallet = ethers.getAddress(required("MAINNET_AUTOMATION_WALLET_ADDRESS"));
  const usdtAddress = ethers.getAddress(required("USDT_TOKEN_ADDRESS"));
  const validators = [
    ethers.getAddress(required("VALIDATOR_WALLET_1")),
    ethers.getAddress(required("VALIDATOR_WALLET_2")),
    ethers.getAddress(required("VALIDATOR_WALLET_3")),
  ] as const;

  if (owner.toLowerCase() !== MAINNET_OWNER.toLowerCase()) throw new Error(`Refusing deployment: OWNER_WALLET_ADDRESS must be ${MAINNET_OWNER}.`);
  if (deployer.address.toLowerCase() === owner.toLowerCase()) throw new Error("Refusing deployment: use a dedicated deployment wallet, not the owner wallet, as DEPLOYER_PRIVATE_KEY.");
  if (deployer.address.toLowerCase() !== MAINNET_DEPLOYER.toLowerCase()) throw new Error(`Refusing deployment: DEPLOYER_PRIVATE_KEY must belong to the pinned deployer ${MAINNET_DEPLOYER}.`);
  if (automationWallet.toLowerCase() !== MAINNET_AUTOMATION_WALLET.toLowerCase()) throw new Error(`Refusing deployment: MAINNET_AUTOMATION_WALLET_ADDRESS must be ${MAINNET_AUTOMATION_WALLET}.`);
  if (treasury.toLowerCase() !== MAINNET_TREASURY.toLowerCase()) throw new Error(`Refusing deployment: TREASURY_ADDRESS must be ${MAINNET_TREASURY}.`);
  if (validatorPool.toLowerCase() !== MAINNET_VALIDATOR_POOL.toLowerCase()) throw new Error(`Refusing deployment: VALIDATOR_REWARD_POOL_ADDRESS must be ${MAINNET_VALIDATOR_POOL}.`);
  if (usdtAddress.toLowerCase() !== MAINNET_USDT.toLowerCase()) throw new Error(`Refusing deployment: mainnet must use USDT ${MAINNET_USDT}.`);
  if (resolver.toLowerCase() !== owner.toLowerCase()) throw new Error("Refusing deployment: the initial oracle resolver must be the owner wallet.");
  if ((await ethers.provider.getCode(owner)) === "0x") {
    console.log("NOTE: the owner address has no contract code. An MPCVault MPC wallet is a normal address, so this is expected; a Safe would have code.");
  }
  if (automationWallet === ethers.ZeroAddress || automationWallet.toLowerCase() === owner.toLowerCase() ||
      automationWallet.toLowerCase() === deployer.address.toLowerCase() ||
      expectedValidators.some(address => address.toLowerCase() === automationWallet.toLowerCase())) {
    throw new Error("Refusing deployment: MAINNET_AUTOMATION_WALLET_ADDRESS must be a dedicated wallet, distinct from the owner, validators, and deployer.");
  }
  if (validators.some((address, index) => address.toLowerCase() !== expectedValidators[index].toLowerCase())) {
    throw new Error("Refusing deployment: validator wallets must exactly match the three confirmed addresses and order.");
  }
  if (new Set(validators.map(address => address.toLowerCase())).size !== 3) {
    throw new Error("Refusing deployment: VALIDATOR_WALLET_1/2/3 must be three distinct wallet addresses.");
  }

  const extraCreators = (process.env.MAINNET_MARKET_CREATOR_WALLET_ADDRESSES || "")
    .split(",").map(x => x.trim()).filter(Boolean)
    .map(value => ethers.getAddress(value));
  if (extraCreators.some(address => address === ethers.ZeroAddress)) throw new Error("Refusing deployment: MAINNET_MARKET_CREATOR_WALLET_ADDRESSES cannot contain the zero address.");
  if (extraCreators.some(address => address.toLowerCase() === deployer.address.toLowerCase())) throw new Error("Refusing deployment: the deployment wallet must not be a market creator.");
  const pinnedCreators = new Set(MAINNET_MARKET_CREATORS.map(address => address.toLowerCase()));
  if (extraCreators.length !== pinnedCreators.size || extraCreators.some(address => !pinnedCreators.has(address.toLowerCase()))) {
    throw new Error(`Refusing deployment: MAINNET_MARKET_CREATOR_WALLET_ADDRESSES must be exactly ${MAINNET_MARKET_CREATORS.join(",")}.`);
  }

  // USDT decimals are read on-chain, never assumed.
  const tokenCode = await ethers.provider.getCode(usdtAddress);
  if (tokenCode === "0x") throw new Error("Refusing deployment: no contract code at the USDT address on Asset Chain mainnet.");
  const usdt = new ethers.Contract(usdtAddress, ["function decimals() view returns (uint8)", "function symbol() view returns (string)"], ethers.provider);
  const usdtDecimals = Number(await usdt.decimals());
  const usdtSymbol = String(await usdt.symbol());
  const pinnedDecimals = process.env.USDT_TOKEN_DECIMALS?.trim();
  if (pinnedDecimals && Number(pinnedDecimals) !== usdtDecimals) {
    throw new Error(`Refusing deployment: USDT_TOKEN_DECIMALS=${pinnedDecimals} but the token reports ${usdtDecimals}.`);
  }
  if (!Number.isInteger(usdtDecimals) || usdtDecimals < 0 || usdtDecimals > 30) throw new Error(`Refusing deployment: unexpected USDT decimals ${usdtDecimals}.`);

  console.log("Network and token checks passed.");
  console.log("Temporary deployer:", deployer.address);
  console.log("Final owner:", owner);
  console.log(`USDT: ${usdtAddress} (${usdtSymbol}, ${usdtDecimals} decimals, read on-chain)`);

  const Factory = await ethers.getContractFactory("AssetOracleMarketManagerV4");
  const manager = await Factory.deploy(deployer.address, treasury, validatorPool);
  await manager.waitForDeployment();
  const deploymentTx = manager.deploymentTransaction();
  if (!deploymentTx) throw new Error("Deployment transaction was not available for evidence logging.");
  const deploymentReceipt = await deploymentTx.wait();
  if (!deploymentReceipt) throw new Error("Deployment receipt was not available for evidence logging.");

  const stablecoinTx = await manager.configureStablecoin(STABLECOIN_USDT, usdtAddress, usdtDecimals);
  const stablecoinReceipt = await stablecoinTx.wait();
  if (!stablecoinReceipt) throw new Error("USDT configuration receipt was not available.");
  const validatorsTx = await manager.configureValidators(validators);
  const validatorsReceipt = await validatorsTx.wait();
  if (!validatorsReceipt) throw new Error("Validator roster configuration receipt was not available.");
  // Version 4 has no setOracleResolver; the legacy role (it decides nothing) is granted directly.
  const resolverTx = await manager.grantRole(ethers.keccak256(ethers.toUtf8Bytes("ORACLE_RESOLVER_ROLE")), resolver);
  const resolverReceipt = await resolverTx.wait();
  if (!resolverReceipt) throw new Error("Resolver configuration receipt was not available.");
  const automationMarketCreatorTx = await manager.setMarketCreator(automationWallet, true);
  if (!(await automationMarketCreatorTx.wait())) throw new Error("Automation wallet market-creator role receipt was not available.");
  const automationRoleTx = await manager.setAutomatedMarketCreator(automationWallet, true);
  if (!(await automationRoleTx.wait())) throw new Error("Automation wallet automated-market role receipt was not available.");
  for (const address of extraCreators) {
    const creatorTx = await manager.setMarketCreator(address, true);
    if (!(await creatorTx.wait())) throw new Error(`Creator configuration receipt was not available for ${address}.`);
    console.log(`Creator configured: ${address} (${creatorTx.hash})`);
  }

  // Verify configuration before handing control to the owner.
  const configuredToken = await manager.stablecoins(STABLECOIN_USDT);
  if (ethers.getAddress(configuredToken.token).toLowerCase() !== usdtAddress.toLowerCase() ||
      Number(configuredToken.decimals) !== usdtDecimals || configuredToken.enabled !== true) {
    throw new Error("Refusing ownership transfer: configured USDT state did not verify.");
  }
  for (const kind of [STABLECOIN_USDC, STABLECOIN_CNGN]) {
    if ((await manager.stablecoins(kind)).enabled !== false) throw new Error(`Refusing ownership transfer: stablecoin ${kind} must stay disabled on mainnet.`);
  }
  if (!(await manager.validatorRosterConfigured())) throw new Error("Refusing ownership transfer: validator roster is not marked configured.");
  for (let i = 0; i < validators.length; i++) {
    if (ethers.getAddress(await manager.validators(i)).toLowerCase() !== validators[i].toLowerCase() || !(await manager.isValidator(validators[i]))) {
      throw new Error(`Refusing ownership transfer: validator ${i + 1} did not verify.`);
    }
  }
  const creatorRole = ethers.keccak256(ethers.toUtf8Bytes("MARKET_CREATOR_ROLE"));
  const resolverRole = ethers.keccak256(ethers.toUtf8Bytes("ORACLE_RESOLVER_ROLE"));
  const automatedCreatorRole = ethers.keccak256(ethers.toUtf8Bytes("AUTOMATED_MARKET_CREATOR_ROLE"));
  if (!(await manager.hasRole(resolverRole, owner))) throw new Error("Refusing ownership transfer: owner lacks the oracle resolver role.");
  if (!(await manager.hasRole(creatorRole, automationWallet)) || !(await manager.hasRole(automatedCreatorRole, automationWallet))) {
    throw new Error("Refusing ownership transfer: automation wallet does not have both publication roles.");
  }

  // Version 3 settings: 2 USDT minimum stake and a 5 USDT refundable dispute deposit.
  const unit = 10n ** BigInt(usdtDecimals);
  await (await manager.setMinimumStake(STABLECOIN_USDT, 2n * unit)).wait();
  await (await manager.setDisputeBond(STABLECOIN_USDT, 5n * unit)).wait();
  if ((await manager.minimumStake(STABLECOIN_USDT)) !== 2n * unit || (await manager.disputeBond(STABLECOIN_USDT)) !== 5n * unit) {
    throw new Error("Refusing ownership transfer: minimum stake or dispute deposit did not verify.");
  }
  // Both sides need stakes: at least MAINNET_MINIMUM_PER_SIDE_WHOLE_TOKENS each (mainnet audit).
  const minimumPerSide = MAINNET_MINIMUM_PER_SIDE_WHOLE_TOKENS * unit;
  if (minimumPerSide > 0n) await (await manager.setMinimumPerSide(STABLECOIN_USDT, minimumPerSide)).wait();
  if ((await manager.minimumPerSide(STABLECOIN_USDT)) !== minimumPerSide) {
    throw new Error("Refusing ownership transfer: the per-side minimum did not verify.");
  }

  // Two-step ownership: the owner gets every role now, the deployer drops all of its roles, and
  // the owner completes the hand-over with acceptOwnership().
  const adminRole = ethers.ZeroHash;
  await (await manager.setMarketCreator(owner, true)).wait();
  await (await manager.setAutomatedMarketCreator(owner, true)).wait();
  await (await manager.grantRole(adminRole, owner)).wait();
  for (const role of [creatorRole, resolverRole, automatedCreatorRole, adminRole]) {
    if (await manager.hasRole(role, deployer.address)) await (await manager.renounceRole(role, deployer.address)).wait();
  }
  const ownershipTx = await manager.transferOwnership(owner);
  const ownershipReceipt = await ownershipTx.wait();
  if (!ownershipReceipt) throw new Error("Ownership transfer receipt was not available.");

  const finalOwner = ethers.getAddress(await manager.pendingOwner());
  if (finalOwner.toLowerCase() !== owner.toLowerCase()) throw new Error(`CRITICAL: pending owner mismatch. Expected ${owner}, received ${finalOwner}.`);
  for (const [label, role] of [["admin", adminRole], ["market creator", creatorRole], ["oracle resolver", resolverRole], ["automated market creator", automatedCreatorRole]] as const) {
    if (!(await manager.hasRole(role, owner))) throw new Error(`CRITICAL: owner lacks the ${label} role.`);
    if (await manager.hasRole(role, deployer.address)) throw new Error(`CRITICAL: deployer still has the ${label} role.`);
  }

  console.log("AssetOracleMarketManager deployed and configured on Asset Chain mainnet");
  console.log("Contract:", await manager.getAddress());
  console.log("Deployment transaction:", deploymentTx.hash);
  console.log("Deployment block (use as ASSET_ORACLE_INDEXER_START_BLOCK):", deploymentReceipt.blockNumber);
  console.log("USDT configuration transaction:", stablecoinTx.hash);
  console.log("Validator roster transaction:", validatorsTx.hash, "validators:", validators.join(", "));
  console.log("Resolver transaction:", resolverTx.hash);
  console.log("Automation wallet:", automationWallet);
  console.log("Ownership offer transaction:", ownershipTx.hash);
  console.log("Pending owner (must call acceptOwnership):", finalOwner);
  console.log("Treasury:", treasury, "Validator reward pool:", validatorPool);
  console.log("PASS: owner roles verified; deployer roles revoked.");
  console.log("NEXT STEP: the owner wallet must call acceptOwnership() on the market contract.");
  console.log("Next: run preflight-mainnet against this contract before any market activity.");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
