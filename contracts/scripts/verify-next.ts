import "dotenv/config";
import { readFileSync } from "node:fs";
import { ethers, run } from "hardhat";
import type { NextSetAddresses } from "./deployNextLib";
import { NEXT_SET_VALUES } from "./deployNextLib";

/**
 * Publishes the source of a deployed next set on the chain's explorer (fix review 26 Dec 2026, deployment check 1:
 * "verify with the same settings"). Sends no transaction and needs no key; the explorer compiles the source with the
 * pinned build settings and matches it to the code on-chain. Once the timelock is verified, the owner's wallet can call
 * acceptOwnerships from the explorer's Write tab.
 *   NEXT_SET_JSON='{...}' npx hardhat run scripts/verify-next.ts --network enugu
 * Takes the NEXT_SET_JSON line the deploy printed (it records the deployer and every role).
 */
type Saved = NextSetAddresses & {
  chainId: number; decimals: number; deployer: string;
  roles: { ownerWallet: string; treasury: string; validatorPool: string; quickRoundsOperator: string; potPoster: string; potGuardian: string; rulesSigner: string; tokenAddress: string };
};

async function main() {
  const json = process.env.NEXT_SET_JSON?.trim() || (process.env.NEXT_SET_FILE ? readFileSync(process.env.NEXT_SET_FILE, "utf8") : "");
  if (!json) throw new Error("Set NEXT_SET_JSON to the line the deploy printed.");
  const s = JSON.parse(json) as Saved;
  const { chainId } = await ethers.provider.getNetwork();
  if (BigInt(s.chainId) !== chainId) throw new Error(`The address file is for chain ${s.chainId}, not ${chainId}.`);
  if (!s.deployer || !s.roles) throw new Error("This address file has no deployer or roles: it came from a deploy before 26 Dec 2026.");
  const r = s.roles;
  const ceiling = NEXT_SET_VALUES.allowanceCeiling * 10n ** BigInt(s.decimals);
  const list: [string, string, unknown[]][] = [
    ["AssetOracleOwnerTimelock", s.timelock, [r.ownerWallet, r.potGuardian]],
    ["AssetOracleRewardsPot", s.rewardsPot, [s.deployer, r.tokenAddress, r.treasury, r.potPoster, r.potGuardian]],
    ["AssetOracleVerifyV2", s.verify, [s.deployer]],
    ["AssetOracleMarketManagerV7", s.markets, [s.deployer, r.treasury, r.validatorPool, s.verify, s.rewardsPot]],
    ["AssetOraclePositionExchangeV2", s.exchange, [s.deployer, s.markets, r.tokenAddress, r.treasury]],
    ["AssetOracleParlayV2", s.parlay, [s.deployer, s.markets, r.tokenAddress]],
    ...Object.values(s.quickRounds).map((address): [string, string, unknown[]] => ["QuickRoundsV2", address, [s.deployer, r.tokenAddress, r.quickRoundsOperator, r.treasury]]),
    ["AssetOracleAgentAllowance", s.agentAllowance, [s.deployer, r.tokenAddress, s.markets, s.exchange, s.parlay, Object.values(s.quickRounds), r.rulesSigner, ceiling]],
    ["AssetOracleResults", s.results, [s.markets]],
    ["ProposalFeeEscrowV2", s.proposalEscrow, [s.deployer, r.tokenAddress, r.treasury]],
  ];
  const failed: string[] = [];
  for (const [name, address, constructorArguments] of list) {
    try {
      await run("verify:verify", { address, constructorArguments, contract: `contracts/${name}.sol:${name}` });
      console.log(`VERIFIED ${name} ${address}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/already verified/i.test(message)) { console.log(`ALREADY VERIFIED ${name} ${address}`); continue; }
      console.error(`NOT VERIFIED ${name} ${address}: ${message.split("\n")[0]}`);
      failed.push(name);
    }
  }
  console.log(`To take ownership: open the timelock ${s.timelock} on the explorer, Write contract, connect ${r.ownerWallet}, and call acceptOwnerships with:`);
  console.log(JSON.stringify([s.rewardsPot, s.verify, s.markets, s.exchange, s.parlay, ...Object.values(s.quickRounds), s.agentAllowance]));
  if (failed.length) throw new Error(`${failed.length} contract(s) not verified: ${failed.join(", ")}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
