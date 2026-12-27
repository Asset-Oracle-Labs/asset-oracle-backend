/**
 * End-to-end check of the match card keeper against the real contracts on a local Hardhat node: a football card is
 * found, opened with all its questions, two players stake, the card closes and asks Verify, the result is read once,
 * validators vote with the suggestions, and the keeper takes the results, tallies and pays every slip.
 *
 *   (cd contracts && npx hardhat compile && npx hardhat node) &
 *   MATCH_CARDS_E2E_RPC_URL=http://127.0.0.1:8545 npx tsx --test src/services/matchCardKeeper.e2e.ts
 * Without MATCH_CARDS_E2E_RPC_URL it skips. The database and providers are replaced by an in-memory store.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createPublicClient, createWalletClient, http, parseUnits, type Abi, type Address, type Hex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";

const RPC = process.env.MATCH_CARDS_E2E_RPC_URL?.trim();
const ARTIFACTS = new URL("../../contracts/artifacts/contracts/", import.meta.url);
const MNEMONIC = "test test test test test test test test test test test junk";
const ROLES = { owner: 0, treasury: 1, pool: 2, ada: 3, bot: 4, bayo: 5, chi: 6, v1: 8, v2: 9, v3: 10, v4: 11, v5: 12 } as const;
type Role = keyof typeof ROLES;
const account = (role: Role) => mnemonicToAccount(MNEMONIC, { addressIndex: ROLES[role] });

function artifact(name: string): { abi: Abi; bytecode: Hex } {
  const json = JSON.parse(readFileSync(new URL(`${name}.sol/${name}.json`, ARTIFACTS), "utf8")) as { abi: Abi; bytecode: Hex };
  return { abi: json.abi, bytecode: json.bytecode };
}

test("the keeper runs a football card from listing to payout", { skip: !RPC && "set MATCH_CARDS_E2E_RPC_URL to a local Hardhat node", timeout: 300_000 }, async () => {
  process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
  process.env.NETWORK = "testnet";
  const chain = { ...hardhat, rpcUrls: { default: { http: [RPC!] } } };
  const publicClient = createPublicClient({ chain, transport: http(RPC) });
  const wallet = (role: Role) => createWalletClient({ account: account(role), chain, transport: http(RPC) });
  const addr = (role: Role) => account(role).address;
  const deploy = async (name: string, args: unknown[]): Promise<Address> => {
    const { abi, bytecode } = artifact(name);
    const receipt = await publicClient.waitForTransactionReceipt({ hash: await wallet("owner").deployContract({ abi, bytecode, args }) });
    return receipt.contractAddress!;
  };
  const send = async (role: Role, address: Address, name: string, functionName: string, args: unknown[]) => {
    const receipt = await publicClient.waitForTransactionReceipt({ hash: await wallet(role).writeContract({ address, abi: artifact(name).abi, functionName, args } as never) });
    assert.equal(receipt.status, "success", `${name}.${functionName}`);
  };
  const read = <T>(address: Address, name: string, functionName: string, args: unknown[]) =>
    publicClient.readContract({ address, abi: artifact(name).abi, functionName, args }) as Promise<T>;
  const travel = async (seconds: number) => {
    await publicClient.request({ method: "evm_increaseTime" as never, params: [seconds] as never });
    await publicClient.request({ method: "evm_mine" as never, params: [] as never });
  };
  const chainNowMs = async () => Number((await publicClient.getBlock()).timestamp) * 1000;

  const usdc = await deploy("MockStablecoin", ["Test USDC", "USDC", 18]);
  const verify = await deploy("AssetOracleVerify", [addr("owner")]);
  const cards = await deploy("AssetOracleMatchCards", [addr("owner"), verify, addr("treasury"), addr("pool"), 100, 1_000]);
  await send("owner", verify, "AssetOracleVerify", "configureValidators", [[addr("v1"), addr("v2"), addr("v3"), addr("v4"), addr("v5")]]);
  await send("owner", cards, "AssetOracleMatchCards", "configureToken", [usdc, true, 18, parseUnits("1", 18), parseUnits("10", 18)]);
  await send("owner", cards, "AssetOracleMatchCards", "setCardCreator", [addr("bot"), true]);

  const { runMatchCardKeeper } = await import("./matchCardKeeper.js");
  type Row = import("./matchCardStore.js").MatchCardRow;
  const rows: Row[] = [];
  const start = await chainNowMs();
  const proposal = {
    closesAt: new Date(start + 5 * 3_600_000).toISOString(),
    resolutionRule: { sourceId: "football-data", query: { matchId: 560708, homeTeam: "Fulham", awayTeam: "Brighton Hove", competition: "Premier League" } },
  };
  let factsReads = 0;
  const deps = {
    countLiveMatchCards: async () => rows.filter((r) => r.status === "PENDING" || r.status === "OPEN").length,
    lastMatchCardAddedAt: async () => (rows.length ? rows[rows.length - 1]!.created_at : null),
    upcomingCandidateGames: async () => [{ source: "football-data", matchId: "560708", proposal }],
    insertMatchCards: async (chainId: number, contract: string, list: readonly import("./matchCardStore.js").NewMatchCard[]) => {
      for (const card of list) rows.push({
        id: String(rows.length + 1), chain_id: chainId, contract, onchain_card_id: null, sport: card.sport, provider: card.provider, provider_match_id: card.providerMatchId,
        title: card.title, event: card.event, layout: card.layout, lock_time: card.lockTime, resolve_after: card.resolveAfter, status: "PENDING", questions_added: 0,
        verify_question_ids: null, facts: null, suggested: null, facts_attempts: 0, facts_checked_at: null, last_error: null, created_at: new Date(start), updated_at: new Date(start),
      });
      return list.length;
    },
    listMatchCards: async (_c: number, _a: string, statuses: readonly string[]) => rows.filter((r) => statuses.includes(r.status)).map((r) => ({ ...r })),
    updateMatchCard: async (id: string, patch: Partial<Row>) => { Object.assign(rows.find((r) => r.id === id)!, patch); },
    nbaCards: async () => [],
    cardedMatches: async () => new Set(rows.map((r) => `${r.provider}:${r.provider_match_id}`)),
    readCardFacts: async () => {
      factsReads++;
      return { ft: [2, 1], ht: [0, 1], extraTime: false, penalties: false };
    },
  };
  const bot = account("bot");
  const waitForReceipt = (hash: Hex) => publicClient.waitForTransactionReceipt({ hash });
  const keeper = async () => runMatchCardKeeper(
    { publicClient, walletClient: wallet("bot"), waitForReceipt, account: bot.address, token: usdc, chainId: hardhat.id } as never,
    { contract: cards, maxLive: 8, generateEveryMs: 6 * 3_600_000, minLeadMs: 3 * 3_600_000 },
    await chainNowMs(),
    deps as never,
  );

  // Run 0: Verify hasn't accepted the contract as a requester yet (on mainnet, the owner's 48-hour timelock step),
  // so the keeper opens nothing and sends nothing.
  const waiting = await keeper();
  assert.equal(waiting.waitingForVerify, true);
  assert.equal(rows.length, 0);
  await send("owner", verify, "AssetOracleVerify", "setRequester", [cards, true]);

  // Run 1: the card is found, opened and every question added.
  const first = await keeper();
  assert.deepEqual(first.errors, []);
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.status, "OPEN");
  assert.equal(row.questions_added, row.layout.questions.length);
  const cardId = BigInt(row.onchain_card_id!);
  const onchain = await read<{ questionCount: number; lockTime: bigint }>(cards, "AssetOracleMatchCards", "getCard", [cardId]);
  assert.equal(Number(onchain.questionCount), row.layout.questions.length);

  // Two players: Ada backs Fulham to win and GG (2 picks), Bayo backs the draw (1 pick).
  const answer = (rowKey: string, label: string) => row.layout.rows.find((r) => r.key === rowKey)!.answers.find((a) => a.label === label)!;
  const slip = (picks: Array<{ questionIndex: number; yes: boolean }>) => ({
    picked: picks.reduce((m, p) => m | (1n << BigInt(p.questionIndex)), 0n),
    yes: picks.reduce((m, p) => (p.yes ? m | (1n << BigInt(p.questionIndex)) : m), 0n),
  });
  const ada = slip([answer("win", "Fulham"), answer("gg", "GG")]);
  const bayo = slip([answer("win", "Draw")]);
  for (const [role, s] of [["ada", ada], ["bayo", bayo]] as const) {
    await send("owner", usdc, "MockStablecoin", "mint", [addr(role), parseUnits("1000", 18)]);
    await send(role, usdc, "MockStablecoin", "approve", [cards, parseUnits("1000", 18)]);
    await send(role, cards, "AssetOracleMatchCards", "placeSlip", [cardId, s.picked, s.yes, parseUnits("100", 18)]);
  }

  // Run 2 after lock: closes and asks Verify about the three picked questions.
  await travel(5 * 3600 + 60);
  const second = await keeper();
  assert.deepEqual(second.errors, []);
  assert.equal(row.status, "RESOLVING");
  assert.equal(Object.keys(row.verify_question_ids!).length, 3);

  // Run 3 after the game: the result is read once and gives suggestions.
  await travel(3 * 3600);
  await keeper();
  assert.equal(factsReads, 1);
  assert.ok(row.suggested);
  await keeper();
  assert.equal(factsReads, 1, "a read result is not read again");

  // Validators vote the suggestions; after the 4-hour window the keeper takes the results, tallies and pays.
  const ids = Object.entries(row.verify_question_ids!);
  const outcomes = ids.map(([index]) => ({ YES: 1, NO: 2, INVALID: 3 })[row.suggested![Number(index)]!]!);
  for (const v of ["v1", "v2", "v3"] as const) {
    await send(v, verify, "AssetOracleVerify", "voteMany", [ids.map(([, q]) => BigInt(q)), outcomes, ids.map(() => `0x${"11".repeat(32)}`)]);
  }
  await travel(4 * 3600 + 60);
  const before = await read<bigint>(usdc, "MockStablecoin", "balanceOf", [addr("ada")]);
  const last = await keeper();
  assert.deepEqual(last.errors, []);
  assert.equal(row.status, "DONE");
  const after = await read<bigint>(usdc, "MockStablecoin", "balanceOf", [addr("ada")]);
  // Ada wins: her 100 back plus the losing pot (Bayo's 100) less the 10% settlement fee.
  assert.equal(after - before, parseUnits("190", 18));
  const bayoSlip = await read<readonly unknown[]>(cards, "AssetOracleMatchCards", "slips", [2n]);
  assert.equal(Number(bayoSlip[3]), 2, "Bayo's slip lost");
});
