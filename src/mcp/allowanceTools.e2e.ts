/**
 * End-to-end check of the agent allowance connector against the next contract set (final audit, AUD-M6): the real
 * prepare_agent_action and submit_agent_action tools prepare, sign and execute a STAKE and a PARLAY on Markets V7,
 * Parlay V2 and the Agent Allowance, running on a local Hardhat node.
 *
 * Run it with the contract checks workflow (agent-allowance-e2e.yml), or by hand:
 *   (cd contracts && npm ci && npx hardhat compile && npx hardhat node) &
 *   AGENT_E2E_RPC_URL=http://127.0.0.1:8545 npm run test:agent-e2e
 * Without AGENT_E2E_RPC_URL it skips, so it never needs a chain in the ordinary test run.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import { createPublicClient, createWalletClient, http, parseUnits, type Abi, type Address, type Hex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";

const RPC = process.env.AGENT_E2E_RPC_URL?.trim();
const ARTIFACTS = new URL("../../contracts/artifacts/contracts/", import.meta.url);
// Hardhat's public development accounts (never used outside a local node).
const MNEMONIC = "test test test test test test test test test test test junk";
const KEY_PATHS = { owner: 0, treasury: 1, pool: 2, alice: 3, bot: 4, rules: 5, relayer: 6, agent: 7, v1: 8, v2: 9, v3: 10, v4: 11, v5: 12 } as const;
type Role = keyof typeof KEY_PATHS;
const account = (role: Role) => mnemonicToAccount(MNEMONIC, { addressIndex: KEY_PATHS[role] });
const privateKey = (role: Role) => `0x${Buffer.from(account(role).getHdKey().privateKey!).toString("hex")}` as Hex;

function artifact(name: string): { abi: Abi; bytecode: Hex } {
  const json = JSON.parse(readFileSync(new URL(`${name}.sol/${name}.json`, ARTIFACTS), "utf8")) as { abi: Abi; bytecode: Hex };
  return { abi: json.abi, bytecode: json.bytecode };
}

test("agent STAKE and PARLAY are prepared, signed and executed on the next contract set", { skip: !RPC && "set AGENT_E2E_RPC_URL to a local Hardhat node" }, async () => {
  const chain = { ...hardhat, rpcUrls: { default: { http: [RPC!] } } };
  const publicClient = createPublicClient({ chain, transport: http(RPC) });
  const wallet = (role: Role) => createWalletClient({ account: account(role), chain, transport: http(RPC) });
  const addr = (role: Role) => account(role).address;

  const deploy = async (name: string, args: unknown[]): Promise<Address> => {
    const { abi, bytecode } = artifact(name);
    const hash = await wallet("owner").deployContract({ abi, bytecode, args });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    assert.ok(receipt.contractAddress, `${name} deployed`);
    return receipt.contractAddress;
  };
  const send = async (role: Role, address: Address, name: string, functionName: string, args: unknown[]) => {
    const hash = await wallet(role).writeContract({ address, abi: artifact(name).abi, functionName, args } as never);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success", `${name}.${functionName}`);
  };
  const read = <T>(address: Address, name: string, functionName: string, args: unknown[]) =>
    publicClient.readContract({ address, abi: artifact(name).abi, functionName, args }) as Promise<T>;

  // The next set, wired as the deployment script does (USDT with 6 decimals, as on Base).
  const usdt = await deploy("MockStablecoin", ["Tether USD", "USDT", 6]);
  const verify = await deploy("AssetOracleVerifyV2", [addr("owner")]);
  const pot = await deploy("AssetOracleRewardsPot", [addr("owner"), usdt, addr("treasury"), addr("bot"), addr("owner")]);
  const markets = await deploy("AssetOracleMarketManagerV7", [addr("owner"), addr("treasury"), addr("pool"), verify, pot]);
  await send("owner", markets, "AssetOracleMarketManagerV7", "configureStablecoin", [1, usdt, 6]);
  await send("owner", verify, "AssetOracleVerifyV2", "configureValidators", [[addr("v1"), addr("v2"), addr("v3"), addr("v4"), addr("v5")]]);
  await send("owner", verify, "AssetOracleVerifyV2", "setRequester", [markets, true]);
  const exchange = await deploy("AssetOraclePositionExchangeV2", [addr("owner"), markets, usdt, addr("treasury")]);
  const parlay = await deploy("AssetOracleParlayV2", [addr("owner"), markets, usdt]);
  const quick = await deploy("QuickRoundsV2", [addr("owner"), usdt, addr("bot"), addr("treasury")]);
  const gateway = await deploy("AssetOracleAgentAllowance", [addr("owner"), usdt, markets, exchange, parlay, [quick], addr("rules"), parseUnits("10000", 6)]);
  for (const [target, name] of [[markets, "AssetOracleMarketManagerV7"], [exchange, "AssetOraclePositionExchangeV2"],
    [parlay, "AssetOracleParlayV2"], [quick, "QuickRoundsV2"]] as const) {
    await send("owner", target, name, "setAgentGateway", [gateway]);
  }

  const now = Math.floor(Date.now() / 1000);
  const block = await publicClient.getBlock();
  const chainNow = Number(block.timestamp) > now ? Number(block.timestamp) : now;
  const DAY = 86_400;
  for (const close of [chainNow + 2 * DAY, chainNow + 3 * DAY]) {
    await send("owner", markets, "AssetOracleMarketManagerV7", "createAutomatedMarket",
      [1, "Will the test event happen?", "YES if the official source confirms it.", "https://official.example/result", BigInt(close), 3_600n]);
  }

  // The person: funds, one approval to the allowance contract, and an allowance for their agent key.
  await send("owner", usdt, "MockStablecoin", "mint", [addr("alice"), parseUnits("10000", 6)]);
  await send("alice", usdt, "MockStablecoin", "approve", [gateway, parseUnits("1000", 6)]);
  await send("alice", gateway, "AssetOracleAgentAllowance", "grant", [addr("agent"), {
    dailyBudget: parseUnits("500", 6), perAction: parseUnits("200", 6), perMarket: parseUnits("300", 6),
    actions: (1 << 0) | (1 << 7), maxActionsPerDay: 10, validUntil: BigInt(chainNow + 30 * DAY), minSellPriceBps: 5_000, maxBuyPriceBps: 9_500,
  }]);

  // The backend, configured for this chain only, before its modules load.
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  process.env.NETWORK = "mainnet";
  process.env.EVM_CHAINS_JSON = JSON.stringify([{
    key: "local-hardhat", chainId: hardhat.id, name: "Local Hardhat", environment: "mainnet", rpcUrls: [RPC],
    explorerUrl: "http://127.0.0.1", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, confirmations: 1,
    enabled: true, default: true,
    contracts: { marketManager: markets, verify, positionExchange: exchange, parlay, agentAllowance: gateway },
    tokens: { USDT: { address: usdt, decimals: 6 } },
  }]);
  process.env[`AGENT_RULES_SIGNER_PRIVATE_KEY_${hardhat.id}`] = privateKey("rules");
  process.env[`AGENT_RELAYER_PRIVATE_KEY_${hardhat.id}`] = privateKey("relayer");

  const { database } = await import("../config/database.js");
  const listed = (marketId: string) => ({
    id: `00000000-0000-4000-8000-00000000000${marketId}`, walletAddress: addr("owner"), question: "Will the test event happen?",
    description: "Test market.", category: "Digital Assets", closesAt: new Date((chainNow + 2 * DAY) * 1000), resolvesAt: new Date((chainNow + 4 * DAY) * 1000),
    resolutionRule: {}, status: "APPROVED", submittedAt: new Date(), onchain_market_id: marketId, onchain_manager_address: markets,
    onchain_chain_id: hardhat.id, visibility: "PUBLIC",
  });
  // Only the published-market lookup has rows; play settings, Telegram links and the rest read as empty.
  mock.method(database, "query", async (text: string, values?: unknown[]) => {
    if (/market_chain_publications cp/.test(String(text))) return { rows: [listed(String(values?.[2]))], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  const { ALLOWANCE_TOOLS } = await import("./allowanceTools.js");
  const tool = (name: string) => ALLOWANCE_TOOLS.find((item) => item.name === name)!;
  const context = { siteUrl: "https://assetoracleapp.xyz", rawTransactions: false, now: chainNow * 1000 };

  const runAction = async (args: Record<string, unknown>) => {
    const prepared = await tool("prepare_agent_action").run({ wallet: addr("alice"), agent: addr("agent"), chainId: hardhat.id, ...args }, context) as {
      intent: Record<string, unknown>; typedData: { domain: Record<string, unknown>; types: Record<string, unknown>; message: Record<string, unknown> };
    };
    const signature = await account("agent").signTypedData({ ...prepared.typedData, primaryType: "Intent" } as never);
    return { prepared, sent: await tool("submit_agent_action").run({ intent: prepared.intent, agentSignature: signature, chainId: hardhat.id }, context) as { done: boolean } };
  };
  const feeBps = await read<bigint>(markets, "AssetOracleMarketManagerV7", "tradingFeeBps", []);
  assert.equal(feeBps, 200n, "Markets V7 charges a 2% trading fee");

  // STAKE: 100 USDT on YES in market 1. maxSpend must cover the 2% fee read from the chain.
  const stake = await runAction({ action: "STAKE", marketId: "1", side: "YES", amount: "100" });
  assert.equal(stake.prepared.intent.maxSpend, parseUnits("102", 6).toString(), "maxSpend is the stake plus the on-chain 2% fee");
  assert.equal(stake.sent.done, true, "the STAKE executed on-chain");
  const [yes] = await read<readonly [bigint, bigint, boolean]>(markets, "AssetOracleMarketManagerV7", "positions", [1n, addr("alice")]);
  assert.equal(yes, parseUnits("100", 6), "the person, not the relayer, holds the YES position");

  // PARLAY: 50 USDT across markets 1 (YES) and 2 (NO).
  const before = await read<bigint>(usdt, "MockStablecoin", "balanceOf", [addr("alice")]);
  const combo = await runAction({ action: "PARLAY", picks: [{ marketId: "1", side: "YES" }, { marketId: "2", side: "NO" }], amount: "50" });
  assert.equal(combo.prepared.intent.maxSpend, parseUnits("51", 6).toString(), "maxSpend is the parlay stake plus the on-chain 2% fee");
  assert.equal(combo.sent.done, true, "the PARLAY executed on-chain");
  const after = await read<bigint>(usdt, "MockStablecoin", "balanceOf", [addr("alice")]);
  assert.equal(before - after, parseUnits("51", 6), "the person paid exactly the stake and fee for the parlay");

  // Neither contract keeps the person's money, and the allowance counted both actions.
  assert.equal(await read<bigint>(usdt, "MockStablecoin", "balanceOf", [gateway]), 0n, "the allowance contract holds no USDT");
  const view = await read<readonly unknown[]>(gateway, "AssetOracleAgentAllowance", "allowanceOf", [addr("alice"), addr("agent")]);
  assert.equal(view[3], parseUnits("153", 6), "today's spend is 102 + 51 USDT");
  mock.restoreAll();
});
