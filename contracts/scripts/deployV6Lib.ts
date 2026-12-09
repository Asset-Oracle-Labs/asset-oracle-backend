import { ethers } from "hardhat";
import type { Signer } from "ethers";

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
  existingExchangeAddress?: string;
  existingParlayAddress?: string;
  existingResultsAddress?: string;
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const hasCode = async (address: string, label: string) => {
  if (!ethers.isAddress(address) || (await ethers.provider.getCode(address)) === "0x") {
    throw new Error(`Refusing resume: ${label} has no contract code at ${address}.`);
  }
};
const logAddress = (label: string, address: string) => {
  console.log(`CHECKPOINT ${label}=${address}`);
  console.log(`RESUME INPUT: ${label.toUpperCase().replace(/ /g, "_")}_ADDRESS=${address}`);
};

async function offerOwnership(contract: any, label: string, currentOwner: string, deployer: string, owner: string, wait: (tx: Promise<any>) => Promise<any>) {
  if (!same(currentOwner, deployer)) throw new Error(`Refusing hand-over: ${label} owner is ${currentOwner}, not deployer ${deployer}.`);
  const pending = await contract.pendingOwner();
  if (same(pending, owner)) return;
  if (pending !== ethers.ZeroAddress) throw new Error(`Refusing hand-over: ${label} already has a different pending owner ${pending}.`);
  await wait(contract.transferOwnership(owner));
  if (!same(await contract.pendingOwner(), owner)) throw new Error(`CRITICAL: pending owner did not verify for ${label}.`);
}

