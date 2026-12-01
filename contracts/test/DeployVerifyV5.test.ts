// Runs the exact deploy and hand-over steps of scripts/deploy-verify-v5.ts on a local chain.
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { deployVerifyAndV5 } from "../scripts/deployVerifyV5Lib";

describe("deploy-verify-v5 (deploy and hand-over steps)", function () {
  it("deploys, wires, hands over, and the result works end to end", async function () {
    const [deployer, owner, treasury, pool, bot, alice, bob, v1, v2, v3, v4, v5] = await ethers.getSigners();
    const Token = await ethers.getContractFactory("MockStablecoin");
    const usdt = await Token.deploy("Tether USD", "USDT", 6);
    const validators = [v1, v2, v3, v4, v5].map((v) => v.address);

    const { verify, manager, managerAddress, verifyAddress } = await deployVerifyAndV5({
      deployer, owner: owner.address, treasury: treasury.address, validatorPool: pool.address, bot: bot.address,
      tokenAddress: await usdt.getAddress(), decimals: 6, stablecoinKind: 1, minimumPerSideWholeTokens: 5n, validators,
    });

    // Wiring.
    expect(await manager.verify()).to.equal(verifyAddress);
    expect(await verify.isRequester(managerAddress)).to.equal(true);
    expect([...(await verify.getValidators())]).to.deep.equal(validators);
    expect(await manager.validatorRosterConfigured()).to.equal(true);
    expect(await manager.minimumStake(1)).to.equal(2_000_000n);
    expect(await manager.disputeBond(1)).to.equal(5_000_000n);
    expect(await manager.minimumPerSide(1)).to.equal(5_000_000n);

    // Hand-over: the deployer holds nothing; the owner accepts both contracts.
    const roles = [ethers.ZeroHash, await manager.MARKET_CREATOR_ROLE(), await manager.AUTOMATED_MARKET_CREATOR_ROLE(), await manager.ORACLE_RESOLVER_ROLE()];
    for (const role of roles) expect(await manager.hasRole(role, deployer.address)).to.equal(false);
    expect(await manager.pendingOwner()).to.equal(owner.address);
    expect(await verify.pendingOwner()).to.equal(owner.address);
    await manager.connect(owner).acceptOwnership();
    await verify.connect(owner).acceptOwnership();
    expect(await manager.owner()).to.equal(owner.address);
    expect(await verify.owner()).to.equal(owner.address);
    await expect(verify.connect(deployer).setRequester(deployer.address, true)).to.be.revertedWithCustomError(verify, "OwnableUnauthorizedAccount");

    // The bot publishes; both sides stake; Verify decides; the market pays out.
    const closeTime = (await time.latest()) + 3600;
    await manager.connect(bot).createAutomatedMarket(1, "Will the test event happen?", "YES if the official source confirms the event by the deadline.",
      "https://official.example/result", closeTime, 3600);
    for (const [user, side] of [[alice, true], [bob, false]] as const) {
      await usdt.mint(user.address, 100_000_000n);
      await usdt.connect(user).approve(managerAddress, ethers.MaxUint256);
      await manager.connect(user).stake(1, side, 10_000_000n);
    }
    await time.increaseTo(closeTime);
    await manager.connect(bot).closeMarket(1);
    const qid = await manager.verifyQuestionId(1);
    for (const v of [v1, v2, v3]) await verify.connect(v).vote(qid, 1, ethers.id("evidence"));
    await time.increase(3600);
    await manager.connect(bot).finalizeMarket(1);
    const before = await usdt.balanceOf(alice.address);
    await manager.connect(alice).claim(1);
    // 10 v 10 USDT, YES won: the 10% fee is charged on the 10 USDT profit, so the winner gets 10 + 9.
    expect((await usdt.balanceOf(alice.address)) - before).to.equal(19_000_000n);
  });
});
