import "dotenv/config";
import { ethers } from "hardhat";
import { assertTestnetToken } from "./testUsdc";
import { MAINNET_MINIMUM_PER_SIDE_WHOLE_TOKENS, STABLECOIN_USDC, required } from "./mainnet-config";
import { deployVerifyAndV5 } from "./deployVerifyV5Lib";

/**
 * Deploys Asset Oracle Verify (five validators, three matching votes) and Asset Oracle Markets V5 (results from
 * Verify) on the Enugu testnet, wires them together and offers ownership of both to the testnet owner wallet.
 * Testnet runs this set; mainnet runs the V6 set (deploy-mainnet-v6.ts). After a deploy, point the testnet services
 * at the printed addresses.
 *
 * VERIFY_VALIDATOR_WALLETS: the five validators' public addresses, comma-separated. All five are NEW wallets that
 * their holders created themselves for Verify (the owner's validator seat included). None may be the owner, deployer,
 * bot, treasury or reward pool.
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
  if (network.chainId !== ENUGU_CHAIN_ID) {
    throw new Error(`Refusing deployment: chain ${network.chainId} is not the Enugu testnet (42421). Mainnet uses deploy-mainnet-v6.ts.`);
  }

  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer configured. Set DEPLOYER_PRIVATE_KEY.");

  const owner = ethers.getAddress(required("OWNER_WALLET_ADDRESS"));
  const treasury = ethers.getAddress(required("TREASURY_ADDRESS"));
  const validatorPool = ethers.getAddress(required("VALIDATOR_REWARD_POOL_ADDRESS"));
  const bot = ethers.getAddress(required("AUTOMATION_WALLET_ADDRESS"));
  const tokenAddress = ethers.getAddress(required("USDC_TOKEN_ADDRESS"));
  const stablecoinKind = STABLECOIN_USDC;

  if (!same(owner, ENUGU.owner)) throw new Error(`Refusing deployment: the Enugu owner must be ${ENUGU.owner}.`);
  if (!same(treasury, ENUGU.treasury)) throw new Error(`Refusing deployment: the Enugu treasury must be ${ENUGU.treasury}.`);
  if (!same(validatorPool, ENUGU.validatorPool)) throw new Error(`Refusing deployment: the Enugu validator pool must be ${ENUGU.validatorPool}.`);
  // Asset Oracle Test USDC (tUSDC) or Asset Chain's test USDC, checked on-chain.
  console.log(`Testnet token: ${await assertTestnetToken(tokenAddress)} ${tokenAddress}`);
  if (same(deployer.address, owner)) throw new Error("Refusing deployment: use a dedicated deployment wallet, not the owner wallet.");

  // The five Verify validators.
  const validators = required("VERIFY_VALIDATOR_WALLETS").split(",").map((value) => value.trim()).filter(Boolean)
    .map((value) => ethers.getAddress(value));
  if (validators.length !== 5) throw new Error(`Refusing deployment: VERIFY_VALIDATOR_WALLETS must hold exactly 5 addresses (got ${validators.length}).`);
  if (new Set(validators.map((address) => address.toLowerCase())).size !== 5) throw new Error("Refusing deployment: the 5 validators must be different wallets.");
  const reserved = [owner, deployer.address, bot, treasury, validatorPool];
  for (const validator of validators) {
    if (validator === ethers.ZeroAddress || reserved.some((other) => same(other, validator))) {
      throw new Error(`Refusing deployment: validator ${validator} is also the owner, deployer, bot, treasury or reward pool. Each Verify validator needs its own new wallet.`);
    }
  }
  if (same(bot, owner) || same(bot, deployer.address)) throw new Error("Refusing deployment: the bot wallet must be its own wallet.");

  // Token decimals are read on-chain, never assumed.
  if ((await ethers.provider.getCode(tokenAddress)) === "0x") throw new Error("Refusing deployment: no contract at the token address.");
  const token = new ethers.Contract(tokenAddress, ["function decimals() view returns (uint8)", "function symbol() view returns (string)"], ethers.provider);
  const decimals = Number(await token.decimals());
  const symbol = String(await token.symbol());
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error(`Refusing deployment: unexpected token decimals ${decimals}.`);

  console.log("Network: Enugu testnet");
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
