import { ethers } from "hardhat";
import type { Signer } from "ethers";

/**
 * The next contract set on one chain, in the order of the final review's deployment checklist (22 Dec 2026, section 7):
 *
 *   0. AssetOracleOwnerTimelock: admin the owner's secured wallet, canceller the second wallet (the pot guardian). It
 *      will own every contract, so owner changes wait 48 hours while pauses and cancels stay instant (AUD-M4).
 *   1. AssetOracleRewardsPot (the chain's settlement token)
 *   2. AssetOracleVerifyV2, then AssetOracleMarketManagerV7 (Verify, pot, treasury, validator pool)
 *   3. AssetOraclePositionExchangeV2, AssetOracleParlayV2 and one QuickRoundsV2 per asset
 *   4. AssetOracleAgentAllowance (token and every target on the same chain)
 *   5. setAgentGateway on Markets, the exchange, parlays and every Quick Rounds contract, each read back (AUD-M3)
 *   6. setRequester(Markets) on Verify, configureValidators once, configureStablecoin with the one token only (AUD-L8)
 *   7. AssetOracleResults against Markets V7, and ProposalFeeEscrowV2 (the same token and treasury; the owner's wallet
 *      reviews proposals, as on the live escrow) (fix review AUD-D1)
 *   8. every value from the review's table, every Quick Rounds contract paused until AUD-M5 is fixed or accepted (fix
 *      review AUD-D2), then `checkNextSet` (every check as an assertion), and only then the two-step ownership offers
 *      to the timelock. The escrow uses roles, not Ownable2Step: its admin role goes to the timelock and the deployer
 *      gives up both of its roles in the same step.
 *
 * Fresh deploys only: a run that stops part way leaves its contracts owned by the deployer and unused; start again.
 * Nothing here signs for the owner: the owner's wallet calls the timelock's `acceptOwnerships` with every address, then
 * `checkNextSet` is run again to confirm.
 */

export type NextSetInput = {
  deployer: Signer & { address: string };
  /** The owner's secured wallet: the timelock's admin, which schedules changes and makes the instant calls. */
  ownerWallet: string;
  treasury: string;
  validatorPool: string;
  /** The bot wallet: market creator and automated market creator. */
  bot: string;
  /** Records Quick Rounds prices. */
  quickRoundsOperator: string;
  /** Posts each week's rewards root. Never the bot wallet (AUD-M7). */
  potPoster: string;
  /** A second, separate secured wallet: cancels a pot week in its first 24 hours, freezes a wallet, and cancels a
   *  scheduled owner change on the timelock. Held away from Render (AUD-M7). */
  potGuardian: string;
  /** The rules service's countersigning address for agent allowances. */
  rulesSigner: string;
  tokenAddress: string;
  decimals: number;
  /** Markets' Stablecoin enum: USDC = 0, USDT = 1, CNGN = 2. */
  stablecoinKind: number;
  /** Five fresh validator wallets, in seat order. */
  validators: string[];
  /** One label per Quick Rounds contract, such as ["BTC", "ETH"]. */
  quickRoundsAssets: string[];
  values?: Partial<NextSetValues>;
  log?: (line: string) => void;
};

/** In whole tokens or basis points; the review's table (Asset Oracle's reply of 22 Dec 2026). */
export type NextSetValues = {
  minimumStake: bigint; minimumPerSide: bigint; disputeBond: bigint; allowanceCeiling: bigint;
  quickRoundsMin: bigint; quickRoundsMax: bigint;
  quickRoundsFeeBps: bigint; settlementFeeBps: bigint; tradingFeeBps: bigint; exchangeFeeBps: bigint;
};

export const NEXT_SET_VALUES: NextSetValues = {
  minimumStake: 2n, minimumPerSide: 5n, disputeBond: 5n, allowanceCeiling: 10_000n,
  quickRoundsMin: 1n, quickRoundsMax: 100n,
  quickRoundsFeeBps: 1_000n, settlementFeeBps: 500n, tradingFeeBps: 200n, exchangeFeeBps: 100n,
};

export type NextSetAddresses = {
  timelock: string; rewardsPot: string; verify: string; markets: string; exchange: string; parlay: string;
  quickRounds: Record<string, string>; agentAllowance: string; results: string; proposalEscrow: string;
};

