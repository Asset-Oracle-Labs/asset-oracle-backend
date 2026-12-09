import { ethers } from "hardhat";
import type { Signer } from "ethers";

/**
 * Deploy and hand-over steps for the mainnet set approved on 7 Dec 2026.
 * When resuming a partial deployment, an existing Verify contract can be reused after
 * its code and exact five-validator roster are verified on-chain.
 */
export type DeployV6Input = {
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
  existingVerifyAddress?: string;
  existingManagerAddress?: string;
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export async function deployMainnetV6(input: DeployV6Input) {
  const { deployer, owner, treasury, validatorPool, bot, tokenAddress, decimals, stablecoinKind, validators } = input;
  const txSigner = new ethers.NonceManager(deployer);
  const wait = async (tx: Promise<{ wait: () => Promise<unknown> }>) => (await tx).wait();

  let verify;
  let verifyAddress: string;
  let verifyBlock: number | undefined;
  if (input.existingVerifyAddress) {
    verifyAddress = ethers.getAddress(input.existingVerifyAddress);
    if ((await ethers.provider.getCode(verifyAddress)) === "0x") {
      throw new Error(`Refusing resume: no contract code at existing Verify address ${verifyAddress}.`);
    }
    verify = await ethers.getContractAt("AssetOracleVerify", verifyAddress, txSigner);
    const [onChainValidators, currentOwner, rosterReady] = await Promise.all([
      verify.getValidators(), verify.owner(), verify.validatorRosterConfigured(),
    ]);
    if (!same(currentOwner, deployer.address)) {
      throw new Error(`Refusing resume: existing Verify owner is ${currentOwner}, not the pinned deployer ${deployer.address}. Resolve ownership before continuing.`);
    }
    if (!rosterReady) throw new Error("Refusing resume: existing Verify validator roster is not configured.");
    if (onChainValidators.length !== validators.length ||
        validators.some((address, i) => !same(onChainValidators[i], address))) {
      throw new Error("Refusing resume: existing Verify validator roster does not exactly match VERIFY_VALIDATOR_WALLETS.");
    }
    console.log(`RESUME: reusing verified Asset Oracle Verify at ${verifyAddress}; no new Verify contract will be deployed.`);
  } else {
    const created = await (await ethers.getContractFactory("AssetOracleVerify", txSigner)).deploy(deployer.address);
    await created.waitForDeployment();
    verify = created;
    verifyAddress = await verify.getAddress();
    verifyBlock = (await verify.deploymentTransaction()!.wait())?.blockNumber;
    await wait(verify.configureValidators(validators as unknown as [string, string, string, string, string]));
  }

  let manager;
  let managerAddress: string;
  let managerBlock: number | undefined;
  if (input.existingManagerAddress) {
    managerAddress = ethers.getAddress(input.existingManagerAddress);
    if ((await ethers.provider.getCode(managerAddress)) === "0x") throw new Error(`Refusing resume: no contract code at existing Markets V6 address ${managerAddress}.`);
    manager = await ethers.getContractAt("AssetOracleMarketManagerV6", managerAddress, txSigner);
    const [currentOwner, currentVerify, currentTreasury, currentPool] = await Promise.all([
      manager.owner(), manager.verify(), manager.treasury(), manager.validatorRewardPool(),
    ]);
    if (!same(currentOwner, deployer.address)) throw new Error(`Refusing resume: Markets V6 owner is ${currentOwner}, not deployer ${deployer.address}.`);
    if (!same(currentVerify, verifyAddress) || !same(currentTreasury, treasury) || !same(currentPool, validatorPool)) {
      throw new Error("Refusing resume: existing Markets V6 constructor configuration does not match this deployment.");
    }
    console.log(`RESUME: reusing Markets V6 at ${managerAddress}; no duplicate manager will be deployed.`);
  } else {
    const createdManager = await (await ethers.getContractFactory("AssetOracleMarketManagerV6", txSigner)).deploy(deployer.address, treasury, validatorPool, verifyAddress);
    await createdManager.waitForDeployment();
    manager = createdManager;
    managerAddress = await manager.getAddress();
    managerBlock = (await createdManager.deploymentTransaction()!.wait())?.blockNumber;
  }
  const currentStablecoin = await manager.stablecoins(stablecoinKind);
  if (!currentStablecoin.enabled) await wait(manager.configureStablecoin(stablecoinKind, tokenAddress, decimals));
  else if (!same(currentStablecoin.token, tokenAddress) || Number(currentStablecoin.decimals) !== decimals) {
    throw new Error("Refusing resume: existing Markets V6 has a different stablecoin configuration.");
  }
  if (!(await verify.isRequester(managerAddress))) await wait(verify.setRequester(managerAddress, true));
  await wait(manager.setMarketCreator(bot, true));
  await wait(manager.setAutomatedMarketCreator(bot, true));
  const unit = 10n ** BigInt(decimals);
  await wait(manager.setMinimumStake(stablecoinKind, 2n * unit));
  await wait(manager.setDisputeBond(stablecoinKind, 5n * unit));
  await wait(manager.setMinimumPerSide(stablecoinKind, input.minimumPerSideWholeTokens * unit));

  const exchange = await (await ethers.getContractFactory("AssetOraclePositionExchange", txSigner)).deploy(deployer.address, managerAddress, tokenAddress, treasury);
  await exchange.waitForDeployment();
  const parlay = await (await ethers.getContractFactory("AssetOracleParlay", txSigner)).deploy(managerAddress, tokenAddress);
  await parlay.waitForDeployment();
  const results = await (await ethers.getContractFactory("AssetOracleResults", txSigner)).deploy(managerAddress);
  await results.waitForDeployment();

  // Checks before anything is handed over.
  if (!(await manager.validatorRosterConfigured())) throw new Error("Refusing hand-over: Markets V6 does not see Verify as ready.");
  const onChain = await verify.getValidators();
  validators.forEach((address, i) => { if (!same(onChain[i], address)) throw new Error(`Refusing hand-over: validator ${i + 1} did not verify.`); });
  const configured = await manager.stablecoins(stablecoinKind);
  if (!same(configured.token, tokenAddress) || Number(configured.decimals) !== decimals || !configured.enabled) throw new Error("Refusing hand-over: the token did not verify.");
  for (const kind of [0, 1, 2].filter((k) => k !== stablecoinKind)) if ((await manager.stablecoins(kind)).enabled) throw new Error(`Refusing hand-over: stablecoin ${kind} must stay disabled.`);
  const creatorRole = await manager.MARKET_CREATOR_ROLE();
  const automatedRole = await manager.AUTOMATED_MARKET_CREATOR_ROLE();
  if (!(await manager.hasRole(creatorRole, bot)) || !(await manager.hasRole(automatedRole, bot))) throw new Error("Refusing hand-over: the bot lacks a market-creation role.");
  if (!same(await exchange.manager(), managerAddress) || !same(await exchange.token(), tokenAddress) || !same(await exchange.treasury(), treasury)) throw new Error("Refusing hand-over: the exchange did not verify.");
  if (!same(await parlay.manager(), managerAddress) || !same(await parlay.token(), tokenAddress)) throw new Error("Refusing hand-over: parlays did not verify.");
  if (!same(await results.manager(), managerAddress)) throw new Error("Refusing hand-over: the results reader did not verify.");

  // Hand-over: the owner gets the creator roles now and ownership when it accepts; the deployer keeps nothing.
  await wait(manager.setMarketCreator(owner, true));
  await wait(manager.setAutomatedMarketCreator(owner, true));
  await wait(manager.setMarketCreator(deployer.address, false));
  await wait(manager.setAutomatedMarketCreator(deployer.address, false));
  const offers = [
    await wait(manager.transferOwnership(owner)),
    await wait(verify.transferOwnership(owner)),
    await wait(exchange.transferOwnership(owner)),
  ];
  for (const contract of [manager, verify, exchange]) {
    if (!same(await contract.pendingOwner(), owner)) throw new Error("CRITICAL: a pending owner did not verify.");
  }
  if ((await manager.hasRole(creatorRole, deployer.address)) || (await manager.hasRole(automatedRole, deployer.address))) {
    throw new Error("CRITICAL: the deployer still holds a role on Markets V6.");
  }

  return {
    verifyAddress, managerAddress,
    exchangeAddress: await exchange.getAddress(),
    parlayAddress: await parlay.getAddress(),
    resultsAddress: await results.getAddress(),
    verifyBlock, managerBlock, offers: offers.length,
  };
}
