import "dotenv/config";
import { writeFileSync } from "node:fs";
import { ethers, network } from "hardhat";
import { deployNextSet } from "./deployNextLib";
import { rehearsalSelfAccept } from "./rehearsalAccept";
import { assertNextRunOnChain, readNextRun, resolveEnuguFromChain } from "./next-config";

/**
 * Deploys the next contract set on Asset Chain mainnet, or rehearses it on Enugu testnet (review section 7, item 7).
 *   npx hardhat run scripts/deploy-next.ts --network enugu       (NEXT_DEPLOY_CONFIRM=rehearse-next-set-on-enugu-42421)
 *   npx hardhat run scripts/deploy-next.ts --network assetchain  (NEXT_DEPLOY_CONFIRM=deploy-next-set-to-asset-chain-42420)
 * Every input is listed in next-config.ts. Writes the addresses to next-set-<chainId>.json for check-next.ts.
 * NEXT_REHEARSAL_SELF_ACCEPT=yes (Enugu only): a throwaway owner made in the run accepts ownership and the final check
 * runs at once (owner, 26 Dec 2026); see rehearsalAccept.ts.
 */
async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  const run = await resolveEnuguFromChain(readNextRun(chainId));
  if (process.env.NEXT_DEPLOY_CONFIRM?.trim() !== run.confirmation) {
    throw new Error(`Refusing: set NEXT_DEPLOY_CONFIRM=${run.confirmation} for this run only. Nothing was sent.`);
  }
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer key. Set DEPLOYER_PRIVATE_KEY. Nothing was sent.");
  const decimals = await assertNextRunOnChain(run, deployer.address);
  const selfAccept = process.env.NEXT_REHEARSAL_SELF_ACCEPT?.trim() === "yes";
  if (selfAccept && run.network !== "enugu") throw new Error("Refusing: NEXT_REHEARSAL_SELF_ACCEPT is for the Enugu rehearsal only. Nothing was sent.");
  // The throwaway owner's key lives only in this process and is never printed.
  const throwaway = selfAccept ? ethers.Wallet.createRandom().connect(ethers.provider) : null;
  if (throwaway) run.input.ownerWallet = throwaway.address;
  console.log(`Deploying the next set on ${run.network} (${network.name}, chain ${chainId}) from ${deployer.address}.`);
  console.log(`Timelock admin: ${run.input.ownerWallet}, canceller: ${run.input.potGuardian}. Quick Rounds: ${run.input.quickRoundsAssets.join(", ")}.`);
  console.log(`Roles: ${JSON.stringify({ ...run.input, values: undefined, expectedDecimals: undefined })}`);
  const addresses = await deployNextSet({ ...run.input, deployer, decimals });
  const file = `next-set-${chainId}.json`;
  // The roles the run used, so check-next.ts checks the same ones (on Enugu some come from defaults or the chain).
  const { values: _values, expectedDecimals: _expected, ...roles } = run.input;
  const saved = { chainId: Number(chainId), decimals, deployer: deployer.address, roles, ...addresses };
  writeFileSync(file, JSON.stringify(saved, null, 2));
  console.log(`Addresses written to ${file}:`);
  console.log(JSON.stringify(addresses, null, 2));
  console.log(`NEXT_SET_JSON=${JSON.stringify(saved)}`);
  if (throwaway) {
    const { values, ...rest } = run.input;
    await rehearsalSelfAccept(deployer, throwaway, addresses, { ...rest, values: values as never, decimals, deployerAddress: deployer.address, escrowAdmin: addresses.timelock, quickRoundsPaused: true });
    return;
  }
  console.log("NEXT: the owner's wallet calls acceptOwnerships on the timelock with the list above, then run scripts/check-next.ts with NEXT_SET_FILE (or NEXT_SET_JSON) and NEXT_OWNERSHIP_ACCEPTED=yes.");
  console.log("Every Quick Rounds contract is paused until AUD-M5 is fixed or accepted; the proposal escrow is ready, and the backend switches to it by hand.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