/** Proposal fee in whole tokens, as fixed in ProposalFeeEscrowV2. */
export const PROPOSAL_FEE_WHOLE_TOKENS = 10n;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Pure: every role address must be set and different, and the pot poster must not be the bot (AUD-M7). */
export function nextSetRoleProblems(input: Pick<NextSetInput, "ownerWallet" | "treasury" | "validatorPool" | "bot" | "quickRoundsOperator"
  | "potPoster" | "potGuardian" | "rulesSigner" | "validators" | "quickRoundsAssets"> & { deployer: string }): string[] {
  const problems: string[] = [];
  const roles: [string, string][] = [
    ["owner wallet", input.ownerWallet], ["deployer", input.deployer], ["treasury", input.treasury], ["validator reward pool", input.validatorPool],
    ["bot", input.bot], ["Quick Rounds operator", input.quickRoundsOperator], ["pot poster", input.potPoster],
    ["pot guardian", input.potGuardian], ["rules signer", input.rulesSigner],
    ...input.validators.map((v, i): [string, string] => [`validator ${i + 1}`, v]),
  ];
  for (const [name, address] of roles) {
    if (!ethers.isAddress(address) || /^0x0{40}$/i.test(address)) problems.push(`${name} is not a valid address`);
  }
  if (input.validators.length !== 5) problems.push("exactly five validators are needed");
  const seen = new Map<string, string>();
  for (const [name, address] of roles) {
    const key = address.toLowerCase();
    // The treasury and the validator pool may be the same MPCVault wallet; no other pair may share.
    const earlier = seen.get(key);
    if (earlier && !(new Set([earlier, name]).has("treasury") && new Set([earlier, name]).has("validator reward pool"))) {
      problems.push(`${name} is the same address as ${earlier}`);
    }
    if (!earlier) seen.set(key, name);
  }
  if (input.quickRoundsAssets.length === 0) problems.push("at least one Quick Rounds asset is needed");
  if (new Set(input.quickRoundsAssets.map((a) => a.toUpperCase())).size !== input.quickRoundsAssets.length) problems.push("Quick Rounds assets repeat");
  if (input.quickRoundsAssets.length > 16) problems.push("the Agent Allowance serves at most 16 Quick Rounds contracts");
  return problems;
}

