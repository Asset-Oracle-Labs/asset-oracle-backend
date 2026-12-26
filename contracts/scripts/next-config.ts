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
 *
 * Enugu rehearsal defaults (owner, 26 Dec 2026: rehearse without making new wallets): anything left unset on Enugu
 * falls back to the testnet owner, treasury, pool and Test USDC pinned below, the five validators and the Quick Rounds
 * operator read from today's testnet contracts, and labelled placeholder addresses for the bot, pot poster, pot
 * guardian and rules signer. Nobody holds a key for a placeholder: in the rehearsal nothing signs for those roles.
 * Asset Chain never uses any of these.
 */

export const ENUGU_CHAIN_ID = 42421n;
/** Today's Enugu wallets and contracts, as pinned in the other testnet scripts and the README. */
export const ENUGU_REHEARSAL = {
  owner: "0x3d3724d20d9d5db5a40819869057b37465a0c67d",
  treasury: "0x650fBE31b1710b27Ea9eBe03862BC93145Fb3d77",
  validatorPool: "0xb86e97b85e816ed0fe170a2dc3b5558232792553",
  testUsdc: "0xc33741fddEBeA854d265db6F9707900Efb0211a2",
  verify: "0xF5a8498Ff636b01AFff8285777BfFE400fFa3321",
  quickRoundsBtc: "0x5e54d2A7954f6C9bcA4cF6a22aEAb765A75b25Ef",
} as const;
/** Pure: a labelled placeholder address for a rehearsal role. No one holds its key. */
export function rehearsalPlaceholder(role: string): string {
  return ethers.getAddress(`0x${ethers.id(`asset-oracle-enugu-rehearsal:${role}`).slice(-40)}`);
}
/**
 * Every Quick Rounds asset, launched together on Asset Chain (owner, 23 Dec 2026; Pi and RWA added 26 Dec 2026, so the
 * Agent Allowance's fixed list holds all ten). Every contract starts paused. RWA (Xend Finance) has no exchange with
 * reliable 1-minute candles yet, so it stays paused and shows as "Soon" until a price source is agreed (AUD-M5).
 */
export const NEXT_QUICK_ROUNDS_ASSETS = ["BTC", "ETH", "GOLD", "SOL", "BNB", "ZEC", "HYPE", "XRP", "PI", "RWA"] as const;
export const NEXT_ASSET_CHAIN_CONFIRMATION = "deploy-next-set-to-asset-chain-42420";
export const NEXT_ENUGU_CONFIRMATION = "rehearse-next-set-on-enugu-42421";
/** Asset Chain mainnet USDT has 18 decimals (review table, 22 Dec 2026). */
export const ASSET_CHAIN_USDT_DECIMALS = 18;

const env = (name: string) => process.env[name]?.trim() ?? "";
const address = (name: string, enuguDefault?: string | null): string => {
  const value = env(name) || (enuguDefault ?? "");
  if (!value || !ethers.isAddress(value)) throw new Error(`${name} must be set to an address. Nothing was sent.`);
  return ethers.getAddress(value);
};

export type NextRun = { network: "asset-chain" | "enugu"; confirmation: string; input: Omit<NextSetInput, "deployer" | "decimals"> & { expectedDecimals: number | null } };

/** Reads and checks every input for the chain the run is on. Throws before anything is sent. */
export function readNextRun(chainId: bigint): NextRun {
  const mainnet = chainId === MAINNET_CHAIN_ID;
  const enugu = chainId === ENUGU_CHAIN_ID;
  if (!mainnet && !enugu) throw new Error(`Refusing: chain ${chainId} is neither Asset Chain (42420) nor Enugu testnet (42421). BNB Chain and Base come later.`);
  const d = (value: string) => (enugu ? value : null);
  const owner = address("NEXT_OWNER_ADDRESS", d(ENUGU_REHEARSAL.owner));
  const validators = env("VERIFY_VALIDATOR_WALLETS").split(",").map((v) => v.trim()).filter(Boolean);
  // On Enugu, no validators given means "read the five from today's testnet Verify" (resolveEnuguFromChain).
  const readValidators = enugu && validators.length === 0;
  if (!readValidators && (validators.length !== 5 || validators.some((v) => !ethers.isAddress(v)))) throw new Error("VERIFY_VALIDATOR_WALLETS must hold five addresses. Nothing was sent.");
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
      treasury: mainnet ? MAINNET_TREASURY : address("NEXT_TREASURY_ADDRESS", ENUGU_REHEARSAL.treasury),
      validatorPool: mainnet ? MAINNET_VALIDATOR_POOL : address("NEXT_VALIDATOR_POOL_ADDRESS", ENUGU_REHEARSAL.validatorPool),
      bot: mainnet ? MAINNET_AUTOMATION_WALLET : address("NEXT_BOT_ADDRESS", rehearsalPlaceholder("bot")),
      // Empty on Enugu when unset: read from today's testnet Quick Rounds (resolveEnuguFromChain).
      quickRoundsOperator: mainnet ? MAINNET_QUICK_ROUNDS_OPERATOR : (env("NEXT_QUICK_ROUNDS_OPERATOR_ADDRESS") ? address("NEXT_QUICK_ROUNDS_OPERATOR_ADDRESS") : ""),
      potPoster: address("NEXT_POT_POSTER_ADDRESS", d(rehearsalPlaceholder("pot-poster"))),
      potGuardian: address("NEXT_POT_GUARDIAN_ADDRESS", d(rehearsalPlaceholder("pot-guardian"))),
      rulesSigner: address("AGENT_RULES_SIGNER_ADDRESS", d(rehearsalPlaceholder("rules-signer"))),
      tokenAddress: mainnet ? ethers.getAddress(MAINNET_USDT) : address("NEXT_TOKEN_ADDRESS", ENUGU_REHEARSAL.testUsdc),
      stablecoinKind: mainnet ? STABLECOIN_USDT : STABLECOIN_USDC,
      validators: validators.map((v) => ethers.getAddress(v)),
      quickRoundsAssets: assets,
      values: NEXT_SET_VALUES,
      expectedDecimals: mainnet ? ASSET_CHAIN_USDT_DECIMALS : null,
    },
  };
}

