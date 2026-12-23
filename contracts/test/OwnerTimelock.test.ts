// The owner timelock (AUD-M4, owner's yes of 23 Dec 2026): owner changes wait 48 hours and can be cancelled; pauses and
// the other emergency actions stay instant; the admin and canceller change only through the delay.
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { acceptList, deployNextSet } from "../scripts/deployNextLib";

const HOUR = 3600;

async function fixture() {
  const [deployer, owner, treasury, pool, bot, operator, poster, guardian, rules, v1, v2, v3, v4, v5, stranger] = await ethers.getSigners();
  const usdt = await (await ethers.getContractFactory("MockStablecoin")).deploy("Tether USD", "USDT", 18);
  const addresses = await deployNextSet({
    deployer, ownerWallet: owner.address, treasury: treasury.address, validatorPool: pool.address, bot: bot.address,
    quickRoundsOperator: operator.address, potPoster: poster.address, potGuardian: guardian.address, rulesSigner: rules.address,
    tokenAddress: await usdt.getAddress(), decimals: 18, stablecoinKind: 1, validators: [v1, v2, v3, v4, v5].map((v) => v.address),
    quickRoundsAssets: ["BTC"], log: () => undefined,
  });
  const timelock = await ethers.getContractAt("AssetOracleOwnerTimelock", addresses.timelock);
  await timelock.connect(owner).acceptOwnerships(acceptList(addresses));
  const markets = await ethers.getContractAt("AssetOracleMarketManagerV7", addresses.markets);
  const allowance = await ethers.getContractAt("AssetOracleAgentAllowance", addresses.agentAllowance);
  const exchange = await ethers.getContractAt("AssetOraclePositionExchangeV2", addresses.exchange);
  return { owner, guardian, stranger, timelock, markets, allowance, exchange, addresses };
}