export async function deployNextSet(input: NextSetInput): Promise<NextSetAddresses> {
  const log = input.log ?? console.log;
  const values = { ...NEXT_SET_VALUES, ...input.values };
  const signer = new ethers.NonceManager(input.deployer);
  const deployer = await signer.getAddress();
  const problems = nextSetRoleProblems({ ...input, deployer });
  if (problems.length) throw new Error(`Refusing deployment: ${problems.join("; ")}. Nothing was sent.`);
  const wait = async (tx: Promise<any>) => (await tx).wait();
  const deploy = async (name: string, args: unknown[], label = name) => {
    const contract: any = await (await ethers.getContractFactory(name, signer)).deploy(...args);
    await contract.waitForDeployment();
    const address = await contract.getAddress();
    log(`CHECKPOINT ${label}=${address}`);
    return { contract, address };
  };
  const unit = 10n ** BigInt(input.decimals);

  // 0. The 48-hour timelock that will own the set.
  const timelock = await deploy("AssetOracleOwnerTimelock", [input.ownerWallet, input.potGuardian], "OwnerTimelock");
  // 1. Rewards pot.
  const pot = await deploy("AssetOracleRewardsPot", [deployer, input.tokenAddress, input.treasury, input.potPoster, input.potGuardian], "RewardsPot");
  // 2. Verify V2, then Markets V7. The pot address is fixed in Markets and announced by RewardsPotSet.
  const verify = await deploy("AssetOracleVerifyV2", [deployer], "VerifyV2");
  const markets = await deploy("AssetOracleMarketManagerV7", [deployer, input.treasury, input.validatorPool, verify.address, pot.address], "MarketsV7");
  const potEvent = (await markets.contract.deploymentTransaction()!.wait())!.logs
    .map((entry: any) => { try { return markets.contract.interface.parseLog(entry); } catch { return null; } })
    .find((parsed: any) => parsed?.name === "RewardsPotSet");
  if (!potEvent || !same(potEvent.args[0], pot.address)) throw new Error("Stopped: Markets V7 did not announce the rewards pot it was given.");
  // 3. Exchange, parlays, Quick Rounds.
  const exchange = await deploy("AssetOraclePositionExchangeV2", [deployer, markets.address, input.tokenAddress, input.treasury], "ExchangeV2");
  const parlay = await deploy("AssetOracleParlayV2", [deployer, markets.address, input.tokenAddress], "ParlayV2");
  const quick: Record<string, any> = {};
  const quickAddresses: Record<string, string> = {};
  for (const asset of input.quickRoundsAssets) {
    const qr = await deploy("QuickRoundsV2", [deployer, input.tokenAddress, input.quickRoundsOperator, input.treasury], `QuickRoundsV2_${asset.toUpperCase()}`);
    quick[asset] = qr.contract;
    quickAddresses[asset] = qr.address;
  }
  // 4. Agent Allowance, with every target on this chain.
  const ceiling = values.allowanceCeiling * unit;
  const allowance = await deploy("AssetOracleAgentAllowance", [
    deployer, input.tokenAddress, markets.address, exchange.address, parlay.address, Object.values(quickAddresses), input.rulesSigner, ceiling,
  ], "AgentAllowance");
  // 5. The one-time agent gateway on every target, in this same run (AUD-M3), each read back at once.
  for (const [label, target] of [["Markets V7", markets.contract], ["Exchange V2", exchange.contract], ["Parlay V2", parlay.contract],
    ...Object.entries(quick).map(([asset, contract]) => [`Quick Rounds ${asset}`, contract])] as [string, any][]) {
    await wait(target.setAgentGateway(allowance.address));
    if (!same(await target.agentGateway(), allowance.address)) throw new Error(`Stopped: ${label}'s agent gateway did not read back as the Agent Allowance.`);
  }
  // 6. Verify wiring, validators and the one token.
  await wait(verify.contract.setRequester(markets.address, true));
  await wait(verify.contract.configureValidators(input.validators as unknown as [string, string, string, string, string]));
  await wait(markets.contract.configureStablecoin(input.stablecoinKind, input.tokenAddress, input.decimals));
  // 7. Results reader and the proposal fee escrow (AUD-D1). The deployer is its admin only until the hand-over below.
  const results = await deploy("AssetOracleResults", [markets.address], "Results");
  const escrow = await deploy("ProposalFeeEscrowV2", [deployer, input.tokenAddress, input.treasury], "ProposalFeeEscrowV2");
  await wait(escrow.contract.setReviewer(input.ownerWallet, true));
  // 8. Values and roles.
  await wait(markets.contract.setMinimumStake(input.stablecoinKind, values.minimumStake * unit));
  await wait(markets.contract.setMinimumPerSide(input.stablecoinKind, values.minimumPerSide * unit));
  await wait(markets.contract.setDisputeBond(input.stablecoinKind, values.disputeBond * unit));
  if ((await markets.contract.settlementFeeBps()) !== values.settlementFeeBps) await wait(markets.contract.setSettlementFeeBps(values.settlementFeeBps));
  if ((await exchange.contract.feeBps()) !== values.exchangeFeeBps) await wait(exchange.contract.setFee(values.exchangeFeeBps));
  for (const contract of Object.values(quick)) {
    await wait(contract.setStakeLimits(values.quickRoundsMin, values.quickRoundsMax));
    if ((await contract.feeBps()) !== values.quickRoundsFeeBps) await wait(contract.setFeeBps(values.quickRoundsFeeBps));
    // Paused until AUD-M5 is fixed or accepted in writing (fix review AUD-D2). The Agent Allowance's Quick Rounds list
    // is fixed now, so every asset is deployed and listed, and the owner unpauses each one later.
    if (!(await contract.paused())) await wait(contract.setPaused(true));
  }
  await wait(markets.contract.setMarketCreator(input.bot, true));
  await wait(markets.contract.setAutomatedMarketCreator(input.bot, true));

  const addresses: NextSetAddresses = {
    timelock: timelock.address, rewardsPot: pot.address, verify: verify.address, markets: markets.address, exchange: exchange.address, parlay: parlay.address,
    quickRounds: quickAddresses, agentAllowance: allowance.address, results: results.address, proposalEscrow: escrow.address,
  };
  // Every check passes before any ownership is offered.
  await checkNextSet(addresses, { ...input, values, owner: deployer, pendingOwner: null, deployerAddress: deployer, escrowAdmin: deployer, quickRoundsPaused: true });
  for (const [label, contract] of ownedContracts(addresses)) {
    const c: any = await ethers.getContractAt(contract, addressOf(addresses, label), signer);
    await wait(c.transferOwnership(timelock.address));
    if (!same(await c.pendingOwner(), timelock.address)) throw new Error(`Stopped: ${label}'s pending owner did not read back as the timelock.`);
  }
  // The escrow's admin role goes to the timelock, and the deployer gives up both its roles (AUD-D1).
  const adminRole = await escrow.contract.DEFAULT_ADMIN_ROLE();
  await wait(escrow.contract.grantRole(adminRole, timelock.address));
  if (!(await escrow.contract.hasRole(adminRole, timelock.address))) throw new Error("Stopped: the escrow's admin role did not read back for the timelock.");
  await wait(escrow.contract.renounceRole(await escrow.contract.REVIEWER_ROLE(), deployer));
  await wait(escrow.contract.renounceRole(adminRole, deployer));
  await checkNextSet(addresses, { ...input, values, owner: deployer, pendingOwner: timelock.address, deployerAddress: deployer, escrowAdmin: timelock.address, quickRoundsPaused: true });
  log("DEPLOYMENT CHECKS PASSED. Ownership is offered to the timelock. The owner's wallet calls acceptOwnerships on the timelock with:");
  log(JSON.stringify(acceptList(addresses)));
  return addresses;
}

