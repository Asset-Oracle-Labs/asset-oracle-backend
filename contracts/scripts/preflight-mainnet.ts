import "dotenv/config";
import { artifacts, ethers } from "hardhat";
import {
  MAINNET_CHAIN_ID,
  MAINNET_MINIMUM_PER_SIDE_WHOLE_TOKENS,
  MAINNET_AUTOMATION_WALLET,
  MAINNET_DEPLOYER,
  MAINNET_OWNER,
  MAINNET_TREASURY,
  MAINNET_USDT,
  MAINNET_VALIDATOR_POOL,
  MAINNET_VALIDATORS,
  PROPOSAL_FEE_WHOLE_TOKENS,
  STABLECOIN_CNGN,
  STABLECOIN_USDC,
  STABLECOIN_USDT,
  assertOwnerPinned,
} from "./mainnet-config";

// Read-only Asset Chain mainnet preflight (mainnet counterpart of preflight-enugu.ts).
// Sends no transactions. Run it:
//   1. before deployment: checks chain, USDT and the configured wallets;
//   2. after deployment (ASSET_ORACLE_MARKET_MANAGER_ADDRESS set): verifies the manager,
//      and the proposal escrow if ASSET_ORACLE_MAINNET_PAID_SUBMISSION_ESCROW_ADDRESS is set.
const MANAGER_ABI = [
  "function owner() view returns (address)",
  "function treasury() view returns (address)",
  "function validatorRewardPool() view returns (address)",
  "function stablecoins(uint8) view returns (address token, uint8 decimals, bool enabled)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function validators(uint256) view returns (address)",
  "function isValidator(address) view returns (bool)",
  "function validatorRosterConfigured() view returns (bool)",
  "function marketCount() view returns (uint256)",
  "function tradingFeeBps() view returns (uint256)",
  "function MAX_TRADING_FEE_BPS() view returns (uint256)",
  "function settlementFeeBps() view returns (uint256)",
  "function VALIDATOR_SHARE_OF_SETTLEMENT_FEE_BPS() view returns (uint256)",
  "function minimumPerSide(uint8) view returns (uint256)",
  "function paused() view returns (bool)",
];

function assertAddress(label: string, actual: string, expected: string): void {
  if (actual.toLowerCase() !== expected.toLowerCase()) throw new Error(`${label} mismatch: expected ${expected}, received ${actual}`);
  console.log(`PASS ${label}: ${actual}`);
}

function checkEnvAddress(name: string, expected: string): void {
  const value = process.env[name]?.trim();
  if (!value) {
    console.log(`INFO ${name} not set (required by the deploy script).`);
    return;
  }
  assertAddress(name, ethers.getAddress(value), ethers.getAddress(expected));
}