/**
 * Enugu only: fills the validators and the Quick Rounds operator left unset, from today's testnet Verify and Bitcoin
 * Quick Rounds. Read-only. Returns the run unchanged on Asset Chain.
 */
export async function resolveEnuguFromChain(run: NextRun): Promise<NextRun> {
  if (run.network !== "enugu") return run;
  const input = { ...run.input };
  if (input.validators.length === 0) {
    const verify = new ethers.Contract(ENUGU_REHEARSAL.verify, ["function getValidators() view returns (address[5])"], ethers.provider);
    input.validators = [...await verify.getValidators()].map((v: string) => ethers.getAddress(v));
  }
  if (!input.quickRoundsOperator) {
    const quick = new ethers.Contract(ENUGU_REHEARSAL.quickRoundsBtc, ["function operator() view returns (address)"], ethers.provider);
    input.quickRoundsOperator = ethers.getAddress(await quick.operator());
  }
  return { ...run, input };
}

/** The role fields an address file records, compared on Asset Chain (AUD-I14). */
export const RECORDED_ROLE_FIELDS = [
  "ownerWallet", "treasury", "validatorPool", "bot", "quickRoundsOperator", "potPoster", "potGuardian", "rulesSigner", "tokenAddress",
] as const;

/**
 * Pure (final report 1.2, AUD-I14): on Asset Chain, every role an address file records, and its deployer, must equal
 * the values pinned for the run (the asset-chain-next-deploy environment and mainnet-config.ts). Returns one line per
 * difference; an empty list means they agree. A field the file leaves out counts as a difference, so a trimmed or
 * edited file can't pass.
 */
export function recordedRoleDifferences(
  pinned: Pick<NextRun["input"], (typeof RECORDED_ROLE_FIELDS)[number] | "validators" | "stablecoinKind" | "quickRoundsAssets">,
  recorded: Record<string, unknown> | undefined, pinnedDeployer: string, recordedDeployer: string | undefined,
): string[] {
  const problems: string[] = [];
  const r = recorded ?? {};
  for (const field of RECORDED_ROLE_FIELDS) {
    const value = r[field];
    if (typeof value !== "string" || !same(value, pinned[field])) problems.push(`${field}: the file has ${String(value)}, the pinned value is ${pinned[field]}`);
  }
  const validators = Array.isArray(r.validators) ? (r.validators as string[]) : [];
  if (validators.length !== pinned.validators.length || pinned.validators.some((v, i) => !same(v, validators[i] ?? ""))) {
    problems.push("validators: the file's five differ from the pinned five, or are in another order");
  }
  if (Number(r.stablecoinKind) !== pinned.stablecoinKind) problems.push(`stablecoinKind: the file has ${String(r.stablecoinKind)}, the pinned value is ${pinned.stablecoinKind}`);
  const assets = Array.isArray(r.quickRoundsAssets) ? (r.quickRoundsAssets as string[]) : [];
  if (assets.join(",") !== pinned.quickRoundsAssets.join(",")) problems.push(`quickRoundsAssets: the file has ${assets.join(",") || "none"}, the pinned list is ${pinned.quickRoundsAssets.join(",")}`);
  if (!recordedDeployer || !same(recordedDeployer, pinnedDeployer)) problems.push(`deployer: the file has ${String(recordedDeployer)}, NEXT_DEPLOYER_ADDRESS is ${pinnedDeployer}`);
  return problems;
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