/** The addresses the owner's wallet passes to the timelock's `acceptOwnerships`, in one call. */
export function acceptList(addresses: NextSetAddresses): string[] {
  return ownedContracts(addresses).map(([label]) => addressOf(addresses, label));
}

/** Every Ownable2Step contract in the set, by label, with its artifact name. */
export function ownedContracts(addresses: NextSetAddresses): [string, string][] {
  return [
    ["RewardsPot", "AssetOracleRewardsPot"], ["VerifyV2", "AssetOracleVerifyV2"], ["MarketsV7", "AssetOracleMarketManagerV7"],
    ["ExchangeV2", "AssetOraclePositionExchangeV2"], ["ParlayV2", "AssetOracleParlayV2"],
    ...Object.keys(addresses.quickRounds).map((asset): [string, string] => [`QuickRoundsV2_${asset}`, "QuickRoundsV2"]),
    ["AgentAllowance", "AssetOracleAgentAllowance"],
  ];
}

function addressOf(addresses: NextSetAddresses, label: string): string {
  if (label.startsWith("QuickRoundsV2_")) return addresses.quickRounds[label.slice("QuickRoundsV2_".length)];
  const map: Record<string, string> = {
    RewardsPot: addresses.rewardsPot, VerifyV2: addresses.verify, MarketsV7: addresses.markets, ExchangeV2: addresses.exchange,
    ParlayV2: addresses.parlay, AgentAllowance: addresses.agentAllowance,
  };
  return map[label];
}

export type NextSetExpectation = Omit<NextSetInput, "deployer" | "log" | "values"> & {
  values: NextSetValues;
  /** Who should own every contract now. */
  owner: string;
  /** Who should be the pending owner now (null: none). */
  pendingOwner: string | null;
  /** The deployer's address, which must hold no escrow role once the escrow is handed over. */
  deployerAddress: string;
  /** Who should hold the escrow's admin role now: the deployer before the hand-over, the timelock after. */
  escrowAdmin: string;
  /** Whether every Quick Rounds contract should be paused (true until AUD-M5 is fixed or accepted). */
  quickRoundsPaused: boolean;
};

/**
 * Read-only: every check from the review's checklist, as assertions. Throws with the full list of problems. Run by
 * the deploy before any ownership offer, after the offers, and again by `check-next.ts` once the owner has accepted.
 */
