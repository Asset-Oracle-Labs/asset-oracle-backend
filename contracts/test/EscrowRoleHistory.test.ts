import { expect } from "chai";
import { ethers } from "hardhat";
import { DEFAULT_ADMIN_ROLE, escrowRoleHistoryProblems, replayRoles, type RoleEvent } from "../scripts/escrowRoleHistory";

const A = { deployer: "0x1111111111111111111111111111111111111111", timelock: "0x2222222222222222222222222222222222222222", reviewer: "0x3333333333333333333333333333333333333333" };
const R = ethers.id("REVIEWER_ROLE");
const ev = (name: RoleEvent["name"], role: string, account: string | undefined, block: number): RoleEvent => ({ name, role, account, block, tx: `0x${block}` });
const planned: RoleEvent[] = [
  ev("RoleGranted", DEFAULT_ADMIN_ROLE, A.deployer, 1), ev("RoleGranted", R, A.deployer, 1), ev("RoleGranted", R, A.reviewer, 2),
  ev("RoleGranted", DEFAULT_ADMIN_ROLE, A.timelock, 3), ev("RoleRevoked", R, A.deployer, 4), ev("RoleRevoked", DEFAULT_ADMIN_ROLE, A.deployer, 5),
];
const expected = { ...A, reviewerRole: R };

describe("Escrow role history (AUD-I15)", function () {
  it("accepts the deploy's planned history and replays the holders", function () {
    expect(escrowRoleHistoryProblems(planned, expected)).to.deep.equal([]);
    expect([...replayRoles(planned).get(DEFAULT_ADMIN_ROLE)!]).to.deep.equal([A.timelock.toLowerCase()]);
  });
  it("flags a grant to anyone else, even if it was later revoked", function () {
    const other = "0x4444444444444444444444444444444444444444";
    const history = [...planned, ev("RoleGranted", R, other, 6), ev("RoleRevoked", R, other, 7)];
    expect(escrowRoleHistoryProblems(history, expected)).to.have.length(1);
  });
  it("flags a deployer that kept a role, a role-admin change, and an empty history", function () {
    expect(escrowRoleHistoryProblems(planned.slice(0, 5), expected).join(" ")).to.contain("admin role");
    expect(escrowRoleHistoryProblems([...planned, { name: "RoleAdminChanged", role: R, block: 8, tx: "0x8" }], expected)).to.have.length(1);
    expect(escrowRoleHistoryProblems([], expected)).to.have.length(1);
  });
  it("matches the events a real escrow emits for the deploy's steps", async function () {
    const [deployer, timelock, reviewer, treasury] = await ethers.getSigners();
    const token = await (await ethers.getContractFactory("MockStablecoin")).deploy("Tether USD", "USDT", 18);
    const escrow: any = await (await ethers.getContractFactory("ProposalFeeEscrowV2")).deploy(deployer.address, await token.getAddress(), treasury.address);
    await escrow.setReviewer(reviewer.address, true);
    await escrow.grantRole(DEFAULT_ADMIN_ROLE, timelock.address);
    await escrow.renounceRole(R, deployer.address);
    await escrow.renounceRole(DEFAULT_ADMIN_ROLE, deployer.address);
    const events: RoleEvent[] = [];
    for (const name of ["RoleGranted", "RoleRevoked", "RoleAdminChanged"] as const) {
      for (const log of await escrow.queryFilter(escrow.filters[name]())) events.push({ name, role: log.args[0], account: name === "RoleAdminChanged" ? undefined : log.args[1], block: log.blockNumber, tx: log.transactionHash, index: log.index } as RoleEvent);
    }
    events.sort((a: any, b: any) => a.block - b.block || a.index - b.index);
    expect(escrowRoleHistoryProblems(events, { deployer: deployer.address, timelock: timelock.address, reviewer: reviewer.address, reviewerRole: R })).to.deep.equal([]);
  });
});
