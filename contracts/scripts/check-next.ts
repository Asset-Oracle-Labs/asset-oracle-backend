import "dotenv/config";
import { readFileSync } from "node:fs";
import { ethers } from "hardhat";
import { checkNextSet, type NextSetAddresses } from "./deployNextLib";
import { readNextRun, recordedRoleDifferences } from "./next-config";
import { escrowRoleHistoryProblems, type RoleEvent } from "./escrowRoleHistory";

/**
 * Read-only: runs every deployment check against a deployed next set. Sends nothing and needs no key.
 *   NEXT_SET_FILE=next-set-42420.json NEXT_OWNERSHIP_ACCEPTED=yes npx hardhat run scripts/check-next.ts --network assetchain
 * With NEXT_OWNERSHIP_ACCEPTED=yes it expects the timelock to own every contract with nothing pending; otherwise it
 * expects the deployer to own them with the timelock pending. The proposal escrow's admin is the timelock either way.
 * Quick Rounds are expected paused (AUD-D2) unless NEXT_QUICK_ROUNDS_PAUSED=no, once the owner has unpaused them.
 * NEXT_SET_JSON can hold the file's contents instead of NEXT_SET_FILE. Takes the same inputs as deploy-next.ts.
 * On Asset Chain the file's roles and deployer must equal the pinned values (asset-chain-next-deploy and
 * mainnet-config.ts), or the check stops before reading the chain (final report 1.2, AUD-I14).
 * It also replays the proposal fee escrow's whole role history from its creation block and prints it (AUD-I15).
 */

/** The first block where the contract has code: a binary search over getCode. */
async function creationBlock(address: string): Promise<number> {
  let low = 0;
  let high = await ethers.provider.getBlockNumber();
  if ((await ethers.provider.getCode(address, high)) === "0x") throw new Error(`No contract at ${address}.`);
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if ((await ethers.provider.getCode(address, mid)) === "0x") low = mid + 1; else high = mid;
  }
  return low;
}

async function escrowRoleEvents(address: string): Promise<RoleEvent[]> {
  const escrow: any = await ethers.getContractAt("ProposalFeeEscrowV2", address);
  const latest = await ethers.provider.getBlockNumber();
  // NEXT_ESCROW_FROM_BLOCK can name the start; otherwise find the creation block. A node that keeps no old state
  // can't answer the search, so the check then reads the last 200,000 blocks and says so.
  const given = process.env.NEXT_ESCROW_FROM_BLOCK?.trim();
  let from: number;
  if (given) from = Number(given);
  else {
    try { from = await creationBlock(address); } catch (error) {
      from = Math.max(0, latest - 200_000);
      console.log(`Could not find the escrow's creation block (${error instanceof Error ? error.message.slice(0, 120) : error}); reading from block ${from}.`);
    }
  }
  console.log(`Reading the escrow's role events from block ${from} to ${latest}.`);
  const step = 5_000;
  const events: RoleEvent[] = [];
  for (let start = from; start <= latest; start += step) {
    const end = Math.min(start + step - 1, latest);
    for (const name of ["RoleGranted", "RoleRevoked", "RoleAdminChanged"] as const) {
      for (const log of await escrow.queryFilter(escrow.filters[name](), start, end)) {
        events.push({ name, role: log.args[0], account: name === "RoleAdminChanged" ? undefined : log.args[1], block: log.blockNumber, tx: log.transactionHash, index: log.index } as RoleEvent & { index: number });
      }
    }
  }
  return events.sort((a: any, b: any) => a.block - b.block || a.index - b.index);
}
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
  // AUD-I15: the escrow's whole role history, printed, then compared with the plan.
  const escrow: any = await ethers.getContractAt("ProposalFeeEscrowV2", saved.proposalEscrow);
  const reviewerRole: string = await escrow.REVIEWER_ROLE();
  const events = await escrowRoleEvents(saved.proposalEscrow);
  console.log(`Proposal fee escrow role history (${events.length} events):`);
  for (const event of events) {
    const role = event.role.toLowerCase() === reviewerRole.toLowerCase() ? "REVIEWER" : /^0x0+$/.test(event.role) ? "ADMIN" : event.role;
    console.log(`  block ${event.block} ${event.name} ${role}${event.account ? ` ${event.account}` : ""} tx ${event.tx}`);
  }
  const reviewer = (saved.roles as { ownerWallet?: string } | undefined)?.ownerWallet ?? run.input.ownerWallet;
  const historyProblems = escrowRoleHistoryProblems(events, { deployer, timelock: saved.timelock, reviewer, reviewerRole });
  if (historyProblems.length) throw new Error(`Stopped: the escrow's role history differs from the deploy's plan:\n- ${historyProblems.join("\n- ")}`);
  console.log("The escrow's role history matches the deploy: the timelock alone is admin, the owner wallet alone is reviewer, and the deployer holds nothing.");
  console.log(`Every check passed on chain ${chainId}${accepted ? ", and the timelock owns every contract" : ""}.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