export async function deployMainnetV6(input: DeployV6Input) {
  const { deployer, owner, treasury, validatorPool, bot, tokenAddress, decimals, stablecoinKind, validators } = input;
  const txSigner = new ethers.NonceManager(deployer);
  const wait = async (tx: Promise<any>) => (await tx).wait();
  const deployerAddress = await txSigner.getAddress();

  // Verify: reuse only after checking ownership and the exact ordered validator roster.
  let verify: any;
  let verifyAddress: string;
  if (input.existingVerifyAddress) {
    verifyAddress = ethers.getAddress(input.existingVerifyAddress);
    await hasCode(verifyAddress, "Asset Oracle Verify");
    verify = await ethers.getContractAt("AssetOracleVerify", verifyAddress, txSigner);
    const [onChainValidators, currentOwner, rosterReady] = await Promise.all([
      verify.getValidators(), verify.owner(), verify.validatorRosterConfigured(),
    ]);
    if (!same(currentOwner, deployerAddress)) throw new Error(`Refusing resume: Verify owner is ${currentOwner}, not deployer ${deployerAddress}.`);
    if (!rosterReady || onChainValidators.length !== validators.length || validators.some((a, i) => !same(onChainValidators[i], a))) {
      throw new Error("Refusing resume: Verify's configured validator roster does not exactly match the five supplied addresses.");
    }
    console.log(`RESUME: verified existing Verify ${verifyAddress}`);
  } else {
    verify = await (await ethers.getContractFactory("AssetOracleVerify", txSigner)).deploy(deployerAddress);
    await verify.waitForDeployment();
    verifyAddress = await verify.getAddress();
    logAddress("Verify", verifyAddress);
    await wait(verify.configureValidators(validators as unknown as [string, string, string, string, string]));
  }

  // Markets V6: reuse only after checking its constructor wiring and deployer ownership.
  let manager: any;
  let managerAddress: string;
  if (input.existingManagerAddress) {
    managerAddress = ethers.getAddress(input.existingManagerAddress);
    await hasCode(managerAddress, "Markets V6 manager");
    manager = await ethers.getContractAt("AssetOracleMarketManagerV6", managerAddress, txSigner);
    const [currentOwner, currentVerify, currentTreasury, currentPool] = await Promise.all([
      manager.owner(), manager.verify(), manager.treasury(), manager.validatorRewardPool(),
    ]);
    if (!same(currentOwner, deployerAddress)) throw new Error(`Refusing resume: Markets V6 owner is ${currentOwner}, not deployer ${deployerAddress}.`);
    if (!same(currentVerify, verifyAddress) || !same(currentTreasury, treasury) || !same(currentPool, validatorPool)) {
      throw new Error("Refusing resume: Markets V6 Verify, treasury or validator reward pool does not match pinned configuration.");
    }
    console.log(`RESUME: verified existing Markets V6 ${managerAddress}`);
  } else {
    manager = await (await ethers.getContractFactory("AssetOracleMarketManagerV6", txSigner)).deploy(deployerAddress, treasury, validatorPool, verifyAddress);
    await manager.waitForDeployment();
    managerAddress = await manager.getAddress();
    logAddress("Markets V6", managerAddress);
  }

  // Apply only missing settings. A retry will not spend gas repeating completed settings.
  const stable = await manager.stablecoins(stablecoinKind);
  if (!stable.enabled) await wait(manager.configureStablecoin(stablecoinKind, tokenAddress, decimals));
  else if (!same(stable.token, tokenAddress) || Number(stable.decimals) !== decimals) throw new Error("Refusing resume: existing USDT configuration differs from the selected Base token/decimals.");
  if (!(await verify.isRequester(managerAddress))) await wait(verify.setRequester(managerAddress, true));
  const creatorRole = await manager.MARKET_CREATOR_ROLE();
  const automatedRole = await manager.AUTOMATED_MARKET_CREATOR_ROLE();
  if (!(await manager.hasRole(creatorRole, bot))) await wait(manager.setMarketCreator(bot, true));
  if (!(await manager.hasRole(automatedRole, bot))) await wait(manager.setAutomatedMarketCreator(bot, true));
  const unit = 10n ** BigInt(decimals);
  if ((await manager.minimumStake(stablecoinKind)) !== 2n * unit) await wait(manager.setMinimumStake(stablecoinKind, 2n * unit));
  if ((await manager.disputeBond(stablecoinKind)) !== 5n * unit) await wait(manager.setDisputeBond(stablecoinKind, 5n * unit));
  if ((await manager.minimumPerSide(stablecoinKind)) !== input.minimumPerSideWholeTokens * unit) {
    await wait(manager.setMinimumPerSide(stablecoinKind, input.minimumPerSideWholeTokens * unit));
  }

  // Position exchange: existing addresses are validated; otherwise deploy once and print its address immediately.
  let exchange: any;
  let exchangeAddress: string;
  if (input.existingExchangeAddress) {
    exchangeAddress = ethers.getAddress(input.existingExchangeAddress);
    await hasCode(exchangeAddress, "Position Exchange");
    exchange = await ethers.getContractAt("AssetOraclePositionExchange", exchangeAddress, txSigner);
    const [currentOwner, currentManager, currentToken, currentTreasury] = await Promise.all([
      exchange.owner(), exchange.manager(), exchange.token(), exchange.treasury(),
    ]);
    if (!same(currentOwner, deployerAddress) || !same(currentManager, managerAddress) || !same(currentToken, tokenAddress) || !same(currentTreasury, treasury)) {
      throw new Error("Refusing resume: existing Position Exchange owner/manager/token/treasury does not match.");
    }
    console.log(`RESUME: verified existing Position Exchange ${exchangeAddress}`);
  } else {
    exchange = await (await ethers.getContractFactory("AssetOraclePositionExchange", txSigner)).deploy(deployerAddress, managerAddress, tokenAddress, treasury);
    await exchange.waitForDeployment();
    exchangeAddress = await exchange.getAddress();
    logAddress("Position Exchange", exchangeAddress);
  }

  // Parlays and Results are immutable/read-only contracts: validate their immutable manager/token wiring.
  let parlay: any;
  let parlayAddress: string;
  if (input.existingParlayAddress) {
    parlayAddress = ethers.getAddress(input.existingParlayAddress);
    await hasCode(parlayAddress, "Parlay");
    parlay = await ethers.getContractAt("AssetOracleParlay", parlayAddress, txSigner);
    const [currentManager, currentToken] = await Promise.all([parlay.manager(), parlay.token()]);
    if (!same(currentManager, managerAddress) || !same(currentToken, tokenAddress)) throw new Error("Refusing resume: existing Parlay manager/token does not match.");
    console.log(`RESUME: verified existing Parlay ${parlayAddress}`);
  } else {
    parlay = await (await ethers.getContractFactory("AssetOracleParlay", txSigner)).deploy(managerAddress, tokenAddress);
    await parlay.waitForDeployment();
    parlayAddress = await parlay.getAddress();
    logAddress("Parlay", parlayAddress);
  }

  let results: any;
  let resultsAddress: string;
  if (input.existingResultsAddress) {
    resultsAddress = ethers.getAddress(input.existingResultsAddress);
    await hasCode(resultsAddress, "Results reader");
    results = await ethers.getContractAt("AssetOracleResults", resultsAddress, txSigner);
    if (!same(await results.manager(), managerAddress)) throw new Error("Refusing resume: existing Results reader points to a different manager.");
    console.log(`RESUME: verified existing Results reader ${resultsAddress}`);
  } else {
    results = await (await ethers.getContractFactory("AssetOracleResults", txSigner)).deploy(managerAddress);
    await results.waitForDeployment();
    resultsAddress = await results.getAddress();
    logAddress("Results reader", resultsAddress);
  }

  // Read-only pre-handover verification.
  if (!(await manager.validatorRosterConfigured())) throw new Error("Refusing hand-over: Markets V6 does not see Verify as ready.");
  const onChainValidators = await verify.getValidators();
  if (onChainValidators.length !== 5 || validators.some((a, i) => !same(onChainValidators[i], a))) throw new Error("Refusing hand-over: validator roster mismatch.");
  const configured = await manager.stablecoins(stablecoinKind);
  if (!same(configured.token, tokenAddress) || Number(configured.decimals) !== decimals || !configured.enabled) throw new Error("Refusing hand-over: USDT configuration mismatch.");
  for (const kind of [0, 1, 2].filter(k => k !== stablecoinKind)) {
    if ((await manager.stablecoins(kind)).enabled) throw new Error(`Refusing hand-over: stablecoin kind ${kind} must remain disabled.`);
  }
  if (!(await manager.hasRole(creatorRole, bot)) || !(await manager.hasRole(automatedRole, bot))) throw new Error("Refusing hand-over: automation bot roles missing.");
  if (!same(await exchange.manager(), managerAddress) || !same(await exchange.token(), tokenAddress) || !same(await exchange.treasury(), treasury)) throw new Error("Refusing hand-over: exchange wiring mismatch.");
  if (!same(await parlay.manager(), managerAddress) || !same(await parlay.token(), tokenAddress)) throw new Error("Refusing hand-over: parlay wiring mismatch.");
  if (!same(await results.manager(), managerAddress)) throw new Error("Refusing hand-over: results reader wiring mismatch.");

  // Grant owner roles and create two-step ownership offers, but never repeat an already completed offer.
  if (!(await manager.hasRole(creatorRole, owner))) await wait(manager.setMarketCreator(owner, true));
  if (!(await manager.hasRole(automatedRole, owner))) await wait(manager.setAutomatedMarketCreator(owner, true));
  if (await manager.hasRole(creatorRole, deployerAddress)) await wait(manager.setMarketCreator(deployerAddress, false));
  if (await manager.hasRole(automatedRole, deployerAddress)) await wait(manager.setAutomatedMarketCreator(deployerAddress, false));
  await offerOwnership(manager, "Markets V6", await manager.owner(), deployerAddress, owner, wait);
  await offerOwnership(verify, "Verify", await verify.owner(), deployerAddress, owner, wait);
  await offerOwnership(exchange, "Position Exchange", await exchange.owner(), deployerAddress, owner, wait);

  console.log("DEPLOYMENT CHECKPOINTS COMPLETE. Owner must accept the three pending ownership offers.");
  return { verifyAddress, managerAddress, exchangeAddress, parlayAddress, resultsAddress };
}
