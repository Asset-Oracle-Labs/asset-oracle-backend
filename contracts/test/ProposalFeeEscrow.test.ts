import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

describe("ProposalFeeEscrow", function () {
  async function deployFixture(decimals: number) {
    const [admin, reviewer, payer, other, treasury] = await ethers.getSigners();
    const Token = await ethers.getContractFactory("MockStablecoin");
    const token = await Token.deploy("Tether USD Test", "USDT", decimals);
    const Escrow = await ethers.getContractFactory("ProposalFeeEscrow");
    const escrow = await Escrow.deploy(admin.address, await token.getAddress(), treasury.address);
    const fee = 10n * 10n ** BigInt(decimals);
    await token.mint(payer.address, fee * 5n);
    await token.connect(payer).approve(await escrow.getAddress(), ethers.MaxUint256);
    await escrow.connect(admin).setReviewer(reviewer.address, true);
    return { admin, reviewer, payer, other, treasury, token, escrow, fee };
  }

  const proposalId = (value: string) => ethers.keccak256(ethers.toUtf8Bytes(value));

  for (const decimals of [6, 18, 0]) {
    it(`derives a 10-token fee from ${decimals} on-chain decimals`, async function () {
      const f = await deployFixture(decimals);
      expect(await f.escrow.tokenDecimals()).to.equal(BigInt(decimals));
      expect(await f.escrow.PROPOSAL_FEE()).to.equal(f.fee);
      expect(await f.escrow.usdc()).to.equal(await f.token.getAddress());
      expect(await f.escrow.token()).to.equal(await f.token.getAddress());
    });
  }

  it("keeps the 6-decimal fee identical to ManualProposalFeeEscrow (10,000,000)", async function () {
    const f = await deployFixture(6);
    expect(await f.escrow.PROPOSAL_FEE()).to.equal(10_000_000n);
  });

  it("escrows, releases and refunds the exact 18-decimal fee", async function () {
    const f = await deployFixture(18);
    const approved = proposalId("approved");
    await expect(f.escrow.connect(f.payer).submitProposalFee(approved))
      .to.emit(f.escrow, "ProposalFeeEscrowed").withArgs(approved, f.payer.address, f.fee);
    expect(await f.token.balanceOf(f.treasury.address)).to.equal(0n);
    await expect(f.escrow.connect(f.reviewer).approveAndRelease(approved))
      .to.emit(f.escrow, "ProposalFeeReleased")
      .withArgs(approved, f.payer.address, f.treasury.address, f.fee, f.reviewer.address);
    expect(await f.token.balanceOf(f.treasury.address)).to.equal(f.fee);

    const rejected = proposalId("rejected");
    await f.escrow.connect(f.payer).submitProposalFee(rejected);
    const before = await f.token.balanceOf(f.payer.address);
    await expect(f.escrow.connect(f.reviewer).rejectAndRefund(rejected))
      .to.emit(f.escrow, "ProposalFeeRefunded").withArgs(rejected, f.payer.address, f.fee, f.reviewer.address);
    expect(await f.token.balanceOf(f.payer.address)).to.equal(before + f.fee);
    expect(await f.token.balanceOf(await f.escrow.getAddress())).to.equal(0n);
  });

  it("rejects duplicate proposals, non-reviewers and repeated decisions", async function () {
    const f = await deployFixture(6);
    const id = proposalId("once");
    await f.escrow.connect(f.payer).submitProposalFee(id);
    await expect(f.escrow.connect(f.payer).submitProposalFee(id)).to.be.revertedWithCustomError(f.escrow, "ProposalAlreadyExists");
    await expect(f.escrow.connect(f.other).approveAndRelease(id)).to.be.revertedWithCustomError(f.escrow, "AccessControlUnauthorizedAccount");
    await f.escrow.connect(f.reviewer).approveAndRelease(id);
    await expect(f.escrow.connect(f.reviewer).rejectAndRefund(id)).to.be.revertedWithCustomError(f.escrow, "ProposalNotPending");
    await expect(f.escrow.connect(f.payer).submitProposalFee(ethers.ZeroHash)).to.be.revertedWithCustomError(f.escrow, "InvalidProposalId");
  });

  it("refuses tokens with no code, no decimals() or too many decimals", async function () {
    const [admin, , , , treasury] = await ethers.getSigners();
    const Escrow = await ethers.getContractFactory("ProposalFeeEscrow");
    await expect(Escrow.deploy(admin.address, admin.address, treasury.address)).to.be.revertedWithCustomError(Escrow, "InvalidToken");
    const Token = await ethers.getContractFactory("MockStablecoin");
    const tooMany = await Token.deploy("Weird", "W", 31);
    await expect(Escrow.deploy(admin.address, await tooMany.getAddress(), treasury.address)).to.be.revertedWithCustomError(Escrow, "InvalidToken");
    const noDecimals = await (await ethers.getContractFactory("ProposalFeeEscrow")).deploy(
      admin.address, await (await Token.deploy("Ok", "OK", 6)).getAddress(), treasury.address,
    );
    // A contract without decimals(): use the escrow itself as the "token".
    await expect(Escrow.deploy(admin.address, await noDecimals.getAddress(), treasury.address)).to.be.revertedWithCustomError(Escrow, "InvalidToken");
    await expect(Escrow.deploy(ethers.ZeroAddress, await noDecimals.getAddress(), treasury.address)).to.be.revertedWithCustomError(Escrow, "InvalidAddress");
  });

  it("lets the payer reclaim the fee only after 14 days without a decision", async function () {
    const f = await deployFixture(6);
    const id = proposalId("forgotten");
    await f.escrow.connect(f.payer).submitProposalFee(id);
    await expect(f.escrow.connect(f.payer).reclaimAfterTimeout(id)).to.be.revertedWithCustomError(f.escrow, "ReviewWindowActive");
    await time.increase(14 * 24 * 3600);
    await expect(f.escrow.connect(f.other).reclaimAfterTimeout(id)).to.be.revertedWithCustomError(f.escrow, "NotPayer");
    const before = await f.token.balanceOf(f.payer.address);
    await expect(f.escrow.connect(f.payer).reclaimAfterTimeout(id))
      .to.emit(f.escrow, "ProposalFeeReclaimed").withArgs(id, f.payer.address, f.fee);
    expect(await f.token.balanceOf(f.payer.address)).to.equal(before + f.fee);
    expect((await f.escrow.proposalPayments(id)).decision).to.equal(4n); // RECLAIMED
    await expect(f.escrow.connect(f.payer).reclaimAfterTimeout(id)).to.be.revertedWithCustomError(f.escrow, "ProposalNotPending");
    await expect(f.escrow.connect(f.reviewer).approveAndRelease(id)).to.be.revertedWithCustomError(f.escrow, "ProposalNotPending");
  });

  it("does not allow reclaiming a decided fee", async function () {
    const f = await deployFixture(6);
    const id = proposalId("decided");
    await f.escrow.connect(f.payer).submitProposalFee(id);
    await f.escrow.connect(f.reviewer).approveAndRelease(id);
    await time.increase(15 * 24 * 3600);
    await expect(f.escrow.connect(f.payer).reclaimAfterTimeout(id)).to.be.revertedWithCustomError(f.escrow, "ProposalNotPending");
  });
});
