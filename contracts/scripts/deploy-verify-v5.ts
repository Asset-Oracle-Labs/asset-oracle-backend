import "dotenv/config";
import { ethers } from "hardhat";
import { assertTestnetToken } from "./testUsdc";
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
  STABLECOIN_USDC,
  STABLECOIN_USDT,
  assertMainnetDeployConfirmed,
  required,
} from "./mainnet-config";
import { deployVerifyAndV5 } from "./deployVerifyV5Lib";

/**
 * Deploys Asset Oracle Verify (five validators, three matching votes) and Asset Oracle Markets V5 (results from
 * Verify), wires them together and offers ownership of both to the owner wallet.
 *
 * - On Asset Chain mainnet (42420): every wallet is checked against mainnet-config.ts, and nothing is sent without
 *   MAINNET_DEPLOY_CONFIRM. Markets use USDT. No human market creators: only the bot (and the owner) create markets.
 * - On the Enugu testnet (42421): a separate trial copy with test USDC. The live testnet app (version 3) is not
 *   touched; point a trial setup at the printed addresses.
 *
 * VERIFY_VALIDATOR_WALLETS: the five validators' public addresses, comma-separated. All five are NEW wallets that
 * their holders created themselves for Verify (the owner's validator seat included). None may be the owner, deployer,
 * bot, treasury or reward pool, a former market creator, or (on mainnet) one of the Markets V4 validator wallets.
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
    // Asset Chain's test USDC or our own Asset Oracle Test USDC (tUSDC), checked on-chain.
    console.log(`Testnet token: ${await assertTestnetToken(tokenAddress)} ${tokenAddress}`);
  }
  if (same(deployer.address, owner)) throw new Error("Refusing deployment: use a dedicated deployment wallet, not the owner wallet.");

  // The five Verify validators.
  const validators = required("VERIFY_VALIDATOR_WALLETS").split(",").map((value) => value.trim()).filter(Boolean)
    .map((value) => ethers.getAddress(value));
  if (validators.length !== 5) throw new Error(`Refusing deployment: VERIFY_VALIDATOR_WALLETS must hold exactly 5 addresses (got ${validators.length}).`);
  if (new Set(validators.map((address) => address.toLowerCase())).size !== 5) throw new Error("Refusing deployment: the 5 validators must be different wallets.");
  const reserved = [owner, deployer.address, bot, treasury, validatorPool, ...(mainnet ? [...MAINNET_MARKET_CREATORS, ...MAINNET_VALIDATORS] : [])];
  for (const validator of validators) {
    if (validator === ethers.ZeroAddress || reserved.some((other) => same(other, validator))) {
      throw new Error(`Refusing deployment: validator ${validator} is also the owner, deployer, bot, treasury, reward pool, a former market creator or a Markets V4 validator wallet. Each Verify validator needs its own new wallet.`);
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

  const result = await deployVerifyAndV5({
    deployer, owner, treasury, validatorPool, bot, tokenAddress, decimals, stablecoinKind,
    minimumPerSideWholeTokens: MAINNET_MINIMUM_PER_SIDE_WHOLE_TOKENS, validators,
  });
  console.log("");
  console.log("Asset Oracle Verify:", result.verifyAddress, "(deployed in block", result.verifyBlock, ")");
  console.log("Asset Oracle Markets V5:", result.managerAddress, "(deployed in block", result.managerBlock, ")");
  console.log("Ownership offered to", owner, "- transactions", result.offerTransactions.join(", "));
  console.log("PASS: Verify has 5 validators and accepts Markets V5; the bot creates markets; the deployer holds no roles.");
  console.log("NEXT STEP: the owner wallet calls acceptOwnership() on BOTH contracts.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
