// Enugu rehearsal defaults (owner, 26 Dec 2026): with nothing set, the rehearsal uses today's testnet wallets and
// labelled placeholders; Asset Chain still needs every value and never takes a default.
import { expect } from "chai";
import { ethers } from "hardhat";
import { ENUGU_REHEARSAL, NEXT_QUICK_ROUNDS_ASSETS, readNextRun, recordedRoleDifferences, rehearsalPlaceholder } from "../scripts/next-config";
import { nextSetRoleProblems } from "../scripts/deployNextLib";

const NAMES = ["NEXT_OWNER_ADDRESS", "NEXT_DEPLOYER_ADDRESS", "VERIFY_VALIDATOR_WALLETS", "NEXT_POT_POSTER_ADDRESS", "NEXT_POT_GUARDIAN_ADDRESS",
  "AGENT_RULES_SIGNER_ADDRESS", "QUICK_ROUNDS_ASSETS", "NEXT_TOKEN_ADDRESS", "NEXT_TREASURY_ADDRESS", "NEXT_VALIDATOR_POOL_ADDRESS",
  "NEXT_BOT_ADDRESS", "NEXT_QUICK_ROUNDS_OPERATOR_ADDRESS"];

describe("Next set config: Enugu rehearsal defaults", function () {
  let saved: Record<string, string | undefined>;
  beforeEach(() => { saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]])); for (const n of NAMES) delete process.env[n]; });
  afterEach(() => { for (const n of NAMES) { if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; } });

  it("fills every Enugu role with no variables set, leaving validators and operator to be read from the chain", function () {
    const run = readNextRun(42421n);
    expect(run.network).to.equal("enugu");
    expect(run.input.ownerWallet.toLowerCase()).to.equal(ENUGU_REHEARSAL.owner.toLowerCase());
    expect(run.input.tokenAddress).to.equal(ethers.getAddress(ENUGU_REHEARSAL.testUsdc));
    expect(run.input.potPoster).to.equal(rehearsalPlaceholder("pot-poster"));
    expect(run.input.validators).to.deep.equal([]);
    expect(run.input.quickRoundsOperator).to.equal("");
    // With five validators and an operator filled in, every role is valid and distinct.
    const filled = { ...run.input, validators: [1, 2, 3, 4, 5].map((i) => rehearsalPlaceholder(`validator-${i}`)), quickRoundsOperator: rehearsalPlaceholder("operator") };
    expect(nextSetRoleProblems({ ...filled, deployer: rehearsalPlaceholder("deployer") })).to.deep.equal([]);
  });

  it("a variable set on Enugu still wins over the default", function () {
    process.env.NEXT_POT_GUARDIAN_ADDRESS = "0x1111111111111111111111111111111111111111";
    expect(readNextRun(42421n).input.potGuardian).to.equal("0x1111111111111111111111111111111111111111");
  });

  it("Asset Chain takes no default", function () {
    expect(() => readNextRun(42420n)).to.throw(/NEXT_OWNER_ADDRESS must be set/);
  });
});

describe("Next set config: check-next compares the file's roles on Asset Chain (AUD-I14)", function () {
  const pinned = {
    ownerWallet: "0x1111111111111111111111111111111111111111", treasury: "0x2222222222222222222222222222222222222222",
    validatorPool: "0x3333333333333333333333333333333333333333", bot: "0x4444444444444444444444444444444444444444",
    quickRoundsOperator: "0x5555555555555555555555555555555555555555", potPoster: "0x6666666666666666666666666666666666666666",
    potGuardian: "0x7777777777777777777777777777777777777777", rulesSigner: "0x8888888888888888888888888888888888888888",
    tokenAddress: "0x9999999999999999999999999999999999999999", stablecoinKind: 1,
    validators: ["0xa1", "0xa2", "0xa3", "0xa4", "0xa5"].map((p) => p.padEnd(42, "0")),
    quickRoundsAssets: ["BTC", "ETH"],
  };
  const deployer = "0xdddddddddddddddddddddddddddddddddddddddd";

  it("agrees with a file that records the pinned roles, in any letter case", function () {
    const recorded = { ...pinned, ownerWallet: pinned.ownerWallet.toUpperCase().replace("0X", "0x") };
    expect(recordedRoleDifferences(pinned, recorded, deployer, deployer)).to.deep.equal([]);
  });

  it("stops on a changed role, a reordered validator, a missing field or another deployer", function () {
    expect(recordedRoleDifferences(pinned, { ...pinned, potGuardian: deployer }, deployer, deployer).join()).to.match(/potGuardian/);
    expect(recordedRoleDifferences(pinned, { ...pinned, validators: [...pinned.validators].reverse() }, deployer, deployer).join()).to.match(/validators/);
    const { rulesSigner: _drop, ...trimmed } = pinned;
    expect(recordedRoleDifferences(pinned, trimmed, deployer, deployer).join()).to.match(/rulesSigner/);
    expect(recordedRoleDifferences(pinned, pinned, deployer, pinned.bot).join()).to.match(/deployer/);
    expect(recordedRoleDifferences(pinned, undefined, deployer, undefined).length).to.be.greaterThan(5);
  });
});

describe("Next set config: Quick Rounds assets", function () {
  it("deploys all ten assets by default, Pi and RWA included, within the Agent Allowance's limit of 16", function () {
    expect([...NEXT_QUICK_ROUNDS_ASSETS]).to.deep.equal(["BTC", "ETH", "GOLD", "SOL", "BNB", "ZEC", "HYPE", "XRP", "PI", "RWA"]);
    expect(NEXT_QUICK_ROUNDS_ASSETS.length).to.be.at.most(16);
  });
});
