// The next contract set's deployment steps (scripts/deployNextLib.ts) on a local chain: the review's order, the one-time
// agent gateways set and read back in the same run (AUD-M3), every check before any ownership offer, and the hand-over
// to the new owner (the owner's own wallet). The pot poster can't be the bot wallet (AUD-M7). Fix review of 26 Dec 2026:
// Quick Rounds start paused (AUD-D2), and Proposal fee escrow V2 is deployed and handed to the timelock (AUD-D1).
import { expect } from "chai";
import { ethers } from "hardhat";
import { NEXT_SET_VALUES, acceptList, checkNextSet, deployNextSet, nextSetRoleProblems } from "../scripts/deployNextLib";
import { rehearsalSelfAccept } from "../scripts/rehearsalAccept";

async function setup(decimals: number) {
  const s = await ethers.getSigners();
  const [deployer, owner, treasury, pool, bot, operator, poster, guardian, rules, v1, v2, v3, v4, v5] = s;
  const usdt = await (await ethers.getContractFactory("MockStablecoin")).deploy("Tether USD", "USDT", decimals);
  const input = {
    deployer, ownerWallet: owner.address, treasury: treasury.address, validatorPool: pool.address, bot: bot.address,
    quickRoundsOperator: operator.address, potPoster: poster.address, potGuardian: guardian.address, rulesSigner: rules.address,
    tokenAddress: await usdt.getAddress(), decimals, stablecoinKind: 1, validators: [v1, v2, v3, v4, v5].map((v) => v.address),
    quickRoundsAssets: ["BTC", "ETH", "GOLD"], log: () => undefined,
  };
  return { s, owner, bot, usdt, input };
}

/** What check-next expects after the run: the deployer owns the set with the timelock pending, the timelock holds the escrow. */
function after(input: Awaited<ReturnType<typeof setup>>["input"], addresses: { timelock: string }, over: Record<string, unknown>) {
  return {
    ...input, values: NEXT_SET_VALUES, owner: input.deployer.address, pendingOwner: addresses.timelock as string | null,
    deployerAddress: input.deployer.address, escrowAdmin: addresses.timelock, quickRoundsPaused: true, ...over,
  } as Parameters<typeof checkNextSet>[1];
}