async function main() {
  console.log("Asset Oracle: read-only Asset Chain mainnet preflight");
  const network = await ethers.provider.getNetwork();
  if (network.chainId !== MAINNET_CHAIN_ID) throw new Error(`Wrong network: expected chain ID ${MAINNET_CHAIN_ID}, received ${network.chainId}`);
  console.log(`PASS chain ID: ${network.chainId}`);
  assertOwnerPinned();
  console.log(`PASS owner pinned (MPCVault): ${MAINNET_OWNER}`);

  if ((await ethers.provider.getCode(MAINNET_USDT)) === "0x") throw new Error("No contract code at the approved mainnet USDT address.");
  const usdt = new ethers.Contract(MAINNET_USDT, ["function decimals() view returns (uint8)", "function symbol() view returns (string)"], ethers.provider);
  const decimals = Number(await usdt.decimals());
  const symbol = String(await usdt.symbol());
  const expectedFee = PROPOSAL_FEE_WHOLE_TOKENS * 10n ** BigInt(decimals);
  console.log(`PASS USDT code: ${MAINNET_USDT} (symbol ${symbol}, ${decimals} decimals read on-chain)`);
  console.log(`INFO proposal fee will be ${expectedFee} atomic units (10 ${symbol}).`);

  checkEnvAddress("OWNER_WALLET_ADDRESS", MAINNET_OWNER);
  checkEnvAddress("TREASURY_ADDRESS", MAINNET_TREASURY);
  checkEnvAddress("VALIDATOR_REWARD_POOL_ADDRESS", MAINNET_VALIDATOR_POOL);
  checkEnvAddress("USDT_TOKEN_ADDRESS", MAINNET_USDT);
  MAINNET_VALIDATORS.forEach((address, i) => checkEnvAddress(`VALIDATOR_WALLET_${i + 1}`, address));
  // Gas: read the pinned deployer's balance (no key needed) and estimate what the mainnet deploys cost.
  {
    const fees = await ethers.provider.getFeeData();
    const gasPrice = fees.gasPrice ?? fees.maxFeePerGas ?? 0n;
    const balance = await ethers.provider.getBalance(MAINNET_DEPLOYER);
    // A contract deploy costs about 200 gas per byte of code stored, plus its calldata and the base fee. Setup calls
    // after the deploys (roles, validators, ownership offers) are covered by the margin below.
    let gas = 0n;
    for (const name of ["AssetOracleVerify", "AssetOracleMarketManagerV5", "ProposalFeeEscrow", "QuickRounds"]) {
      const artifact = await artifacts.readArtifact(name);
      const runtime = BigInt((artifact.deployedBytecode.length - 2) / 2);
      const init = BigInt((artifact.bytecode.length - 2) / 2);
      gas += 53_000n + runtime * 200n + init * 16n + 300_000n;
    }
    gas += 12n * 80_000n;
    const needed = gas * gasPrice;
    const recommended = (needed * 3n) / 2n;
    console.log(`INFO deployer ${MAINNET_DEPLOYER} balance: ${ethers.formatEther(balance)} RWA`);
    console.log(`INFO network gas price: ${gasPrice} wei${gasPrice === 0n ? " (zero: transactions are free)" : ""}`);
    console.log(`INFO estimated gas for Verify + Markets V5 + escrow + Quick Rounds: about ${gas} gas = ${ethers.formatEther(needed)} RWA`);
    console.log(`${balance >= recommended ? "PASS" : "WARN"} deployer needs about ${ethers.formatEther(recommended)} RWA with a 50% margin${balance >= recommended ? "" : `: top up about ${ethers.formatEther(recommended - balance)} RWA`}`);
  }
  const [deployer] = await ethers.getSigners();
  if (deployer) {
    if (deployer.address.toLowerCase() === MAINNET_OWNER.toLowerCase()) throw new Error("DEPLOYER_PRIVATE_KEY must be a dedicated deployment wallet, not the owner.");
    if (deployer.address.toLowerCase() !== MAINNET_DEPLOYER.toLowerCase()) throw new Error(`DEPLOYER_PRIVATE_KEY must belong to the pinned deployer ${MAINNET_DEPLOYER}.`);
    const balance = await ethers.provider.getBalance(deployer.address);
    const fees = await ethers.provider.getFeeData();
    console.log(`INFO deployer ${deployer.address} balance: ${ethers.formatEther(balance)} RWA`);
    // Information only: nothing here requires RWA. If the gas price is 0, the deploy costs nothing.
    console.log(`INFO network gas price: ${fees.gasPrice ?? "unknown"} wei${fees.gasPrice === 0n ? " (zero: transactions are free, no RWA needed)" : " (each transaction pays gas in RWA)"}`);
  }

  const managerAddress = process.env.ASSET_ORACLE_MARKET_MANAGER_ADDRESS?.trim();
  if (!managerAddress) {
    console.log("PRE-DEPLOYMENT PREFLIGHT PASSED. ASSET_ORACLE_MARKET_MANAGER_ADDRESS is not set, so no manager checks ran.");
    console.log("This script is read-only and submitted no transactions.");
    return;
  }

  const normalizedManager = ethers.getAddress(managerAddress);
  const managerCode = await ethers.provider.getCode(normalizedManager);
  if (managerCode === "0x") throw new Error("No contract code at ASSET_ORACLE_MARKET_MANAGER_ADDRESS.");
  const artifact = await artifacts.readArtifact("AssetOracleMarketManagerV4");
  const deployedRuntimeHash = ethers.keccak256(managerCode);
  const expectedRuntimeHash = ethers.keccak256(artifact.deployedBytecode);
  if (deployedRuntimeHash !== expectedRuntimeHash) {
    throw new Error(`Manager runtime bytecode does not match the current AssetOracleMarketManagerV4 artifact. Expected ${expectedRuntimeHash}, received ${deployedRuntimeHash}.`);
  }
  console.log(`PASS manager runtime bytecode matches current source artifact: ${expectedRuntimeHash}`);
  const sourceCommit = process.env.GITHUB_SHA?.trim() || process.env.SOURCE_COMMIT?.trim();
  console.log(`INFO reviewed source commit: ${sourceCommit || "not set (set SOURCE_COMMIT to the audited commit)"}`);

  const manager = new ethers.Contract(normalizedManager, MANAGER_ABI, ethers.provider);
  assertAddress("manager owner", await manager.owner(), MAINNET_OWNER);
  assertAddress("manager Treasury", await manager.treasury(), MAINNET_TREASURY);
  assertAddress("manager validator reward pool", await manager.validatorRewardPool(), MAINNET_VALIDATOR_POOL);

  const usdtConfig = await manager.stablecoins(STABLECOIN_USDT);
  assertAddress("manager USDT token", usdtConfig.token, MAINNET_USDT);
  if (Number(usdtConfig.decimals) !== decimals || usdtConfig.enabled !== true) {
    throw new Error(`Manager USDT config mismatch: decimals=${usdtConfig.decimals} (on-chain ${decimals}), enabled=${usdtConfig.enabled}`);
  }
  console.log(`PASS manager USDT config: enabled, ${decimals} decimals`);
  if ((await manager.stablecoins(STABLECOIN_USDC)).enabled !== false || (await manager.stablecoins(STABLECOIN_CNGN)).enabled !== false) {
    throw new Error("Mainnet manager must have USDC and cNGN disabled (USDT only).");
  }
  console.log("PASS USDC and cNGN disabled");

  if (!(await manager.validatorRosterConfigured())) throw new Error("Validator roster is not configured.");
  for (let i = 0; i < MAINNET_VALIDATORS.length; i++) {
    const expected = ethers.getAddress(MAINNET_VALIDATORS[i]);
    assertAddress(`validator ${i + 1}`, await manager.validators(i), expected);
    if (!(await manager.isValidator(expected))) throw new Error(`Validator ${i + 1} is not marked active by the contract.`);
  }

  const creatorRole = ethers.keccak256(ethers.toUtf8Bytes("MARKET_CREATOR_ROLE"));
  const resolverRole = ethers.keccak256(ethers.toUtf8Bytes("ORACLE_RESOLVER_ROLE"));
  const automatedCreatorRole = ethers.keccak256(ethers.toUtf8Bytes("AUTOMATED_MARKET_CREATOR_ROLE"));
  for (const [label, role] of [["DEFAULT_ADMIN_ROLE", ethers.ZeroHash], ["MARKET_CREATOR_ROLE", creatorRole], ["AUTOMATED_MARKET_CREATOR_ROLE", automatedCreatorRole], ["ORACLE_RESOLVER_ROLE", resolverRole]] as const) {
    if (!(await manager.hasRole(role, MAINNET_OWNER))) throw new Error(`Owner lacks ${label}.`);
  }
  console.log("PASS owner has admin, creator, automated creator and resolver roles");

  const automationRaw = process.env.MAINNET_AUTOMATION_WALLET_ADDRESS?.trim();
  if (!automationRaw || !ethers.isAddress(automationRaw)) throw new Error("MAINNET_AUTOMATION_WALLET_ADDRESS is missing or invalid.");
  if (automationRaw.toLowerCase() !== MAINNET_AUTOMATION_WALLET.toLowerCase()) throw new Error(`MAINNET_AUTOMATION_WALLET_ADDRESS must be ${MAINNET_AUTOMATION_WALLET}.`);
  const automationWallet = ethers.getAddress(automationRaw);
  if (!(await manager.hasRole(creatorRole, automationWallet)) || !(await manager.hasRole(automatedCreatorRole, automationWallet))) {
    throw new Error("Automation wallet lacks a publication role.");
  }
  console.log(`PASS automation wallet has both publication roles: ${automationWallet}`);

  const tradingFeeBps = Number(await manager.tradingFeeBps());
  const maxTradingFeeBps = Number(await manager.MAX_TRADING_FEE_BPS());
  const settlementFeeBps = Number(await manager.settlementFeeBps());
  const validatorShareBps = Number(await manager.VALIDATOR_SHARE_OF_SETTLEMENT_FEE_BPS());
  if (tradingFeeBps !== 100 || maxTradingFeeBps !== 100) throw new Error(`Transaction fee policy mismatch: ${tradingFeeBps} bps default, ${maxTradingFeeBps} bps cap.`);
  if (settlementFeeBps !== 1000 || validatorShareBps !== 1500) throw new Error(`Settlement fee policy mismatch: ${settlementFeeBps} bps fee, ${validatorShareBps} bps validator share.`);
  console.log("PASS fee policy: 1% transaction fee, 10% settlement fee, 15% validator share");
  const minimumPerSide = await manager.minimumPerSide(STABLECOIN_USDT);
  if (minimumPerSide !== MAINNET_MINIMUM_PER_SIDE_WHOLE_TOKENS * 10n ** BigInt(decimals)) {
    throw new Error(`Per-side minimum mismatch: ${minimumPerSide}.`);
  }
  console.log(`PASS both-sides rule: minimum per side ${minimumPerSide} (0 = one stake on each side)`);
  console.log(`INFO paused: ${await manager.paused()}`);

  const escrowRaw = process.env.ASSET_ORACLE_MAINNET_PAID_SUBMISSION_ESCROW_ADDRESS?.trim();
  if (!escrowRaw) {
    console.log("INFO ASSET_ORACLE_MAINNET_PAID_SUBMISSION_ESCROW_ADDRESS not set; paid proposals stay disabled.");
  } else {
    const escrowAddress = ethers.getAddress(escrowRaw);
    const escrowCode = await ethers.provider.getCode(escrowAddress);
    if (escrowCode === "0x") throw new Error("No contract code at the configured mainnet proposal escrow.");
    const escrowArtifact = await artifacts.readArtifact("ProposalFeeEscrow");
    const escrowRuntimeHash = ethers.keccak256(escrowCode);
    // Immutables (token, decimals, fee) are embedded in runtime code, so compare
    // behaviour via getters as well as reporting the hash for the deployment record.
    console.log(`INFO escrow runtime bytecode hash: ${escrowRuntimeHash} (artifact template ${ethers.keccak256(escrowArtifact.deployedBytecode)})`);
    const escrow = new ethers.Contract(escrowAddress, [
      "function usdc() view returns (address)",
      "function treasury() view returns (address)",
      "function tokenDecimals() view returns (uint8)",
      "function PROPOSAL_FEE() view returns (uint256)",
      "function REVIEWER_ROLE() view returns (bytes32)",
      "function hasRole(bytes32,address) view returns (bool)",
    ], ethers.provider);
    assertAddress("proposal escrow USDT", await escrow.usdc(), MAINNET_USDT);
    assertAddress("proposal escrow Treasury", await escrow.treasury(), MAINNET_TREASURY);
    if (Number(await escrow.tokenDecimals()) !== decimals) throw new Error("Proposal escrow decimals do not match on-chain USDT decimals.");
    if ((await escrow.PROPOSAL_FEE()) !== expectedFee) throw new Error(`Proposal escrow fee must be exactly ${expectedFee} (10 USDT).`);
    if (!(await escrow.hasRole(await escrow.REVIEWER_ROLE(), MAINNET_OWNER))) throw new Error("Owner does not have the escrow reviewer role.");
    console.log(`PASS proposal escrow: 10 USDT (${expectedFee} atomic units), owner is reviewer`);
  }

  console.log(`INFO current market count: ${(await manager.marketCount()).toString()}`);
  console.log("PREFLIGHT PASSED. This script is read-only and submits no transactions.");
}

main().catch((error) => {
  console.error("PREFLIGHT FAILED:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
