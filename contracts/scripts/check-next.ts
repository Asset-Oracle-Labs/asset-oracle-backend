import "dotenv/config";
import { readFileSync } from "node:fs";
import { ethers } from "hardhat";
import { checkNextSet, type NextSetAddresses } from "./deployNextLib";
import { readNextRun } from "./next-config";

/**
 * Read-only: runs every deployment check against a deployed next set. Sends nothing and needs no key.
 *   NEXT_SET_FILE=next-set-42420.json NEXT_OWNERSHIP_ACCEPTED=yes npx hardhat run scripts/check-next.ts --network assetchain
 * With NEXT_OWNERSHIP_ACCEPTED=yes it expects the timelock to own every contract with nothing pending; otherwise it
 * expects the deployer to own them with the timelock pending. Takes the same inputs as deploy-next.ts.
 */
async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  const run = readNextRun(chainId);
  const file = process.env.NEXT_SET_FILE?.trim();
  if (!file) throw new Error("Set NEXT_SET_FILE to the file deploy-next.ts wrote.");
  const saved = JSON.parse(readFileSync(file, "utf8")) as NextSetAddresses & { chainId: number; decimals: number };
  if (BigInt(saved.chainId) !== chainId) throw new Error(`${file} is for chain ${saved.chainId}, not ${chainId}.`);
  const accepted = process.env.NEXT_OWNERSHIP_ACCEPTED?.trim() === "yes";
  const deployer = process.env.NEXT_DEPLOYER_ADDRESS!.trim();
  await checkNextSet(saved, {
    ...run.input, decimals: saved.decimals, values: run.input.values as never,
    owner: accepted ? saved.timelock : deployer, pendingOwner: accepted ? null : saved.timelock,
  });
  console.log(`Every check passed on chain ${chainId}${accepted ? ", and the timelock owns every contract" : ""}.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
