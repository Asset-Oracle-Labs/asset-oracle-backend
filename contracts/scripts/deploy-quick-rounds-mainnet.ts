import "dotenv/config";
import { ethers } from "hardhat";
import {
  MAINNET_AUTOMATION_WALLET,
  MAINNET_CHAIN_ID,
  MAINNET_DEPLOYER,
  MAINNET_MARKET_CREATORS,
  MAINNET_OWNER,
  MAINNET_QUICK_ROUNDS_OPERATOR,
  MAINNET_TREASURY,
  MAINNET_USDT,
  MAINNET_VALIDATOR_POOL,
  MAINNET_VALIDATORS,
  assertMainnetDeployConfirmed,
  assertOwnerPinned,
  required,
} from "./mainnet-config";

/**
 * Deploys Asset Oracle Quick Rounds (5-minute BTC up/down) on Asset Chain mainnet, in USDT.
 *
 * - Owner: the mainnet owner wallet (MAINNET_OWNER), from the start (the constructor sets it; no acceptOwnership step).
 * - Operator: a dedicated wallet that only records BTC prices. It must be new: not the owner, deployer, Markets bot,
 *   treasury, reward pool, a validator or a market creator. Its own wallet keeps its transactions from clashing with
 *   the Markets bot's.
 * - Stake limits (1 to 100 USDT) follow the token's on-chain decimals.
 *
 * Environment (contracts/.env, never committed):
 *   DEPLOYER_PRIVATE_KEY            the dedicated deployer (MAINNET_DEPLOYER)
 *   QUICK_ROUNDS_OPERATOR_ADDRESS   the operator wallet's public address
 *   VERIFY_VALIDATOR_WALLETS        optional: the five Verify validators, also refused as operator
 * Usage (after the owner approves):
 *   MAINNET_DEPLOY_CONFIRM=deploy-to-asset-chain-mainnet-42420 npm run deploy:quick-rounds:mainnet
 */
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();


/** Which asset this deployment is for (QUICK_ROUNDS_ASSET: BTC, ETH, GOLD, SOL, BNB, ZEC, HYPE, XRP or PI; default BTC). Same contract for all. */
function assetNames(prefix: "VITE_TESTNET_" | "VITE_") {
  const asset = String(process.env.QUICK_ROUNDS_ASSET ?? "BTC").trim().toUpperCase();
  if (!["BTC", "ETH", "GOLD", "SOL", "BNB", "ZEC", "HYPE", "XRP", "PI"].includes(asset)) throw new Error(`QUICK_ROUNDS_ASSET must be BTC, ETH, GOLD, SOL, BNB, ZEC, HYPE, XRP or PI (got ${asset}).`);
  const part = asset === "BTC" ? "" : `${asset}_`;
  return { asset, backend: `QUICK_ROUNDS_${part}ADDRESS`, site: `${prefix}QUICK_ROUNDS_${part}ADDRESS`, block: `${prefix}QUICK_ROUNDS_${part}START_BLOCK` };
}

async function main() {
  const names = assetNames("VITE_");
  const network = await ethers.provider.getNetwork();
  if (network.chainId !== MAINNET_CHAIN_ID) {
    throw new Error(`Refusing deployment: expected Asset Chain mainnet chain ID ${MAINNET_CHAIN_ID}, got ${network.chainId}.`);
  }
  assertMainnetDeployConfirmed();
  assertOwnerPinned();

  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer configured. Set DEPLOYER_PRIVATE_KEY in contracts/.env.");
  if (!same(deployer.address, MAINNET_DEPLOYER)) throw new Error(`Refusing deployment: the deployer must be ${MAINNET_DEPLOYER}.`);

  const operator = ethers.getAddress(required("QUICK_ROUNDS_OPERATOR_ADDRESS"));
  if (!same(operator, MAINNET_QUICK_ROUNDS_OPERATOR)) throw new Error(`Refusing deployment: QUICK_ROUNDS_OPERATOR_ADDRESS must be ${MAINNET_QUICK_ROUNDS_OPERATOR}.`);
  const verifyValidators = (process.env.VERIFY_VALIDATOR_WALLETS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  const reserved = [
    MAINNET_OWNER, MAINNET_DEPLOYER, MAINNET_AUTOMATION_WALLET, MAINNET_TREASURY, MAINNET_VALIDATOR_POOL,
    ...MAINNET_VALIDATORS, ...MAINNET_MARKET_CREATORS, ...verifyValidators,
  ];
  if (operator === ethers.ZeroAddress || reserved.some((other) => same(other, operator))) {
    throw new Error("Refusing deployment: the operator must be its own new wallet, not the owner, deployer, Markets bot, treasury, reward pool, a validator or a market creator.");
  }

  // Token decimals are read on-chain, never assumed.
  if ((await ethers.provider.getCode(MAINNET_USDT)) === "0x") throw new Error("Refusing deployment: no contract at the USDT address.");
  const token = new ethers.Contract(MAINNET_USDT, ["function decimals() view returns (uint8)", "function symbol() view returns (string)"], ethers.provider);
  const decimals = Number(await token.decimals());
  const symbol = String(await token.symbol());
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error(`Refusing deployment: unexpected token decimals ${decimals}.`);
  const unit = 10n ** BigInt(decimals);

  console.log("Network: Asset Chain mainnet");
  console.log("Deployer (temporary):", deployer.address);
  console.log("Owner:", MAINNET_OWNER);
  console.log("Operator:", operator);
  console.log("Treasury:", MAINNET_TREASURY);
  console.log(`Token: ${MAINNET_USDT} (${symbol}, ${decimals} decimals)`);

  const Quick = await ethers.getContractFactory("QuickRounds");
  const quick = await Quick.deploy(MAINNET_OWNER, MAINNET_USDT, operator, MAINNET_TREASURY);
  const receipt = await quick.deploymentTransaction()!.wait();
  const address = await quick.getAddress();

  const checks: Array<[string, boolean]> = [
    ["owner is the mainnet owner", same(await quick.owner(), MAINNET_OWNER)],
    ["operator set", same(await quick.operator(), operator)],
    ["treasury set", same(await quick.treasury(), MAINNET_TREASURY)],
    ["token is mainnet USDT", same(await quick.token(), MAINNET_USDT)],
    [`stakes 1 to 100 ${symbol}`, (await quick.minStake()) === unit && (await quick.maxStake()) === 100n * unit],
    ["fee 10% of profit", (await quick.feeBps()) === 1_000n],
    ["5% price limit between boundaries", (await quick.MAX_MOVE_BPS()) === 500n],
    ["48-hour delay to change the operator", (await quick.OPERATOR_CHANGE_DELAY()) === 172_800n],
  ];
  for (const [label, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
  if (checks.some(([, ok]) => !ok)) throw new Error("Post-deploy checks failed.");
  console.log(`Asset Oracle Quick Rounds (mainnet): ${address} (deployed in block ${receipt?.blockNumber})`);
  console.log(`Start block for the site's history: ${names.block}=${receipt?.blockNumber}`);
  console.log(`NEXT STEP (${names.asset}): set ${names.backend} and QUICK_ROUNDS_OPERATOR_PRIVATE_KEY on the mainnet bot, and ${names.site} plus ${names.block} on the mainnet site.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
