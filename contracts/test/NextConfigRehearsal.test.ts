// Enugu rehearsal defaults (owner, 26 Dec 2026): with nothing set, the rehearsal uses today's testnet wallets and
// labelled placeholders; Asset Chain still needs every value and never takes a default.
import { expect } from "chai";
import { ethers } from "hardhat";
import { ENUGU_REHEARSAL, readNextRun, rehearsalPlaceholder } from "../scripts/next-config";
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
