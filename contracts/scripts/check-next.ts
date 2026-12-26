import "dotenv/config";
import { readFileSync } from "node:fs";
import { ethers } from "hardhat";
import { checkNextSet, type NextSetAddresses } from "./deployNextLib";
import { readNextRun, recordedRoleDifferences } from "./next-config";

/**
 * Read-only: runs every deployment check against a deployed next set. Sends nothing and needs no key.
 *   NEXT_SET_FILE=next-set-42420.json NEXT_OWNERSHIP_ACCEPTED=yes npx hardhat run scripts/check-next.ts --network assetchain
 * With NEXT_OWNERSHIP_ACCEPTED=yes it expects the timelock to own every contract with nothing pending; otherwise it
 * expects the deployer to own them with the timelock pending. The proposal escrow's admin is the timelock either way.
 * Quick Rounds are expected paused (AUD-D2) unless NEXT_QUICK_ROUNDS_PAUSED=no, once the owner has unpaused them.
 * NEXT_SET_JSON can hold the file's contents instead of NEXT_SET_FILE. Takes the same inputs as deploy-next.ts.
 * On Asset Chain the file's roles and deployer must equal the pinned values (asset-chain-next-deploy and
 * mainnet-config.ts), or the check stops before reading the chain (final report 1.2, AUD-I14).
 */
async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  const run = readNextRun(chainId);
  const file = process.env.NEXT_SET_FILE?.trim();
  const json = process.env.NEXT_SET_JSON?.trim();
  if (!file && !json) throw new Error("Set NEXT_SET_FILE to the file deploy-next.ts wrote, or NEXT_SET_JSON to its contents.");
  const saved = JSON.parse(json || readFileSync(file!, "utf8")) as NextSetAddresses & {
    chainId: number; decimals: number; deployer?: string; roles?: Partial<typeof run.input>;
  };
  if (BigInt(saved.chainId) !== chainId) throw new Error(`The address file is for chain ${saved.chainId}, not ${chainId}.`);
  const accepted = process.env.NEXT_OWNERSHIP_ACCEPTED?.trim() === "yes";
  // The deploy run records its deployer; an older file falls back to NEXT_DEPLOYER_ADDRESS.
  const deployer = (saved.deployer ?? process.env.NEXT_DEPLOYER_ADDRESS ?? "").trim();
  if (!deployer) throw new Error("The address file doesn't name the deployer. Set NEXT_DEPLOYER_ADDRESS.");
  // Asset Chain (AUD-I14): the file's roles must be the pinned ones, so an edited file can't make the check agree.
  if (run.network === "asset-chain") {
    const differences = recordedRoleDifferences(run.input, saved.roles as Record<string, unknown> | undefined,
      process.env.NEXT_DEPLOYER_ADDRESS?.trim() ?? "", saved.deployer);
    if (differences.length) throw new Error(`Stopped: the address file's roles differ from the pinned Asset Chain values:\n- ${differences.join("\n- ")}`);
  }
  // The roles the deploy run recorded win over the environment, so the check uses exactly what was deployed.
  await checkNextSet(saved, {
    ...run.input, ...(saved.roles ?? {}), decimals: saved.decimals, values: run.input.values as never,
    owner: accepted ? saved.timelock : deployer, pendingOwner: accepted ? null : saved.timelock,
    deployerAddress: deployer, escrowAdmin: saved.timelock, quickRoundsPaused: process.env.NEXT_QUICK_ROUNDS_PAUSED?.trim() !== "no",
  });
  console.log(`Every check passed on chain ${chainId}${accepted ? ", and the timelock owns every contract" : ""}.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
