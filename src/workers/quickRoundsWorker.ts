import "dotenv/config";
import { createPublicClient, createWalletClient, defineChain, fallback, getAddress, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { EVM_CHAINS } from "../config/chainRegistry.js";
import { notifyOnce } from "../services/telegramNotifier.js";
import { dueBoundaries, guardReference, jumpConfirmed, MAX_MOVE_BPS, priceJumpTooLarge, referenceIsOlder, configuredQuickAssets, quickRoundsOnOtherChains, QUICK_ASSETS, readMedianQuickPrice, readQuickPrice, recordInBatchOrSingly, ROUND_SECONDS, sourceName, usesOtherExchanges, type QuickAsset, type QuickPrice } from "../services/quickRoundsPrice.js";
import { adminCard } from "../services/adminMessages.js";
import { checkRecordedPrices, rememberOwnPrices, saveFastTiming, sendWithoutSavedNote, warmUpPriceWatch } from "../services/quickRoundsPriceWatch.js";
import { FAST_MIN_SECONDS, fastBoundaries, FAST_RETRY_MS, FAST_WINDOW_SECONDS, NotFinalYet, priceGasLimit, readFastQuickPrice } from "../services/quickRoundsFastPrice.js";

/**
 * Quick Rounds bot (5-minute up/down on Bitcoin, Ethereum, gold, Solana and BNB: one contract per asset, one operator
 * wallet for all of them). Each run records the price for every 5-minute boundary that is at
 * least 90 seconds old and still inside the contract's 30-minute window, in one transaction. Missed boundaries
 * (after a restart) are caught up the same way; a boundary that can't be priced in time is refunded by the contract.
 * It uses its own operator wallet, so it never competes with the Markets bot for transaction order.
 * Exits at once unless QUICK_ROUNDS_OPERATOR_PRIVATE_KEY and at least one asset's address are set
 * (QUICK_ROUNDS_ADDRESS for Bitcoin; QUICK_ROUNDS_ETH_ADDRESS, QUICK_ROUNDS_GOLD_ADDRESS, QUICK_ROUNDS_SOL_ADDRESS, QUICK_ROUNDS_BNB_ADDRESS).
 *
 * Settled within seconds (owner, 28 Dec 2026): the bot is woken about 2 seconds after each 5-minute boundary and reads
 * the newest boundary's price from the exchanges' trades (quickRoundsFastPrice.ts), the same number the 1-minute candle
 * will show. While an exchange hasn't yet shown a trade after the boundary it asks again every 2 seconds; after 90
 * seconds the candle reading takes over as before. The assets are read side by side. Their transactions go out one
 * at a time from the one operator wallet, each with the next nonce, and are then confirmed side by side.
 *
 * Next contract version: the same run also serves Quick Rounds on other chains (BNB Chain, Base) listed in
 * EVM_CHAINS_JSON, each with its own operator key (see quickRoundsOnOtherChains). A chain's failure never stops the
 * others, and with none listed nothing changes.
 */
const abi = parseAbi([
  "function operator() view returns (address)",
  "function priceAt(uint64 time) view returns (uint256 price, uint8 source, uint64 recordedAt)",
  "function recordPrices(uint64[] times, uint256[] prices, uint8[] sources)",
]);
/** Warn the admins when a boundary is this old and still has no price (it is refunded at 30 minutes). */
const ALERT_AFTER_SECONDS = 15 * 60;

async function main(): Promise<void> {
  let failed = 0;
  const key = process.env.QUICK_ROUNDS_OPERATOR_PRIVATE_KEY?.trim();
  const assets = configuredQuickAssets();
  if (!key || assets.length === 0) {
    console.log("Quick Rounds is off (QUICK_ROUNDS_OPERATOR_PRIVATE_KEY or every Quick Rounds address not set); nothing to do.");
  } else {
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("QUICK_ROUNDS_OPERATOR_PRIVATE_KEY must be a 32-byte private key.");
    const chain = defineChain({
      id: NETWORK.chainId,
      name: NETWORK.chainName,
      nativeCurrency: { name: "RWA", symbol: "RWA", decimals: 18 },
      rpcUrls: { default: { http: [getRpcUrl()] } },
    });
    const account = privateKeyToAccount(key as Hex);
    const publicClient = createPublicClient({ chain, transport: http() });
    const walletClient = createWalletClient({ account, chain, transport: http() });
    await warmStart(publicClient);
    // One asset failing (a bad address, an exchange outage) never stops the others.
    failed += await runAssets(assets, (asset, address, serial) => runAsset(asset, address, account.address, publicClient, walletClient, serial), (asset) => asset);
  }
  failed += await runOtherChains();
  if (failed > 0) process.exitCode = 1;
}

/** Quick Rounds on BNB Chain, Base and any other chain listed with Quick Rounds contracts (next contract version). */
async function runOtherChains(): Promise<number> {
  let failed = 0;
  for (const other of quickRoundsOnOtherChains(EVM_CHAINS)) {
    if (!other.key) {
      console.log(`Quick Rounds on ${other.name}: QUICK_ROUNDS_OPERATOR_PRIVATE_KEY_${other.chainId} not set; skipped.`);
      continue;
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(other.key)) {
      failed++;
      console.error(`Quick Rounds on ${other.name}: QUICK_ROUNDS_OPERATOR_PRIVATE_KEY_${other.chainId} must be a 32-byte private key.`);
      continue;
    }
    const registry = EVM_CHAINS.find((item) => item.chainId === other.chainId)!;
    const chain = defineChain({
      id: registry.chainId,
      name: registry.name,
      nativeCurrency: registry.nativeCurrency,
      rpcUrls: { default: { http: [...registry.rpcUrls] } },
    });
    const transport = fallback(registry.rpcUrls.map((url) => http(url, { retryCount: 1, retryDelay: 300 })));
    const account = privateKeyToAccount(other.key as Hex);
    const publicClient = createPublicClient({ chain, transport });
    const walletClient = createWalletClient({ account, chain, transport });
    try {
      const actual = await publicClient.getChainId();
      if (actual !== registry.chainId) throw new Error(`RPC reports chain ${actual}, expected ${registry.chainId}`);
    } catch (error) {
      failed++;
      console.error(`Quick Rounds on ${other.name} stopped:`, error instanceof Error ? error.message : "Unknown error");
      continue;
    }
    failed += await runAssets(
      other.assets,
      (asset, address, serial) => runAsset(asset, address, account.address, publicClient as never, walletClient as never, serial, { chainId: registry.chainId, name: registry.name }),
      (asset) => `${asset} on ${other.name}`,
    );
  }
  return failed;
}

/**
 * Owner, 28 Dec 2026 (testnet timings): starting this process took about 7 seconds, and its first database and chain
 * calls a few more, all after the round had ended. The bot now starts this run 10 seconds before each round ends
 * (botSchedule.ts), opens the database and the chain connection meanwhile, and waits here until 2 seconds after the
 * end. A run that starts at any other time goes straight on.
 */
async function warmStart(publicClient: ReturnType<typeof createPublicClient>): Promise<void> {
  const called = Date.now();
  const untilEnd = ROUND_SECONDS - (called / 1000) % ROUND_SECONDS;
  if (untilEnd > WARM_START_SECONDS) return;
  await Promise.allSettled([warmUpPriceWatch(), publicClient.getBlockNumber()]);
  const wait = (untilEnd + FAST_MIN_SECONDS) * 1000 - (Date.now() - called);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}
/** A run that starts this close before a round's end waits for it (the boundary wake starts 10 s before). */
const WARM_START_SECONDS = 20;

/** Runs one chain's assets side by side; their transactions go out one at a time. Returns how many failed. */
async function runAssets(
  assets: ReadonlyArray<{ asset: QuickAsset; address: string }>,
  run: (asset: QuickAsset, address: string, serial: Serial) => Promise<AssetRun>,
  label: (asset: QuickAsset) => string,
): Promise<number> {
  const serial = oneAtATime();
  const started = Date.now();
  let failed = 0;
  let pending = [...assets];
  // Assets whose newest boundary is still waiting for an exchange to show a trade after it are tried again every 2
  // seconds, for at most 90 seconds after the run started; after that the next run reads them from candles.
  while (pending.length > 0) {
    const results = await Promise.all(pending.map(async (item) => {
      try {
        return (await run(item.asset, item.address, serial)).waitingForTrades ? item : null;
      } catch (error) {
        failed++;
        console.error(`Quick Rounds ${label(item.asset)} stopped:`, error instanceof Error ? error.message : "Unknown error");
        return null;
      }
    }));
    pending = results.filter((item): item is { asset: QuickAsset; address: string } => item !== null);
    if (pending.length === 0 || Date.now() - started > FAST_WINDOW_SECONDS * 1000) break;
    await new Promise((resolve) => setTimeout(resolve, FAST_RETRY_MS));
  }
  return failed;
}

type Serial = <T>(work: () => Promise<T>) => Promise<T>;
/** The next nonce each operator wallet uses in this run, by chain, after its last transaction went out. */
const nextNonce = new Map<string, number>();
/** Each chain's fee for this run, read once. Chains without EIP-1559 fees get a plain gas price. */
const feeCache = new Map<string, Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | { gasPrice: bigint }>>();
function feesFor(key: string, publicClient: ReturnType<typeof createPublicClient>) {
  let entry = feeCache.get(key);
  if (!entry) {
    entry = publicClient.estimateFeesPerGas()
      .then((value) => ({ maxFeePerGas: value.maxFeePerGas!, maxPriorityFeePerGas: value.maxPriorityFeePerGas! }))
      .catch(async () => ({ gasPrice: await publicClient.getGasPrice() }));
    entry.catch(() => feeCache.delete(key));
    feeCache.set(key, entry);
  }
  return entry;
}
type AssetRun = { waitingForTrades: boolean };

/** Runs the work given to it one at a time, in the order it was given, so one wallet never sends two transactions at once. */
function oneAtATime(): Serial {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>) => {
    const next = tail.then(work, work);
    tail = next.catch(() => undefined);
    return next;
  };
}