describe("Next contract set deploy steps", function () {
  for (const decimals of [18, 6]) {
    it(`deploys and wires the whole set, checks it, then offers it to the new owner (${decimals} decimals)`, async function () {
      const { owner, input } = await setup(decimals);
      const addresses = await deployNextSet(input);
      const unit = 10n ** BigInt(decimals);
      const markets = await ethers.getContractAt("AssetOracleMarketManagerV7", addresses.markets);
      const allowance = await ethers.getContractAt("AssetOracleAgentAllowance", addresses.agentAllowance);
      expect(await markets.agentGateway()).to.equal(addresses.agentAllowance);
      expect(await markets.minimumStake(1)).to.equal(2n * unit);
      expect(await allowance.ceiling()).to.equal(10_000n * unit);
      expect(Object.keys(addresses.quickRounds)).to.deep.equal(["BTC", "ETH", "GOLD"]);
      // Quick Rounds are listed on the Agent Allowance but paused until AUD-M5 is settled (AUD-D2).
      for (const address of Object.values(addresses.quickRounds)) expect(await (await ethers.getContractAt("QuickRoundsV2", address)).paused()).to.equal(true);
      // The proposal escrow: 10 tokens, the owner's wallet reviews, the timelock is its only admin, the deployer has no role.
      const escrow = await ethers.getContractAt("ProposalFeeEscrowV2", addresses.proposalEscrow);
      expect(await escrow.PROPOSAL_FEE()).to.equal(10n * unit);
      expect(await escrow.hasRole(await escrow.REVIEWER_ROLE(), owner.address)).to.equal(true);
      expect(await escrow.hasRole(await escrow.DEFAULT_ADMIN_ROLE(), addresses.timelock)).to.equal(true);
      expect(await escrow.hasRole(await escrow.DEFAULT_ADMIN_ROLE(), input.deployer.address)).to.equal(false);
      expect(await escrow.hasRole(await escrow.REVIEWER_ROLE(), input.deployer.address)).to.equal(false);
      // The owner's wallet takes over the whole set through the timelock in one call.
      const timelock = await ethers.getContractAt("AssetOracleOwnerTimelock", addresses.timelock);
      await timelock.connect(owner).acceptOwnerships(acceptList(addresses));
      await checkNextSet(addresses, after(input, addresses, { owner: addresses.timelock, pendingOwner: null }));
      // Markets V7 gives the new owner (the timelock) the creator roles and takes them from the deployer.
      expect(await markets.hasRole(await markets.MARKET_CREATOR_ROLE(), addresses.timelock)).to.equal(true);
      expect(await markets.hasRole(await markets.MARKET_CREATOR_ROLE(), input.deployer.address)).to.equal(false);
    });
  }

  it("the check finds a wrong value", async function () {
    const { input } = await setup(18);
    const addresses = await deployNextSet(input);
    await expect(checkNextSet(addresses, { ...after(input, addresses, {}), values: { ...NEXT_SET_VALUES, minimumStake: 3n } }))
      .to.be.rejectedWith(/minimum stake is wrong/);
  });

  it("the check finds an unpaused Quick Rounds contract and a deployer left with an escrow role", async function () {
    const { input } = await setup(18);
    const addresses = await deployNextSet(input);
    await checkNextSet(addresses, after(input, addresses, {}));
    // The deployer still owns the set until the owner accepts, so it can unpause one: the check must catch that.
    await (await ethers.getContractAt("QuickRoundsV2", addresses.quickRounds.BTC)).connect(input.deployer).setPaused(false);
    await expect(checkNextSet(addresses, after(input, addresses, {}))).to.be.rejectedWith(/Quick Rounds BTC is not paused/);
    await expect(checkNextSet(addresses, after(input, addresses, { escrowAdmin: input.deployer.address })))
      .to.be.rejectedWith(/escrow's admin isn't/);
  });

  it("refuses the bot wallet as the pot poster, a repeated role, or the wrong number of validators, before sending anything", async function () {
    const { bot, input } = await setup(18);
    const before = await ethers.provider.getTransactionCount(input.deployer.address);
    await expect(deployNextSet({ ...input, potPoster: bot.address })).to.be.rejectedWith(/pot poster is the same address as bot/);
    await expect(deployNextSet({ ...input, potGuardian: input.ownerWallet })).to.be.rejectedWith(/same address as owner wallet/);
    await expect(deployNextSet({ ...input, validators: input.validators.slice(0, 4) })).to.be.rejectedWith(/five validators/);
    expect(await ethers.provider.getTransactionCount(input.deployer.address)).to.equal(before);
    expect(nextSetRoleProblems({ ...input, deployer: input.deployer.address, validatorPool: input.treasury })).to.deep.equal([]);
  });
});

describe("Enugu rehearsal: a throwaway owner accepts", function () {
  it("funds a throwaway owner, accepts for the timelock, and passes the check with ownership accepted", async function () {
    const { input } = await setup(18);
    const throwaway = ethers.Wallet.createRandom().connect(ethers.provider);
    const addresses = await deployNextSet({ ...input, ownerWallet: throwaway.address });
    const lines: string[] = [];
    await rehearsalSelfAccept(input.deployer, throwaway, addresses, {
      ...input, ownerWallet: throwaway.address, values: NEXT_SET_VALUES, deployerAddress: input.deployer.address,
      escrowAdmin: addresses.timelock, quickRoundsPaused: true,
    }, (line) => lines.push(line));
    expect(lines.at(-1)).to.match(/REHEARSAL COMPLETE/);
    const markets = await ethers.getContractAt("AssetOracleMarketManagerV7", addresses.markets);
    expect(await markets.owner()).to.equal(addresses.timelock);
  });
});
