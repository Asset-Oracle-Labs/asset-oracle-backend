import "dotenv/config";
import { ethers } from "hardhat";
import {
  MAINNET_AUTOMATION_WALLET, MAINNET_CHAIN_ID, MAINNET_DEPLOYER, MAINNET_MINIMUM_PER_SIDE_WHOLE_TOKENS, MAINNET_OWNER,
  MAINNET_TREASURY, MAINNET_USDT, MAINNET_VALIDATOR_POOL, STABLECOIN_USDT, assertOwnerPinned,
} from "./mainnet-config";
import { BNB_CHAIN_ID, BNB_DEPLOY_CONFIRMATION, BNB_USDT, BNB_USDT_DECIMALS } from "./bnb-config";
import { BASE_CHAIN_ID, BASE_DEPLOY_CONFIRMATION, BASE_USDT, BASE_USDT_DECIMALS } from "./base-config";
import { deployMainnetV6 } from "./deployV6Lib";

const ASSET_CHAIN_CONFIRMATION = "deploy-to-asset-chain-mainnet-42420";

async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  const assetChain = chainId === MAINNET_CHAIN_ID;
  const bnb = chainId === BNB_CHAIN_ID;
  const base = chainId === BASE_CHAIN_ID;
  if (!assetChain && !bnb && !base) throw new Error(`Refusing deployment: chain ${chainId} is not an approved mainnet (Asset Chain 42420, BNB 56, Base 8453).`);
  const phrase = assetChain ? ASSET_CHAIN_CONFIRMATION : bnb ? BNB_DEPLOY_CONFIRMATION : BASE_DEPLOY_CONFIRMATION;
  if (process.env.MAINNET_DEPLOY_CONFIRM !== phrase) throw new Error(`Refusing deployment: MAINNET_DEPLOY_CONFIRM must be ${phrase}. Nothing was sent.`);
  assertOwnerPinned();

  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer configured. Set DEPLOYER_PRIVATE_KEY.");
  if (deployer.address.toLowerCase() !== MAINNET_DEPLOYER.toLowerCase()) throw new Error(`Refusing deployment: the deployer must be ${MAINNET_DEPLOYER}.`);
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log(`Deployer ${deployer.address}: ${ethers.formatEther(balance)} ${bnb ? "BNB" : base ? "ETH" : "RWA"}`);

  const tokenAddress = ethers.getAddress(bnb ? BNB_USDT : base ? BASE_USDT : MAINNET_USDT);
  if ((await ethers.provider.getCode(tokenAddress)) === "0x") throw new Error(`Refusing deployment: no token contract code at ${tokenAddress}.`);
  const token = await ethers.getContractAt("@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol:IERC20Metadata", tokenAddress);
  const [symbol, decimalsRaw] = await Promise.all([token.symbol(), token.decimals()]);
  const decimals = Number(decimalsRaw);
  if (String(symbol) !== "USDT") throw new Error(`Refusing deployment: configured fee token reports symbol ${symbol}, expected USDT.`);
  if (bnb && decimals !== BNB_USDT_DECIMALS) throw new Error(`Refusing deployment: BNB USDT reports ${decimals} decimals, expected 18.`);
  if (base && decimals !== BASE_USDT_DECIMALS) throw new Error(`Refusing deployment: Base USDT reports ${decimals} decimals, expected ${BASE_USDT_DECIMALS}.`);
  const validators = (process.env.VERIFY_VALIDATOR_WALLETS ?? "").split(",").map((v) => v.trim()).filter(Boolean).map((v) => ethers.getAddress(v));
  if (validators.length !== 5 || new Set(validators.map((v) => v.toLowerCase())).size !== 5) throw new Error("Refusing deployment: VERIFY_VALIDATOR_WALLETS must hold five different addresses.");
  const reserved = [MAINNET_OWNER, MAINNET_DEPLOYER, MAINNET_AUTOMATION_WALLET, MAINNET_TREASURY, MAINNET_VALIDATOR_POOL].map((a) => a.toLowerCase());
  if (validators.some((v) => reserved.includes(v.toLowerCase()))) throw new Error("Refusing deployment: a validator is also the owner, deployer, bot, treasury or reward pool.");

  const existingVerifyAddress = process.env.EXISTING_VERIFY_ADDRESS?.trim();
  const existingManagerAddress = process.env.EXISTING_MANAGER_ADDRESS?.trim();
  const existingExchangeAddress = process.env.EXISTING_EXCHANGE_ADDRESS?.trim();
  const existingParlayAddress = process.env.EXISTING_PARLAY_ADDRESS?.trim();
  const existingResultsAddress = process.env.EXISTING_RESULTS_ADDRESS?.trim();
  if (base && !existingVerifyAddress) {
    throw new Error("Refusing Base deployment: set EXISTING_VERIFY_ADDRESS to the already-deployed Base Verify contract. This resume run must not create a duplicate Verify contract.");
  }
  if (existingVerifyAddress && !ethers.isAddress(existingVerifyAddress)) throw new Error("EXISTING_VERIFY_ADDRESS is not a valid address.");
  if (base && !existingManagerAddress) throw new Error("Refusing Base deployment: set EXISTING_MANAGER_ADDRESS to the already-deployed Markets V6 manager. This resume run must not create a duplicate manager.");
  if (existingManagerAddress && !ethers.isAddress(existingManagerAddress)) throw new Error("EXISTING_MANAGER_ADDRESS is not a valid address.");
  for (const [name, value] of [["EXISTING_EXCHANGE_ADDRESS", existingExchangeAddress], ["EXISTING_PARLAY_ADDRESS", existingParlayAddress], ["EXISTING_RESULTS_ADDRESS", existingResultsAddress]] as const) {
    if (value && !ethers.isAddress(value)) throw new Error(`${name} is not a valid address.`);
  }

  const result = await deployMainnetV6({
    deployer, owner: MAINNET_OWNER, treasury: MAINNET_TREASURY, validatorPool: MAINNET_VALIDATOR_POOL, bot: MAINNET_AUTOMATION_WALLET,
    tokenAddress, decimals, stablecoinKind: STABLECOIN_USDT, minimumPerSideWholeTokens: MAINNET_MINIMUM_PER_SIDE_WHOLE_TOKENS, validators,
    ...(existingVerifyAddress ? { existingVerifyAddress } : {}),
    ...(existingManagerAddress ? { existingManagerAddress } : {}),
    ...(existingExchangeAddress ? { existingExchangeAddress } : {}),
    ...(existingParlayAddress ? { existingParlayAddress } : {}),
    ...(existingResultsAddress ? { existingResultsAddress } : {}),
  });
  console.log(`Chain: ${bnb ? "BNB Chain (56)" : base ? "Base Mainnet (8453)" : "Asset Chain mainnet (42420)"} · USDT ${tokenAddress} (${decimals} decimals)`);
  if (base) console.log("NOTICE: Base fee token is the bridged USDT representation selected by the owner, not a Tether-issued Base deployment.");
  console.log(`Verify: ${result.verifyAddress}`);
  console.log(`Markets V6: ${result.managerAddress}`);
  console.log(`Position exchange: ${result.exchangeAddress}`);
  console.log(`Parlays: ${result.parlayAddress}`);
  console.log(`Results reader: ${result.resultsAddress}`);
  console.log("NEXT: the owner accepts the pending ownership offers for Markets V6, Verify and the Position Exchange.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