async function runAsset(
  asset: QuickAsset, address: string, operatorAddress: `0x${string}`,
  publicClient: ReturnType<typeof createPublicClient>, walletClient: ReturnType<typeof createWalletClient>,
  serial: Serial,
  otherChain?: { chainId: number; name: string },
): Promise<AssetRun> {
  // On another chain, the label names it and the saved notes and alerts are kept apart from the default chain's
  // (the contracts may share an address across chains).
  const label = `${asset === "GOLD" ? "Gold" : asset}${otherChain ? ` on ${otherChain.name}` : ""}`;
  const watchKey = (address: string) => (otherChain ? `${otherChain.chainId}:${address}` : address);
  const alertKey = otherChain ? `${asset}:${otherChain.chainId}:` : asset === "BTC" ? "" : `${asset}:`;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error(`${QUICK_ASSETS[asset].envAddress} is not a valid address.`);
  // Owner, 28 Dec 2026: how long each step takes after a round's end, kept for 2 days (quick_round_fast_timings).
  const stages: Record<string, number> = { processStart: Math.round(performance.timeOrigin), assetStart: Date.now() };
  const contract = getAddress(address);
  // The operator check and the newest block are read together (owner, 28 Dec 2026: chain reads one after another took
  // about 5 seconds per run on testnet).
  const [operator, block] = await Promise.all([
    publicClient.readContract({ address: contract, abi, functionName: "operator" }),
    publicClient.getBlock(),
  ]);
  if (getAddress(operator) !== operatorAddress) {
    throw new Error(`QUICK_ROUNDS_OPERATOR_PRIVATE_KEY is for ${operatorAddress}, but the ${asset} contract's operator is ${operator}. Nothing sent.`);
  }

  // Chain time, or this server's clock when it is later. On a quiet chain the newest block can be some seconds old, and
  // a round that ended 2 seconds ago would look as if it hadn't ended yet. The contract checks the time of the block
  // the price goes into, which is made when the bot sends it.
  const now = Math.max(Number(block.timestamp), Math.floor(Date.now() / 1000));
  const missing: number[] = [];
  const recorded = new Map<number, bigint>();
  // The newest boundary, 2 to 90 seconds old, is read from the exchanges' trades; older ones from 1-minute candles.
  // Pi is read from candles only (its exchanges' trade lists aren't used yet), so it never waits for trades: before,
  // it kept every run going for 90 seconds.
  const fast = new Set(usesOtherExchanges(asset) ? [] : fastBoundaries(now));
  let waitingForTrades = false;
  const times = [...dueBoundaries(now), ...fast];
  const onChain = await Promise.all(times.map(async (time) => (await publicClient.readContract({ address: contract, abi, functionName: "priceAt", args: [BigInt(time)] }))[0]));
  times.forEach((time, index) => {
    const price = onChain[index]!;
    if (price === 0n) missing.push(time);
    else recorded.set(time, price);
  });
  stages.chainRead = Date.now();
  // Security audit 12 Dec 2026 (finding 4): tell the owner about any price this bot didn't send. Never throws.
  const readPrice = async (time: number): Promise<bigint> => {
    const [price] = await publicClient.readContract({ address: contract, abi, functionName: "priceAt", args: [BigInt(time)] });
    return price;
  };
  // The check of earlier prices runs after this run's prices are sent (owner, 28 Dec 2026), so it never delays a result.
  try {
    return await recordMissing();
  } finally {
    await checkRecordedPrices({ asset, label, contract: watchKey(contract), nowSeconds: now, recorded, readPrice });
  }

  async function recordMissing(): Promise<AssetRun> {
  if (missing.length === 0) {
    if (fast.size === 0) console.log(`Quick Rounds ${asset}: every due boundary already has its price.`);
    return { waitingForTrades: false };
  }

  const ready: QuickPrice[] = [];
  // Boundaries with no earlier price to compare against (a restart after a long gap): recorded unchecked, so alerted.
  const unchecked = new Set<number>();
  // Each new price is compared with the newest earlier price (already on-chain, or read in this run), normally the
  // boundary 5 minutes before it.
  // Prices just read count as known, so the comparison with the boundary before doesn't read them again.
  const known = new Map<number, bigint>([...recorded, ...missing.map((time) => [time, 0n] as const)]);
  const previousPrice = async (time: number): Promise<bigint> => {
    if (known.has(time)) return known.get(time)!;
    const [price] = await publicClient.readContract({ address: contract, abi, functionName: "priceAt", args: [BigInt(time)] });
    known.set(time, price);
    return price;
  };
  for (const time of missing) {
    try {
      if (fast.has(time)) {
        // Read from trades; until every exchange shows a trade after the boundary, ask again every second, here (owner,
        // 28 Dec 2026: before, each try ran the whole pass again, about 18 s apart). After 85 seconds the run lets go
        // and the candle reading takes over.
        let reading: QuickPrice | null = null;
        let tries = 0;
        while (reading === null) {
          tries++;
          try {
            reading = await readFastQuickPrice(time, asset, NETWORK.name === "mainnet");
          } catch (error) {
            if (!(error instanceof NotFinalYet)) console.log(`Quick Rounds ${asset}: trades for ${new Date(time * 1000).toISOString().slice(11, 19)} UTC failed (${error instanceof Error ? error.message : "unknown"}); trying again.`);
            if (Date.now() / 1000 - time >= FAST_WINDOW_SECONDS - 5) break;
            await new Promise((resolve) => setTimeout(resolve, FAST_TRY_EVERY_MS));
          }
        }
        stages.fastRead = Date.now();
        stages.fastTries = tries;
        if (reading === null) {
          waitingForTrades = true;
          continue;
        }
        const reference = await guardReference(time, previousPrice);
        // A big move, or nothing to compare with, is left to the candle reading at 90 seconds, which has the
        // second-exchange check and the alerts. Rounds are never settled faster on a price that needs a closer look.
        if (!reference || priceJumpTooLarge(reference.price, reading.price)) continue;
        known.set(time, reading.price);
        ready.push(reading);
        continue;
      }
      // Mainnet (security review, 7 Dec 2026): the middle of three exchanges. Testnet's contract takes only one source.
      const reading = NETWORK.name === "mainnet" ? await readMedianQuickPrice(time, console.log, asset) : await readQuickPrice(time, console.log, asset);
      // Deep audit D7: if the boundary just before is blank, compare with the newest earlier price (within 30 minutes),
      // because the contract checks nothing in that case.
      const reference = await guardReference(time, previousPrice);
      if (!reference) unchecked.add(time);
      const previous = reference?.price ?? 0n;
      let confirmedJump = false;
      if (priceJumpTooLarge(previous, reading.price) && referenceIsOlder(reference!.time, time)) {
        // The boundary just before is blank, so the contract won't check this move. A real move (owner's report,
        // 22 Dec 2026: Zcash up 15% in a quarter of an hour) is accepted once two exchanges agree on it.
        const check = await jumpConfirmed(time, asset, reading.price, NETWORK.name === "mainnet", console.log);
        const seen = check.closes.map((item) => `${item.name} ${Number(item.price) / 1e8}`).join(", ") || "none";
        if (check.confirmed) {
          confirmedJump = true;
          console.log(`Quick Rounds ${asset}: big move at ${new Date(time * 1000).toISOString().slice(11, 16)} UTC confirmed by two exchanges (${seen}); recording it.`);
        } else {
          console.error(`Quick Rounds ${asset}: big move at ${new Date(time * 1000).toISOString().slice(11, 16)} UTC not confirmed by a second exchange (${seen}).`);
        }
      }
      if (!confirmedJump && priceJumpTooLarge(previous, reading.price)) {
        const when = new Date(time * 1000).toISOString().slice(11, 16);
        const move = (Number(reading.price - previous) / Number(previous)) * 100;
        const minutes = (time - reference!.time) / 60;
        console.error(`Quick Rounds ${asset}: refused ${when} UTC price ${Number(reading.price) / 1e8} USD (${move.toFixed(2)}% from the price ${minutes} minutes before).`);
        await notifyOnce(
          `quick-rounds-jump:${alertKey}${time}`,
          adminCard({
            icon: "⚠️", title: `Quick Rounds: ${label} price for ${when} UTC not recorded`,
            lines: [minutes > ROUND_SECONDS / 60 ? "No second exchange confirmed this move, so the bot ignored it and keeps checking." : "The contract refuses a move this big from the price just before it, so the bot ignored it and keeps checking."],
            facts: [[`Move in ${minutes} min`, `${move.toFixed(2)}%`], ["Limit", `${Number(MAX_MOVE_BPS) / 100}%`]],
            action: "Nothing to do now. If no believable price comes within 30 minutes, the rounds that need it are refunded.",
            tagOwner: false,
          }),
          "admin",
        ).catch(() => undefined);
        continue;
      }
      known.set(time, reading.price);
      ready.push(reading);
    } catch (error) {
      const age = now - time;
      const when = new Date(time * 1000).toISOString().slice(11, 16);
      console.error(`Quick Rounds ${asset}: no price for ${when} UTC yet (${error instanceof Error ? error.message : "unknown"}).`);
      if (age >= ALERT_AFTER_SECONDS) {
        await notifyOnce(
          `quick-rounds-price:${alertKey}${time}`,
          adminCard({
            icon: "⚠️", title: `Quick Rounds: no ${label} price for ${when} UTC`,
            facts: [["Sources", NETWORK.name === "mainnet" ? "Coinbase, Binance and Kraken" : "Coinbase and Binance"], ["Missing for", `${Math.floor(age / 60)} minutes`]],
            action: "Nothing to do now. If it is still missing at 30 minutes, the rounds that need it are refunded automatically.",
            tagOwner: false,
          }),
          "admin",
        ).catch(() => undefined);
      }
    }
  }
  if (ready.length === 0) return { waitingForTrades };

  // Remembered before sending, so the watch above never mistakes the bot's own prices for someone else's.
  const noted = await rememberOwnPrices(watchKey(contract), ready);
  stages.noted = Date.now();
  if (!noted) {
    const times = ready.map((item) => item.time);
    const list = times.map((time) => new Date(time * 1000).toISOString().slice(11, 16)).join(", ");
    if (!sendWithoutSavedNote(times, now)) {
      // The next run (about 30 seconds later) tries again; the contract accepts a price for 30 minutes.
      throw new Error(`held back the ${list} UTC price(s) because the database didn't take the bot's note of them; trying again on the next run.`);
    }
    console.warn(`Quick Rounds ${asset}: sending the ${list} UTC price(s) without a database note, because a boundary is close to being refunded. The note is kept on this server for the check.`);
  }
  const send = async (batch: readonly QuickPrice[]) => {
    // Owner, 28 Dec 2026: only sending is one at a time across coins, each with its own nonce; the wait for the chain
    // to confirm happens side by side, so the last coin no longer waits for every coin before it to be confirmed.
    const hash = await serial(async () => {
      const key = `${walletClient.chain?.id ?? 0}:${operatorAddress}`;
      // The nonce is read from the chain once per run, then counted up here; the fee once per run (owner, 28 Dec 2026:
      // each transaction's own reads took about a second, one coin after another).
      const nonce = nextNonce.get(key) ?? await publicClient.getTransactionCount({ address: operatorAddress, blockTag: "pending" });
      const fees = await feesFor(key, publicClient);
      // Testnet, 28 Dec 2026: Asset Chain makes a block only when a transaction comes in, so right after a round ends the
      // newest block is from before it. Working out the gas runs the call on that block, where the price is still
      // "too early", so it was refused, and the price went in only when someone else's transaction made a new block
      // (results 16 to 79 s late). The new block made by this transaction has the current time, so the gas is given
      // instead of worked out whenever the newest block is older than the newest price sent.
      // A batch of just-ended rounds always gets the gas given: the newest block is from before the end or, once this
      // run's first transaction made one, the estimate would only cost another read.
      const newest = Math.max(...batch.map((item) => item.time));
      const gas = batch.every((item) => fast.has(item.time)) || Number((await publicClient.getBlock()).timestamp) < newest
        ? priceGasLimit(batch.length) : undefined;
      try {
        const sent = await walletClient.writeContract({
          account: walletClient.account!,
          chain: walletClient.chain,
          address: contract,
          abi,
          functionName: "recordPrices",
          args: [batch.map((item) => BigInt(item.time)), batch.map((item) => item.price), batch.map((item) => item.source)],
          nonce,
          ...fees,
          ...(gas !== undefined ? { gas } : {}),
        });
        nextNonce.set(key, nonce + 1);
        return sent;
      } catch (error) {
        // Nothing went out with this nonce (or the node refused it): read it from the chain again next time.
        nextNonce.delete(key);
        throw error;
      }
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1 });
    for (const item of batch) {
      console.log(
        `Quick Rounds ${asset}: ${receipt.status === "success" ? "recorded" : "FAILED to record"} ${new Date(item.time * 1000).toISOString()} ` +
          `= ${Number(item.price) / 1e8} USD (${sourceName(item.source, asset)}) tx ${hash}`,
      );
    }
    return receipt.status === "success";
  };
  // Final review L6: one refused boundary no longer holds back the rest; each is retried on its own.
  const { recorded: sent, refused } = await recordInBatchOrSingly(ready, send);
  stages.confirmed = Date.now();
  for (const item of sent.filter((entry) => fast.has(entry.time))) {
    const after = Object.fromEntries(Object.entries(stages).map(([key, value]) => [key, key === "fastTries" ? value : Math.round((value - item.time * 1000) / 100) / 10]));
    console.log(`Quick Rounds ${asset}: ${new Date(item.time * 1000).toISOString().slice(11, 16)} UTC steps (seconds after the round's end): ${JSON.stringify(after)}`);
    await saveFastTiming(watchKey(contract), item.time, after);
  }
  for (const item of sent.filter((entry) => unchecked.has(entry.time))) {
    const when = new Date(item.time * 1000).toISOString().slice(11, 16);
    await notifyOnce(
      `quick-rounds-unchecked:${alertKey}${item.time}`,
      adminCard({
        icon: "⚠️", title: `Quick Rounds: ${label} price for ${when} UTC recorded with nothing to compare against`,
        lines: ["There was no price in the half hour before, so this one wasn't checked against an earlier price. It becomes the reference for the next prices."],
        facts: [["Price", `${Number(item.price) / 1e8} USD`], ["Source", sourceName(item.source, asset)]],
        action: "Check it against an exchange. If it's wrong, pause Quick Rounds for this asset.",
        tagOwner: true,
      }),
      "admin",
    ).catch(() => undefined);
  }
  if (refused.length > 0) {
    const list = refused.map((item) => new Date(item.time * 1000).toISOString().slice(11, 16)).join(", ");
    throw new Error(`${asset} recordPrices refused for ${list} UTC${sent.length > 0 ? ` (${sent.length} other boundaries recorded)` : ""}`);
  }
  if (sent.length > 1) console.log(`Quick Rounds ${asset}: caught up ${sent.length} boundaries (${ROUND_SECONDS / 60}-minute rounds).`);
  return { waitingForTrades };
  }
}

/** How often a coin's trades are read again while waiting for a final price (Coinbase refreshes about every 5.5 s). */
const FAST_TRY_EVERY_MS = 1_000;

main()
  .catch((error) => {
    console.error("Quick Rounds worker stopped:", error instanceof Error ? error.message : "Unknown error");
    process.exitCode = 1;
  })
  .finally(() => database.end().catch(() => undefined));
