import { ethers } from "hardhat";
import type { Signer } from "ethers";

/**
 * The deploy and hand-over steps for Asset Oracle Verify + Markets V5, shared by scripts/deploy-verify-v5.ts (which
 * checks every wallet against the pinned values first) and the tests (which run these exact steps on a local chain).
 */
export type DeployVerifyV5Input = {
  deployer: Signer & { address: string };
  owner: string;
  treasury: string;
  validatorPool: string;
  bot: string;
  tokenAddress: string;
  decimals: number;
  stablecoinKind: number;
  minimumPerSideWholeTokens: bigint;
  validators: string[];
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export async function deployVerifyAndV5(input: DeployVerifyV5Input) {
  const { deployer, owner, treasury, validatorPool, bot, tokenAddress, decimals, stablecoinKind, validators } = input;
  // 1. Verify, with its five validators.
  const Verify = await ethers.getContractFactory("AssetOracleVerify", deployer);
  const verify = await Verify.deploy(deployer.address);
  await verify.waitForDeployment();
  const verifyAddress = await verify.getAddress();
  const verifyReceipt = await verify.deploymentTransaction()!.wait();
  await (await verify.configureValidators(validators as unknown as [string, string, string, string, string])).wait();

  // 2. Markets V5, pointing at Verify.
  const Manager = await ethers.getContractFactory("AssetOracleMarketManagerV5", deployer);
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
  await (await manager.setMinimumPerSide(stablecoinKind, input.minimumPerSideWholeTokens * unit)).wait();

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
  for (const kind of [0, 1, 2].filter((kind) => kind !== stablecoinKind)) {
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

  return {
    verify,
    manager,
    verifyAddress,
    managerAddress,
    verifyBlock: verifyReceipt?.blockNumber,
    managerBlock: managerReceipt?.blockNumber,
    offerTransactions: [managerOffer?.hash, verifyOffer?.hash],
  };
}
