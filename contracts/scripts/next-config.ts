import { ethers } from "hardhat";
import {
  MAINNET_AUTOMATION_WALLET, MAINNET_CHAIN_ID, MAINNET_DEPLOYER, MAINNET_QUICK_ROUNDS_OPERATOR, MAINNET_TREASURY,
  MAINNET_USDT, MAINNET_VALIDATOR_POOL, MAINNET_VALIDATORS, RETIRED_TESTNET_DEPLOYER, STABLECOIN_USDC, STABLECOIN_USDT,
} from "./mainnet-config";
import { NEXT_SET_VALUES, type NextSetInput } from "./deployNextLib";

/**
 * Inputs for the next contract set (Markets V7 and the rest), Asset Chain only for now (owner, 23 Dec 2026: Asset
 * Chain first; BNB Chain and Base show "coming soon" until each goes live). Enugu testnet is the rehearsal.
 *
 * Read from the environment, so no new address is written into the repository before the owner gives it:
 *   NEXT_OWNER_ADDRESS          the owner's secured wallet (owner, 23 Dec 2026). It is the admin of the 48-hour timelock
 *                               the script deploys, which owns every contract (AUD-M4, the owner's yes of 23 Dec 2026)
 *   NEXT_DEPLOYER_ADDRESS       the fresh deployer for this set; must match DEPLOYER_PRIVATE_KEY. Optional on Enugu,
 *                               where the rehearsal uses the existing testnet deploy key (owner, 26 Dec 2026)
 *   VERIFY_VALIDATOR_WALLETS    five fresh validator wallets, comma-separated, in seat order
 *   NEXT_POT_POSTER_ADDRESS     posts weekly rewards roots; never the bot wallet (AUD-M7)
 *   NEXT_POT_GUARDIAN_ADDRESS   the owner's second secured wallet: cancels a wrong pot week and a scheduled owner change
 *   AGENT_RULES_SIGNER_ADDRESS  the rules service's countersigning address
 *   QUICK_ROUNDS_ASSETS         optional: comma-separated, default every asset below
 * Enugu also takes NEXT_TOKEN_ADDRESS (the testnet token) and the treasury, pool, bot and operator as
 * NEXT_TREASURY_ADDRESS, NEXT_VALIDATOR_POOL_ADDRESS, NEXT_BOT_ADDRESS and NEXT_QUICK_ROUNDS_OPERATOR_ADDRESS.
 * On Asset Chain those four are the pinned mainnet wallets in mainnet-config.ts.
 */

export const ENUGU_CHAIN_ID = 42421n;
/** Every Quick Rounds asset, launched together on Asset Chain (owner, 23 Dec 2026). */
export const NEXT_QUICK_ROUNDS_ASSETS = ["BTC", "ETH", "GOLD", "SOL", "BNB", "ZEC", "HYPE", "XRP"] as const;
export const NEXT_ASSET_CHAIN_CONFIRMATION = "deploy-next-set-to-asset-chain-42420";
export const NEXT_ENUGU_CONFIRMATION = "rehearse-next-set-on-enugu-42421";
/** Asset Chain mainnet USDT has 18 decimals (review table, 22 Dec 2026). */
export const ASSET_CHAIN_USDT_DECIMALS = 18;

const env = (name: string) => process.env[name]?.trim() ?? "";
const address = (name: string): string => {
  const value = env(name);
  if (!value || !ethers.isAddress(value)) throw new Error(`${name} must be set to an address. Nothing was sent.`);
  return ethers.getAddress(value);
};

export type NextRun = { network: "asset-chain" | "enugu"; confirmation: string; input: Omit<NextSetInput, "deployer" | "decimals"> & { expectedDecimals: number | null } };

