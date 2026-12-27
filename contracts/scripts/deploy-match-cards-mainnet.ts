import "dotenv/config";
import { writeFileSync } from "node:fs";
import { ethers } from "hardhat";
import {
  MAINNET_AUTOMATION_WALLET, MAINNET_CHAIN_ID, MAINNET_OWNER, MAINNET_TREASURY, MAINNET_USDT, MAINNET_VALIDATOR_POOL,
  RETIRED_TESTNET_DEPLOYER, STABLECOIN_USDT,
} from "./mainnet-config";

/**
 * Deploys Asset Oracle Match Cards on Asset Chain mainnet (owner, 27 Dec 2026), next to the contract set deployed on
 * 26 Dec 2026, with the mainnet markets' fees: 2% on staking and 5% of the losing stakes.
 *
 * Before sending anything it reads the live set back: the timelock's admin is the owner wallet, Verify V2 is owned by
 * the timelock and has its five validators, and Markets V7 uses that Verify. It copies Markets V7's USDT minimum stake
 * and dispute bond, lets the mainnet bot open cards, and offers ownership to the timelock. Then two owner steps remain,
 * both from the owner wallet on the timelock: acceptOwnerships([cards]) (instant), and setRequester(cards, true) on
 * Verify V2, scheduled now and executed 48 hours later.
 */
export const MATCH_CARDS_MAINNET_CONFIRMATION = "deploy-match-cards-to-asset-chain-42420";
const LIVE = {
  timelock: "0xB49a0805c190D8d10837db9935815fCf7Be054b5",
  verifyV2: "0xf0DB0862885b34D392fAE9230c2DaCdCE31629D8",
  marketsV7: "0x2a6f4131c498A9ab0d87f282cAD0d09Ac155D8Be",
};
const TRADING_FEE_BPS = 200; // 2%, as Markets V7
const SETTLEMENT_FEE_BPS = 500; // 5% of the losing stakes, as Markets V7
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const timelockAbi = ["function admin() view returns (address)", "function schedule(address,bytes,bytes32) returns (bytes32)", "function acceptOwnerships(address[])"];
const ownedAbi = ["function owner() view returns (address)", "function pendingOwner() view returns (address)"];

export type MatchCardsLive = { timelock: string; verifyV2: string; marketsV7: string };
export type MatchCardsRoles = { owner: string; treasury: string; validatorPool: string; bot: string; usdt: string };
const MAINNET_ROLES: MatchCardsRoles = {
  owner: MAINNET_OWNER, treasury: MAINNET_TREASURY, validatorPool: MAINNET_VALIDATOR_POOL, bot: MAINNET_AUTOMATION_WALLET, usdt: MAINNET_USDT,
};

async function main() {
  if (process.env.MATCH_CARDS_DEPLOY_CONFIRM !== MATCH_CARDS_MAINNET_CONFIRMATION) {
    throw new Error(`Refusing deployment: MATCH_CARDS_DEPLOY_CONFIRM must be ${MATCH_CARDS_MAINNET_CONFIRMATION}.`);
  }
  const network = await ethers.provider.getNetwork();
  if (network.chainId !== MAINNET_CHAIN_ID) throw new Error(`Refusing deployment: chain ${network.chainId} is not Asset Chain mainnet (42420).`);
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer configured. Set DEPLOYER_PRIVATE_KEY.");
  if (same(deployer.address, RETIRED_TESTNET_DEPLOYER)) throw new Error("Refusing deployment: the retired testnet deployer is never used on mainnet.");
  const result = await deployMatchCards(deployer, LIVE, MAINNET_ROLES, console.log);
  writeFileSync("match-cards-mainnet.json", JSON.stringify(result, null, 2));
}