export async function checkNextSet(addresses: NextSetAddresses, expected: NextSetExpectation): Promise<void> {
  const problems: string[] = [];
  const check = (ok: boolean, problem: string) => { if (!ok) problems.push(problem); };
  const at = async (name: string, address: string): Promise<any> => {
    check((await ethers.provider.getCode(address)) !== "0x", `${name} has no code at ${address}`);
    return ethers.getContractAt(name, address);
  };
  const unit = 10n ** BigInt(expected.decimals);
  const v = expected.values;
  const pot = await at("AssetOracleRewardsPot", addresses.rewardsPot);
  const verify = await at("AssetOracleVerifyV2", addresses.verify);
  const markets = await at("AssetOracleMarketManagerV7", addresses.markets);
  const exchange = await at("AssetOraclePositionExchangeV2", addresses.exchange);
  const parlay = await at("AssetOracleParlayV2", addresses.parlay);
  const allowance = await at("AssetOracleAgentAllowance", addresses.agentAllowance);
  const results = await at("AssetOracleResults", addresses.results);
  if (!addresses.proposalEscrow) problems.push("the address file has no proposal fee escrow (deployed before AUD-D1)");
  const escrow = addresses.proposalEscrow ? await at("ProposalFeeEscrowV2", addresses.proposalEscrow) : null;
  const quick = Object.fromEntries(await Promise.all(Object.entries(addresses.quickRounds).map(async ([asset, address]) => [asset, await at("QuickRoundsV2", address)])));

  // Timelock (AUD-M4): the owner's wallet as admin, the second wallet as canceller, 48 hours.
  const timelock = await at("AssetOracleOwnerTimelock", addresses.timelock);
  check(same(await timelock.admin(), expected.ownerWallet), "the timelock's admin isn't the owner's wallet");
  check(same(await timelock.canceller(), expected.potGuardian), "the timelock's canceller isn't the second wallet");
  check((await timelock.DELAY()) === 48n * 3600n, "the timelock's delay isn't 48 hours");
  // Pot.
  check(same(await pot.token(), expected.tokenAddress), "the pot pays another token");
  check(same(await pot.treasury(), expected.treasury), "the pot's treasury is wrong");
  check(same(await pot.poster(), expected.potPoster), "the pot's poster is wrong");
  check(same(await pot.guardian(), expected.potGuardian), "the pot's guardian is wrong");
  check(!same(await pot.poster(), expected.bot), "the pot's poster is the bot wallet");
  check((await pot.pendingTreasury()) === ethers.ZeroAddress, "a treasury change is pending on the pot");
  // Verify.
  check(await verify.isRequester(addresses.markets), "Verify doesn't take requests from Markets V7");
  check(await verify.validatorRosterConfigured(), "Verify's validators aren't configured");
  const seats: string[] = [...await verify.getValidators()];
  check(seats.length === 5 && expected.validators.every((a, i) => same(seats[i], a)), "Verify's validators differ from the five given");
  // Markets.
  check(same(await markets.verify(), addresses.verify), "Markets V7 points at another Verify");
  check(same(await markets.treasury(), expected.treasury), "Markets V7's treasury is wrong");
  check(same(await markets.validatorRewardPool(), expected.validatorPool), "Markets V7's validator pool is wrong");
  const coin = await markets.stablecoins(expected.stablecoinKind);
  check(coin.enabled && same(coin.token, expected.tokenAddress) && Number(coin.decimals) === expected.decimals, "Markets V7's settlement token is wrong");
  for (const kind of [0, 1, 2].filter((k) => k !== expected.stablecoinKind)) {
    check(!(await markets.stablecoins(kind)).enabled, `Markets V7 has a second token enabled (kind ${kind})`);
  }
  check((await markets.minimumStake(expected.stablecoinKind)) === v.minimumStake * unit, "Markets V7's minimum stake is wrong");
  check((await markets.minimumPerSide(expected.stablecoinKind)) === v.minimumPerSide * unit, "Markets V7's minimum per side is wrong");
  check((await markets.disputeBond(expected.stablecoinKind)) === v.disputeBond * unit, "Markets V7's dispute bond is wrong");
  check((await markets.settlementFeeBps()) === v.settlementFeeBps, "Markets V7's settlement fee is wrong");
  check((await markets.tradingFeeBps()) === v.tradingFeeBps, "Markets V7's trading fee is wrong");
  check(await markets.hasRole(await markets.MARKET_CREATOR_ROLE(), expected.bot), "the bot isn't a market creator");
  check(await markets.hasRole(await markets.AUTOMATED_MARKET_CREATOR_ROLE(), expected.bot), "the bot isn't an automated market creator");
  check((await markets.marketCount()) === 0n, "Markets V7 already has markets");
  // Exchange, parlays, results.
  check(same(await exchange.manager(), addresses.markets) && same(await exchange.token(), expected.tokenAddress), "the exchange's wiring is wrong");
  check(same(await exchange.treasury(), expected.treasury), "the exchange's treasury is wrong");
  check((await exchange.feeBps()) === v.exchangeFeeBps, "the exchange fee is wrong");
  check(same(await parlay.manager(), addresses.markets) && same(await parlay.token(), expected.tokenAddress), "the parlay contract's wiring is wrong");
  check(same(await results.manager(), addresses.markets), "the results reader points at another Markets");
  // Quick Rounds.
  for (const [asset, contract] of Object.entries(quick) as [string, any][]) {
    check(same(await contract.token(), expected.tokenAddress), `Quick Rounds ${asset} uses another token`);
    check(same(await contract.operator(), expected.quickRoundsOperator), `Quick Rounds ${asset}'s operator is wrong`);
    check((await contract.pendingOperator()) === ethers.ZeroAddress, `Quick Rounds ${asset} has an operator change pending`);
    check(same(await contract.treasury(), expected.treasury), `Quick Rounds ${asset}'s treasury is wrong`);
    check((await contract.minStake()) === v.quickRoundsMin * unit && (await contract.maxStake()) === v.quickRoundsMax * unit, `Quick Rounds ${asset}'s stake limits are wrong`);
    check((await contract.feeBps()) === v.quickRoundsFeeBps, `Quick Rounds ${asset}'s fee is wrong`);
    check((await contract.paused()) === expected.quickRoundsPaused, `Quick Rounds ${asset} is ${expected.quickRoundsPaused ? "not paused" : "paused"}`);
  }
  // Proposal fee escrow V2 (AUD-D1): same token and treasury, 10 whole tokens, the owner's wallet reviews, and the
  // admin role is held only by the expected holder.
  if (escrow) {
    check(same(await escrow.usdc(), expected.tokenAddress), "the proposal escrow uses another token");
    check(same(await escrow.treasury(), expected.treasury), "the proposal escrow's treasury is wrong");
    check((await escrow.PROPOSAL_FEE()) === PROPOSAL_FEE_WHOLE_TOKENS * unit, "the proposal fee isn't 10 tokens");
    const adminRole = await escrow.DEFAULT_ADMIN_ROLE();
    const reviewerRole = await escrow.REVIEWER_ROLE();
    check(await escrow.hasRole(reviewerRole, expected.ownerWallet), "the owner's wallet isn't a proposal reviewer");
    check(await escrow.hasRole(adminRole, expected.escrowAdmin), `the proposal escrow's admin isn't ${expected.escrowAdmin}`);
    for (const [name, holder] of [["deployer", expected.deployerAddress], ["timelock", addresses.timelock], ["owner's wallet", expected.ownerWallet]] as [string, string][]) {
      if (!same(holder, expected.escrowAdmin)) check(!(await escrow.hasRole(adminRole, holder)), `the ${name} holds the proposal escrow's admin role`);
    }
    if (!same(expected.deployerAddress, expected.escrowAdmin)) {
      check(!(await escrow.hasRole(reviewerRole, expected.deployerAddress)), "the deployer is still a proposal reviewer");
    }
  }
  // Agent Allowance and the one-time gateways (AUD-M3).
  check(same(await allowance.token(), expected.tokenAddress), "the Agent Allowance uses another token");
  check(same(await allowance.markets(), addresses.markets) && same(await allowance.exchange(), addresses.exchange) && same(await allowance.parlay(), addresses.parlay),
    "the Agent Allowance's targets are wrong");
  const listed: string[] = [...await allowance.quickRoundsContracts()];
  check(listed.length === Object.keys(quick).length && Object.values(addresses.quickRounds).every((a) => listed.some((b) => same(a, b))), "the Agent Allowance's Quick Rounds list is wrong");
  check(same(await allowance.rulesSigner(), expected.rulesSigner), "the Agent Allowance's rules signer is wrong");
  check((await allowance.ceiling()) === v.allowanceCeiling * unit, "the Agent Allowance's daily ceiling is wrong");
  check(!(await allowance.paused()), "the Agent Allowance is paused");
  for (const [label, contract] of [["Markets V7", markets], ["Exchange V2", exchange], ["Parlay V2", parlay], ...Object.entries(quick).map(([a, c]) => [`Quick Rounds ${a}`, c])] as [string, any][]) {
    check(same(await contract.agentGateway(), addresses.agentAllowance), `${label}'s agent gateway isn't the Agent Allowance`);
  }
  // Ownership.
  for (const [label, name] of ownedContracts(addresses)) {
    const contract: any = await ethers.getContractAt(name, addressOf(addresses, label));
    check(same(await contract.owner(), expected.owner), `${label} is owned by ${await contract.owner()}, not ${expected.owner}`);
    const pending = await contract.pendingOwner();
    check(expected.pendingOwner ? same(pending, expected.pendingOwner) : pending === ethers.ZeroAddress, `${label}'s pending owner is ${pending}`);
  }
  if (problems.length) throw new Error(`Stopped: ${problems.length} check${problems.length > 1 ? "s" : ""} failed:\n- ${problems.join("\n- ")}`);
}