/** Reads and checks every input for the chain the run is on. Throws before anything is sent. */
export function readNextRun(chainId: bigint): NextRun {
  const mainnet = chainId === MAINNET_CHAIN_ID;
  const enugu = chainId === ENUGU_CHAIN_ID;
  if (!mainnet && !enugu) throw new Error(`Refusing: chain ${chainId} is neither Asset Chain (42420) nor Enugu testnet (42421). BNB Chain and Base come later.`);
  const owner = address("NEXT_OWNER_ADDRESS");
  const validators = env("VERIFY_VALIDATOR_WALLETS").split(",").map((v) => v.trim()).filter(Boolean);
  if (validators.length !== 5 || validators.some((v) => !ethers.isAddress(v))) throw new Error("VERIFY_VALIDATOR_WALLETS must hold five addresses. Nothing was sent.");
  const assets = env("QUICK_ROUNDS_ASSETS") ? env("QUICK_ROUNDS_ASSETS").split(",").map((a) => a.trim().toUpperCase()).filter(Boolean) : [...NEXT_QUICK_ROUNDS_ASSETS];
  const unknown = assets.filter((a) => !(NEXT_QUICK_ROUNDS_ASSETS as readonly string[]).includes(a));
  if (unknown.length) throw new Error(`Unknown Quick Rounds assets: ${unknown.join(", ")}. Nothing was sent.`);

  if (mainnet) {
    const deployer = address("NEXT_DEPLOYER_ADDRESS");
    // A fresh deployer for the new set (review section 6.2): never the testnet one or the one that deployed V6.
    for (const used of [RETIRED_TESTNET_DEPLOYER, MAINNET_DEPLOYER]) {
      if (same(deployer, used)) throw new Error("Refusing: use a fresh deployer for the next set, not one used before. Nothing was sent.");
    }
    // Five new mainnet validators, none of them the testnet wallets (review 12 Dec #2).
    if (validators.some((v) => MAINNET_VALIDATORS.some((old) => same(v, old)))) {
      throw new Error("Refusing: the validators must be fresh mainnet wallets, not the testnet ones. Nothing was sent.");
    }
  }
  return {
    network: mainnet ? "asset-chain" : "enugu",
    confirmation: mainnet ? NEXT_ASSET_CHAIN_CONFIRMATION : NEXT_ENUGU_CONFIRMATION,
    input: {
      ownerWallet: owner,
      treasury: mainnet ? MAINNET_TREASURY : address("NEXT_TREASURY_ADDRESS"),
      validatorPool: mainnet ? MAINNET_VALIDATOR_POOL : address("NEXT_VALIDATOR_POOL_ADDRESS"),
      bot: mainnet ? MAINNET_AUTOMATION_WALLET : address("NEXT_BOT_ADDRESS"),
      quickRoundsOperator: mainnet ? MAINNET_QUICK_ROUNDS_OPERATOR : address("NEXT_QUICK_ROUNDS_OPERATOR_ADDRESS"),
      potPoster: address("NEXT_POT_POSTER_ADDRESS"),
      potGuardian: address("NEXT_POT_GUARDIAN_ADDRESS"),
      rulesSigner: address("AGENT_RULES_SIGNER_ADDRESS"),
      tokenAddress: mainnet ? ethers.getAddress(MAINNET_USDT) : address("NEXT_TOKEN_ADDRESS"),
      stablecoinKind: mainnet ? STABLECOIN_USDT : STABLECOIN_USDC,
      validators: validators.map((v) => ethers.getAddress(v)),
      quickRoundsAssets: assets,
      values: NEXT_SET_VALUES,
      expectedDecimals: mainnet ? ASSET_CHAIN_USDT_DECIMALS : null,
    },
  };
}

/** The deployer and the token are checked against the chain before anything is sent. */
export async function assertNextRunOnChain(run: NextRun, deployer: string): Promise<number> {
  // On Enugu the deployer address may be left unset: the rehearsal then uses whatever testnet key it was given.
  if ((run.network === "asset-chain" || env("NEXT_DEPLOYER_ADDRESS")) && !same(deployer, address("NEXT_DEPLOYER_ADDRESS"))) throw new Error(`Refusing: the key's address ${deployer} isn't NEXT_DEPLOYER_ADDRESS. Nothing was sent.`);
  if ((await ethers.provider.getCode(run.input.tokenAddress)) === "0x") throw new Error(`Refusing: no token contract at ${run.input.tokenAddress}. Nothing was sent.`);
  const token = await ethers.getContractAt("@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol:IERC20Metadata", run.input.tokenAddress);
  const decimals = Number(await token.decimals());
  if (run.input.expectedDecimals !== null && decimals !== run.input.expectedDecimals) {
    throw new Error(`Refusing: the token reports ${decimals} decimals, expected ${run.input.expectedDecimals}. Nothing was sent.`);
  }
  if (run.network === "asset-chain" && String(await token.symbol()) !== "USDT") throw new Error("Refusing: the Asset Chain token isn't USDT. Nothing was sent.");
  return decimals;
}

function same(a: string, b: string) {
  return a.toLowerCase() === b.toLowerCase();
}