/** The deploy itself, against any live set (a local copy in the tests). Reads the set back before sending anything. */
export async function deployMatchCards(deployer: Awaited<ReturnType<typeof ethers.getSigners>>[number], live: MatchCardsLive,
  roles: MatchCardsRoles, log: (line: string) => void) {
  for (const role of [roles.owner, roles.treasury, roles.validatorPool, roles.bot, live.timelock]) {
    if (same(deployer.address, role)) throw new Error("Refusing deployment: the deployer must be a separate wallet that holds only gas.");
  }

  // Read the live set back before sending anything.
  const timelock = new ethers.Contract(live.timelock, timelockAbi, ethers.provider);
  if (!same(await timelock.admin(), roles.owner)) throw new Error("Refusing deployment: the timelock's admin is not the pinned owner wallet.");
  const verify = await ethers.getContractAt("AssetOracleVerifyV2", live.verifyV2);
  if (!same(await verify.owner(), live.timelock)) throw new Error("Refusing deployment: Verify V2 is not owned by the timelock.");
  if (!(await verify.validatorRosterConfigured())) throw new Error("Refusing deployment: Verify V2 has no validators configured.");
  const markets = await ethers.getContractAt("AssetOracleMarketManagerV7", live.marketsV7);
  if (!same(await markets.verify(), live.verifyV2)) throw new Error("Refusing deployment: Markets V7 does not use this Verify V2.");
  const minStake = await markets.minimumStake(STABLECOIN_USDT);
  const bond = await markets.disputeBond(STABLECOIN_USDT);
  if (minStake === 0n || bond === 0n) throw new Error("Refusing deployment: Markets V7 has no USDT minimum stake or dispute bond.");
  const token = await ethers.getContractAt("MockStablecoin", roles.usdt);
  const decimals = Number(await token.decimals());

  const Cards = await ethers.getContractFactory("AssetOracleMatchCards", deployer);
  const cards = await Cards.deploy(deployer.address, live.verifyV2, roles.treasury, roles.validatorPool, TRADING_FEE_BPS, SETTLEMENT_FEE_BPS);
  await cards.waitForDeployment();
  const address = await cards.getAddress();
  log(`Match Cards deployed on Asset Chain: ${address}`);

  await (await cards.configureToken(roles.usdt, true, decimals, minStake, bond)).wait();
  await (await cards.setCardCreator(roles.bot, true)).wait();
  await (await cards.transferOwnership(live.timelock)).wait();

  // Read everything back.
  const check = (ok: boolean, what: string) => { if (!ok) throw new Error(`Check failed after deploy: ${what}. Do not accept ownership; start a fresh run.`); };
  check((await cards.TRADING_FEE_BPS()) === BigInt(TRADING_FEE_BPS), "trading fee");
  check((await cards.SETTLEMENT_FEE_BPS()) === BigInt(SETTLEMENT_FEE_BPS), "settlement fee");
  check(same(await cards.verify(), live.verifyV2), "Verify address");
  check(same(await cards.treasury(), roles.treasury), "treasury");
  check(same(await cards.validatorRewardPool(), roles.validatorPool), "validator reward pool");
  check(await cards.isCardCreator(roles.bot), "bot as card creator");
  check(await cards.tokenEnabled(roles.usdt), "USDT enabled");
  const owned = new ethers.Contract(address, ownedAbi, ethers.provider);
  check(same(await owned.pendingOwner(), live.timelock), "ownership offered to the timelock");

  const setRequester = verify.interface.encodeFunctionData("setRequester", [address, true]);
  const salt = ethers.id(`match-cards-requester-${address.toLowerCase()}`);
  log(`USDT: ${decimals} decimals, minimum stake ${minStake}, dispute bond ${bond} (copied from Markets V7). Bot ${roles.bot} opens cards.`);
  log(`Owner step 1, now: timelock ${live.timelock} acceptOwnerships([${address}]).`);
  log(`Owner step 2, now: timelock schedule(${live.verifyV2}, ${setRequester}, ${salt}); execute the same call 48 hours later.`);
  return { chainId: Number((await ethers.provider.getNetwork()).chainId), matchCards: address, ...live, deployer: deployer.address,
    tradingFeeBps: TRADING_FEE_BPS, settlementFeeBps: SETTLEMENT_FEE_BPS, minStake: minStake.toString(), disputeBond: bond.toString(),
    ownerSteps: { acceptOwnerships: [address], scheduleSetRequester: { target: live.verifyV2, data: setRequester, salt } } };
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