describe("Owner timelock", function () {
  it("owns the whole set after one acceptOwnerships call", async function () {
    const f = await fixture();
    expect(await f.markets.owner()).to.equal(f.addresses.timelock);
    expect(await f.allowance.owner()).to.equal(f.addresses.timelock);
  });

  it("an owner change waits 48 hours, then the owner's wallet can carry it out", async function () {
    const f = await fixture();
    const data = f.exchange.interface.encodeFunctionData("setFee", [50]);
    const salt = ethers.ZeroHash;
    await expect(f.timelock.connect(f.owner).callNow(f.addresses.exchange, data)).to.be.revertedWithCustomError(f.timelock, "NotEmergency");
    await f.timelock.connect(f.owner).schedule(f.addresses.exchange, data, salt);
    await expect(f.timelock.connect(f.owner).execute(f.addresses.exchange, data, salt)).to.be.revertedWithCustomError(f.timelock, "NotReady");
    await time.increase(48 * HOUR - 10);
    await expect(f.timelock.connect(f.owner).execute(f.addresses.exchange, data, salt)).to.be.revertedWithCustomError(f.timelock, "NotReady");
    await time.increase(20);
    await expect(f.timelock.connect(f.stranger).execute(f.addresses.exchange, data, salt)).to.be.revertedWithCustomError(f.timelock, "NotAllowed");
    await f.timelock.connect(f.owner).execute(f.addresses.exchange, data, salt);
    expect(await f.exchange.feeBps()).to.equal(50n);
    // Done once: it can't be carried out again.
    await expect(f.timelock.connect(f.owner).execute(f.addresses.exchange, data, salt)).to.be.revertedWithCustomError(f.timelock, "NotReady");
  });

  it("the second wallet can cancel a scheduled change; a stranger can't schedule or cancel", async function () {
    const f = await fixture();
    const data = f.allowance.interface.encodeFunctionData("setRulesSigner", [f.stranger.address]);
    await expect(f.timelock.connect(f.stranger).schedule(f.addresses.agentAllowance, data, ethers.ZeroHash)).to.be.revertedWithCustomError(f.timelock, "NotAllowed");
    await f.timelock.connect(f.owner).schedule(f.addresses.agentAllowance, data, ethers.ZeroHash);
    const id = await f.timelock.operationId(f.addresses.agentAllowance, data, ethers.ZeroHash);
    await expect(f.timelock.connect(f.stranger).cancel(id)).to.be.revertedWithCustomError(f.timelock, "NotAllowed");
    await f.timelock.connect(f.guardian).cancel(id);
    await time.increase(48 * HOUR);
    await expect(f.timelock.connect(f.owner).execute(f.addresses.agentAllowance, data, ethers.ZeroHash)).to.be.revertedWithCustomError(f.timelock, "NotReady");
  });

  it("a scheduled change lapses 14 days after it became ready", async function () {
    const f = await fixture();
    const data = f.exchange.interface.encodeFunctionData("setFee", [50]);
    await f.timelock.connect(f.owner).schedule(f.addresses.exchange, data, ethers.ZeroHash);
    await time.increase(48 * HOUR + 14 * 24 * HOUR + 60);
    await expect(f.timelock.connect(f.owner).execute(f.addresses.exchange, data, ethers.ZeroHash)).to.be.revertedWithCustomError(f.timelock, "Expired");
  });

  it("pauses and the other emergency actions are instant; their look-alikes aren't", async function () {
    const f = await fixture();
    await f.timelock.connect(f.owner).callNow(f.addresses.markets, f.markets.interface.encodeFunctionData("setPaused", [true]));
    expect(await f.markets.paused()).to.equal(true);
    await f.timelock.connect(f.owner).callNow(f.addresses.markets, f.markets.interface.encodeFunctionData("setPaused", [false]));
    // Stopping every agent action and lowering the ceiling are instant; a new rules signer or a higher ceiling isn't.
    await f.timelock.connect(f.owner).callNow(f.addresses.agentAllowance, f.allowance.interface.encodeFunctionData("setCeiling", [1n]));
    expect(await f.allowance.ceiling()).to.equal(1n);
    await expect(f.timelock.connect(f.owner).callNow(f.addresses.agentAllowance, f.allowance.interface.encodeFunctionData("setCeiling", [2n])))
      .to.be.revertedWithCustomError(f.timelock, "NotEmergency");
    await expect(f.timelock.connect(f.owner).callNow(f.addresses.agentAllowance, f.allowance.interface.encodeFunctionData("setRulesSigner", [f.stranger.address])))
      .to.be.revertedWithCustomError(f.timelock, "NotEmergency");
    await f.timelock.connect(f.owner).callNow(f.addresses.agentAllowance, f.allowance.interface.encodeFunctionData("setRulesSigner", [ethers.ZeroAddress]));
    expect(await f.allowance.rulesSigner()).to.equal(ethers.ZeroAddress);
    // Only the owner's wallet makes instant calls.
    await expect(f.timelock.connect(f.guardian).callNow(f.addresses.markets, f.markets.interface.encodeFunctionData("setPaused", [true])))
      .to.be.revertedWithCustomError(f.timelock, "NotAllowed");
    // Ownership can't be handed away instantly.
    await expect(f.timelock.connect(f.owner).callNow(f.addresses.markets, f.markets.interface.encodeFunctionData("transferOwnership", [f.stranger.address])))
      .to.be.revertedWithCustomError(f.timelock, "NotEmergency");
  });

  it("the admin and canceller change only through the 48-hour delay", async function () {
    const f = await fixture();
    await expect(f.timelock.connect(f.owner).setAdmin(f.stranger.address)).to.be.revertedWithCustomError(f.timelock, "NotAllowed");
    const data = f.timelock.interface.encodeFunctionData("setAdmin", [f.stranger.address]);
    await f.timelock.connect(f.owner).schedule(f.addresses.timelock, data, ethers.ZeroHash);
    await time.increase(48 * HOUR);
    await f.timelock.connect(f.owner).execute(f.addresses.timelock, data, ethers.ZeroHash);
    expect(await f.timelock.admin()).to.equal(f.stranger.address);
  });
});
