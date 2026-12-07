// Asset Oracle Test USDC (tUSDC): free 100-a-day claim for testers, no owner, 6 decimals.
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

const USDC = (n: number) => ethers.parseUnits(String(n), 6);

async function fixture() {
  const [deployer, alice, bob] = await ethers.getSigners();
  const Token = await ethers.getContractFactory("TestUSDC");
  const token = await Token.deploy();
  return { deployer, alice, bob, token };
}

describe("TestUSDC", () => {
  it("is named Asset Oracle Test USDC (tUSDC) with 6 decimals and starts with no supply", async () => {
    const { token } = await fixture();
    expect(await token.name()).to.equal("Asset Oracle Test USDC");
    expect(await token.symbol()).to.equal("tUSDC");
    expect(await token.decimals()).to.equal(6);
    expect(await token.totalSupply()).to.equal(0n);
  });

  it("lets any wallet claim 100 tUSDC", async () => {
    const { token, alice } = await fixture();
    await expect(token.connect(alice).claim()).to.emit(token, "Claimed").withArgs(alice.address, USDC(100));
    expect(await token.balanceOf(alice.address)).to.equal(USDC(100));
  });

  it("allows one claim per wallet every 24 hours", async () => {
    const { token, alice, bob } = await fixture();
    await token.connect(alice).claim();
    const next = await token.nextClaimAt(alice.address);
    await expect(token.connect(alice).claim()).to.be.revertedWithCustomError(token, "ClaimTooSoon").withArgs(next);
    await token.connect(bob).claim();
    await time.increaseTo(next - 2n);
    await expect(token.connect(alice).claim()).to.be.revertedWithCustomError(token, "ClaimTooSoon");
    await time.increaseTo(next);
    await token.connect(alice).claim();
    expect(await token.balanceOf(alice.address)).to.equal(USDC(200));
  });

  it("reports when a wallet can claim next (0 = now)", async () => {
    const { token, alice } = await fixture();
    expect(await token.nextClaimAt(alice.address)).to.equal(0n);
    await token.connect(alice).claim();
    expect(await token.nextClaimAt(alice.address)).to.equal((await token.lastClaimAt(alice.address)) + 86_400n);
  });

  it("transfers and approvals work like a normal token", async () => {
    const { token, alice, bob } = await fixture();
    await token.connect(alice).claim();
    await token.connect(alice).transfer(bob.address, USDC(40));
    await token.connect(bob).approve(alice.address, USDC(10));
    await token.connect(alice).transferFrom(bob.address, alice.address, USDC(10));
    expect(await token.balanceOf(alice.address)).to.equal(USDC(70));
    expect(await token.balanceOf(bob.address)).to.equal(USDC(30));
  });

  it("works as the token of Quick Rounds", async () => {
    const { token, deployer, alice } = await fixture();
    const [, , , bot, treasury] = await ethers.getSigners();
    const Quick = await ethers.getContractFactory("QuickRounds");
    const quick = await Quick.deploy(deployer.address, await token.getAddress(), bot.address, treasury.address);
    expect(await quick.token()).to.equal(await token.getAddress());
    await token.connect(alice).claim();
    await token.connect(alice).approve(await quick.getAddress(), ethers.MaxUint256);
    expect(await token.allowance(alice.address, await quick.getAddress())).to.equal(ethers.MaxUint256);
  });
});
