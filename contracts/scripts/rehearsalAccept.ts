import { ethers } from "hardhat";
import type { Signer } from "ethers";
import { acceptList, checkNextSet, type NextSetAddresses, type NextSetExpectation } from "./deployNextLib";

/**
 * Enugu rehearsal only (owner, 26 Dec 2026): a throwaway owner wallet made inside the run accepts ownership for the
 * timelock, so the rehearsal reaches its last check without anyone's own wallet signing. The deployer sends it just
 * enough gas, it calls acceptOwnerships, and checkNextSet then runs with ownership accepted. Its key is never printed
 * or kept, so the rehearsal contracts end up owned by a key nobody holds, which is fine for testnet. Asset Chain
 * never uses this: there the owner's own wallet accepts.
 */
export async function rehearsalSelfAccept(
  deployer: Signer, throwawayOwner: Signer & { address: string }, addresses: NextSetAddresses,
  expected: Omit<NextSetExpectation, "owner" | "pendingOwner">, log: (line: string) => void = console.log,
): Promise<void> {
  const timelock: any = await ethers.getContractAt("AssetOracleOwnerTimelock", addresses.timelock, throwawayOwner);
  const list = acceptList(addresses);
  const gas = await timelock.acceptOwnerships.estimateGas(list, { from: throwawayOwner.address }).catch(() => 3_000_000n);
  const fee = await ethers.provider.getFeeData();
  const price = fee.maxFeePerGas ?? fee.gasPrice ?? 1_000_000_000n;
  const fund = (gas * price * 3n) / 2n;
  await (await deployer.sendTransaction({ to: throwawayOwner.address, value: fund })).wait();
  log(`Sent ${ethers.formatEther(fund)} of gas to the throwaway owner ${throwawayOwner.address}.`);
  await (await timelock.acceptOwnerships(list, { gasLimit: (gas * 6n) / 5n })).wait();
  log("The throwaway owner accepted ownership for the timelock.");
  await checkNextSet(addresses, { ...expected, owner: addresses.timelock, pendingOwner: null });
  log("REHEARSAL COMPLETE: the timelock owns every contract and every check passed with ownership accepted.");
}
