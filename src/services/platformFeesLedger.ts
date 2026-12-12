/**
 * Every fee the platform charges, and the wallet each one went to (owner's request, 12 Dec 2026). Pure helpers only:
 * no database or RPC here, so the rules are unit-tested. platformFees.ts reads the chains and the database.
 *
 * Fees, by contract:
 *  - Markets (V5/V6): the 1% trading fee on every stake (held until the market closes with both sides, then the
 *    treasury's part and, on V6, the market creator's 20%), the settlement fee on winners' profit (validators' 15%
 *    and the treasury's 85%), forfeited dispute bonds and rounding dust (both to the treasury). The contract credits
 *    each recipient with a Credited(account, token, amount) event just before the fee's own event, so the wallet each
 *    fee went to is read from the chain, not assumed.
 *  - Position exchange (mainnet): its fee on each fill, sent straight to the exchange's treasury.
 *  - Quick Rounds (one contract per asset): its fee on winners' profit, kept in the contract until anyone sends it to
 *    the Quick Rounds treasury.
 *  - Proposal fee escrow: the proposal fee, held until a reviewer keeps it (to the escrow's treasury) or refunds it.
 *  - API plans (mainnet): paid straight to the Treasury, recorded by the API.
 */

export type FeeKind =
  | "trading-treasury"
  | "trading-creator"
  | "settlement-treasury"
  | "settlement-validators"
  | "dispute-bond"
  | "settlement-dust"
  | "exchange"
  | "quick-rounds-charged"
  | "quick-rounds-sent"
  | "proposal-escrowed"
  | "proposal-kept"
  | "proposal-returned"
  | "api-plan";

/** One amount that went to one wallet, as stored in platform_fee_events. Amounts are in the token's smallest unit. */
export type FeeEntry = {
  kind: FeeKind;
  recipient: string;
  token: string;
  amount: string;
  txHash: string;
  logIndex: number;
  subIndex: number;
  blockNumber: string;
};

/** A Markets contract log, already decoded. Only the events the fees need. */
export type ManagerLog =
  | { name: "Credited"; account: string; token: string; amount: bigint; txHash: string; logIndex: number; blockNumber: bigint }
  | { name: "TradingFeesReleased"; amount: bigint; txHash: string; logIndex: number; blockNumber: bigint }
  | { name: "CreatorFeePaid"; creator: string; amount: bigint; txHash: string; logIndex: number; blockNumber: bigint }
  | { name: "FeesDistributed"; validatorAmount: bigint; treasuryAmount: bigint; txHash: string; logIndex: number; blockNumber: bigint }
  | { name: "DisputeBondForfeited"; amount: bigint; txHash: string; logIndex: number; blockNumber: bigint }
  | { name: "DisputeBondReturned"; txHash: string; logIndex: number; blockNumber: bigint }
  | { name: "SettlementDustSwept"; amount: bigint; txHash: string; logIndex: number; blockNumber: bigint };

type Credit = Extract<ManagerLog, { name: "Credited" }>;

/**
 * Pure: turns a Markets contract's logs into fee entries, one per wallet that received money. Each fee event takes the
 * Credited events just before it in the same transaction. A fee event with no Credited before it (an older contract)
 * is kept with the fallback wallet (the contract's treasury now), so no fee is ever dropped.
 */
export function managerFeeEntries(logs: readonly ManagerLog[], fallback: { treasury: string; token: string }): FeeEntry[] {
  const sorted = [...logs].sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
  const pending = new Map<string, Credit[]>();
  const out: FeeEntry[] = [];
  const push = (kind: FeeKind, credit: { account: string; token: string; amount: bigint }, at: ManagerLog, subIndex: number) => {
    if (credit.amount <= 0n) return;
    out.push({
      kind, recipient: credit.account.toLowerCase(), token: credit.token.toLowerCase(), amount: credit.amount.toString(),
      txHash: at.txHash.toLowerCase(), logIndex: at.logIndex, subIndex, blockNumber: at.blockNumber.toString(),
    });
  };
  const take = (log: ManagerLog) => {
    const credits = pending.get(log.txHash) ?? [];
    pending.delete(log.txHash);
    return credits;
  };
  const single = (kind: FeeKind, log: ManagerLog, amount: bigint) => {
    const credits = take(log);
    if (credits.length === 0) {
      push(kind, { account: fallback.treasury, token: fallback.token, amount }, log, 0);
      return;
    }
    credits.forEach((credit, i) => push(kind, credit, log, i));
  };
  for (const log of sorted) {
    switch (log.name) {
      case "Credited": {
        const list = pending.get(log.txHash) ?? [];
        list.push(log);
        pending.set(log.txHash, list);
        break;
      }
      case "CreatorFeePaid": {
        const credits = take(log);
        if (credits.length === 0) push("trading-creator", { account: log.creator, token: fallback.token, amount: log.amount }, log, 0);
        else credits.forEach((credit, i) => push("trading-creator", credit, log, i));
        break;
      }
      case "TradingFeesReleased": {
        // On V6 the creator's part was already taken by CreatorFeePaid; what is left here is the treasury's.
        single("trading-treasury", log, log.amount);
        break;
      }
      case "FeesDistributed": {
        const credits = take(log);
        if (credits.length === 0) {
          push("settlement-treasury", { account: fallback.treasury, token: fallback.token, amount: log.treasuryAmount }, log, 0);
          push("settlement-validators", { account: "validators", token: fallback.token, amount: log.validatorAmount }, log, 1);
          break;
        }
        // The treasury is credited last, after every validator and the pool. A zero treasury part has no Credited.
        const last = credits[credits.length - 1];
        const treasuryLast = log.treasuryAmount > 0n && last.amount === log.treasuryAmount;
        credits.forEach((credit, i) => {
          const isTreasury = treasuryLast && i === credits.length - 1;
          push(isTreasury ? "settlement-treasury" : "settlement-validators", credit, log, i);
        });
        break;
      }
      case "DisputeBondForfeited":
        single("dispute-bond", log, log.amount);
        break;
      case "SettlementDustSwept":
        single("settlement-dust", log, log.amount);
        break;
      case "DisputeBondReturned":
        // The bond went back to the person who disputed: not a fee.
        take(log);
        break;
    }
  }
  return out;
}

/** A Transfer log from a receipt (already decoded). */
export type TransferLog = { token: string; from: string; to: string; value: bigint; logIndex: number };

/**
 * Pure: who received the position exchange's fee on one fill. The exchange sends the fee last, just before
 * OrderFilled, so it is the last transfer of the fee amount in the exchange's token before that event.
 */
export function exchangeFeeRecipient(transfers: readonly TransferLog[], filledLogIndex: number, fee: bigint, token: string): string | null {
  const match = transfers
    .filter((t) => t.token.toLowerCase() === token.toLowerCase() && t.value === fee && t.logIndex < filledLogIndex)
    .sort((a, b) => b.logIndex - a.logIndex)[0];
  return match ? match.to.toLowerCase() : null;
}

/** Pure: a wallet with its middle hidden, e.g. 0x650f…3d77. The owner asked for half the address, never all of it. */
export function maskWallet(address: string | null | undefined): string {
  if (!address) return "not set";
  const value = address.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) return value;
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

/** Pure: a token amount in whole units, without float rounding (up to 6 decimals shown, trailing zeros dropped). */
export function formatUnitsPlain(raw: bigint, decimals: number): string {
  const negative = raw < 0n;
  const value = negative ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const whole = value / base;
  const shown = Math.min(decimals, 6);
  const fraction = decimals === 0 ? "" : (value % base).toString().padStart(decimals, "0").slice(0, shown).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole.toString()}${fraction ? `.${fraction}` : ""}`;
}

export type TokenInfo = { symbol: string; decimals: number };
export type Amount = { symbol: string; amount: string };

/** Stored row, as read back for the report. */
export type FeeRow = { kind: FeeKind; contract: string; recipient: string; token: string; amount: string; at: number };

export type FeeDestination = {
  /** Who this is, in words: "Treasury", "Validator pool", "Market creators", "Proposer (refund)". */
  label: string;
  /** Half-hidden wallet, or a count such as "4 wallets". */
  wallet: string;
  allTime: Amount[];
  last30Days: Amount[];
};

export type FeeLine = {
  key: string;
  name: string;
  /** How the fee is charged, in plain words. */
  rule: string;
  contract: string;
  /** Where new fees of this kind go now, read from the contract (half hidden). */
  goesToNow: string;
  allTime: Amount[];
  last30Days: Amount[];
  count: number;
  destinations: FeeDestination[];
  note?: string;
};

function sumByToken(rows: readonly FeeRow[], tokens: ReadonlyMap<string, TokenInfo>): Amount[] {
  const totals = new Map<string, bigint>();
  for (const row of rows) totals.set(row.token, (totals.get(row.token) ?? 0n) + BigInt(row.amount));
  return [...totals.entries()].filter(([, v]) => v !== 0n).map(([token, value]) => {
    const info = tokens.get(token) ?? { symbol: "tokens", decimals: 18 };
    return { symbol: info.symbol, amount: formatUnitsPlain(value, info.decimals) };
  });
}

/** Pure: totals for a line, all time and the last 30 days. */
function amounts(rows: readonly FeeRow[], tokens: ReadonlyMap<string, TokenInfo>, monthAgo: number) {
  return { allTime: sumByToken(rows, tokens), last30Days: sumByToken(rows.filter((row) => row.at >= monthAgo), tokens) };
}

const MAX_WALLETS_LISTED = 5;

/**
 * Pure: one destination per wallet, largest first. Wallets past the first five are added up into one "N more
 * wallets" row. `label` names each wallet from what the contracts say it is now.
 */
export function destinationsFor(
  rows: readonly FeeRow[],
  tokens: ReadonlyMap<string, TokenInfo>,
  monthAgo: number,
  label: (recipient: string) => string,
): FeeDestination[] {
  const byRecipient = new Map<string, FeeRow[]>();
  for (const row of rows) byRecipient.set(row.recipient, [...(byRecipient.get(row.recipient) ?? []), row]);
  const groups = [...byRecipient.entries()].sort((a, b) => {
    const sum = (list: FeeRow[]) => list.reduce((acc, row) => acc + BigInt(row.amount), 0n);
    const diff = sum(b[1]) - sum(a[1]);
    return diff > 0n ? 1 : diff < 0n ? -1 : 0;
  });
  const listed = groups.slice(0, MAX_WALLETS_LISTED).map(([recipient, list]) => ({
    label: label(recipient),
    wallet: /^0x[0-9a-f]{40}$/i.test(recipient) ? maskWallet(recipient) : recipient,
    ...amounts(list, tokens, monthAgo),
  }));
  const rest = groups.slice(MAX_WALLETS_LISTED);
  if (rest.length > 0) {
    listed.push({
      label: "Other wallets",
      wallet: `${rest.length} more wallet${rest.length === 1 ? "" : "s"}`,
      ...amounts(rest.flatMap(([, list]) => list), tokens, monthAgo),
    });
  }
  return listed;
}

export type ContractInfo = {
  kind: "markets" | "exchange" | "quick-rounds" | "proposal-escrow" | "api-plans";
  address: string;
  /** "Bitcoin" etc. for Quick Rounds. */
  name?: string;
  treasury: string | null;
  validatorPool?: string | null;
  feeBps?: number | null;
  settlementFeeBps?: number | null;
  /** Quick Rounds: fees still in the contract (smallest unit). Proposal escrow: fees held now. */
  heldNow?: string | null;
  token?: string | null;
};

const percent = (bps: number | null | undefined, fallback: string) =>
  bps === null || bps === undefined ? fallback : `${Number((bps / 100).toFixed(2))}%`;

/** Pure: builds the fee lines for one chain from its stored rows and what its contracts say now. */
export function buildFeeLines(input: {
  rows: readonly FeeRow[];
  contracts: readonly ContractInfo[];
  tokens: ReadonlyMap<string, TokenInfo>;
  now: number;
}): FeeLine[] {
  const monthAgo = input.now - 30 * 24 * 3_600_000;
  const { tokens } = input;
  const lines: FeeLine[] = [];
  const known = new Map<string, string>();
  for (const c of input.contracts) {
    if (c.treasury) known.set(c.treasury.toLowerCase(), "Treasury");
    if (c.validatorPool) known.set(c.validatorPool.toLowerCase(), "Validator pool");
  }
  const nameOf = (fallback: string) => (recipient: string) => known.get(recipient) ?? fallback;
  const rowsOf = (contract: string, kinds: readonly FeeKind[]) =>
    input.rows.filter((row) => row.contract === contract.toLowerCase() && kinds.includes(row.kind));
  const line = (base: Omit<FeeLine, "allTime" | "last30Days" | "count" | "destinations">, rows: readonly FeeRow[], label: (r: string) => string): FeeLine => ({
    ...base,
    ...amounts(rows, tokens, monthAgo),
    count: rows.length,
    destinations: destinationsFor(rows, tokens, monthAgo, label),
  });

  for (const c of input.contracts) {
    const address = c.address.toLowerCase();
    const contract = maskWallet(c.address);
    if (c.kind === "markets") {
      lines.push(line({
        key: `${contract}:trading-treasury`, name: "Trading fee (treasury part)", contract,
        rule: "1% on every stake, held until the market closes with both sides; refunded if it doesn't. The treasury keeps 80% (all of it when no creator is set).",
        goesToNow: maskWallet(c.treasury),
      }, rowsOf(address, ["trading-treasury"]), nameOf("Treasury at the time")));
      lines.push(line({
        key: `${contract}:trading-creator`, name: "Trading fee (market creator part)", contract,
        rule: "20% of a market's trading fee, to the wallet named as that market's creator.",
        goesToNow: "Each market's creator",
      }, rowsOf(address, ["trading-creator"]), nameOf("Market creator")));
      lines.push(line({
        key: `${contract}:settlement-treasury`, name: "Settlement fee (treasury part)", contract,
        rule: `${percent(c.settlementFeeBps, "10%")} of the losing side's pool (the winners' profit), taken once on the first winning claim. The treasury keeps 85%.`,
        goesToNow: maskWallet(c.treasury),
      }, rowsOf(address, ["settlement-treasury"]), nameOf("Treasury at the time")));
      lines.push(line({
        key: `${contract}:settlement-validators`, name: "Settlement fee (validators part)", contract,
        rule: "15% of the settlement fee, shared by the validators who decided the result; any remainder goes to the validator pool.",
        goesToNow: `Deciding validators, remainder to ${maskWallet(c.validatorPool)}`,
      }, rowsOf(address, ["settlement-validators"]), nameOf("Validator")));
      lines.push(line({
        key: `${contract}:dispute-bond`, name: "Lost dispute bonds", contract,
        rule: "The bond paid to dispute a result, kept when the dispute fails.",
        goesToNow: maskWallet(c.treasury),
      }, rowsOf(address, ["dispute-bond"]), nameOf("Treasury at the time")));
      lines.push(line({
        key: `${contract}:settlement-dust`, name: "Settlement rounding", contract,
        rule: "The few smallest units left over after every winner of a market has claimed.",
        goesToNow: maskWallet(c.treasury),
      }, rowsOf(address, ["settlement-dust"]), nameOf("Treasury at the time")));
    } else if (c.kind === "exchange") {
      lines.push(line({
        key: `${contract}:exchange`, name: "Position exchange fee", contract,
        rule: `${percent(c.feeBps, "1%")} of what is paid on each fill when a position is bought or cashed out.`,
        goesToNow: maskWallet(c.treasury),
      }, rowsOf(address, ["exchange"]), nameOf("Exchange treasury at the time")));
    } else if (c.kind === "quick-rounds") {
      const charged = rowsOf(address, ["quick-rounds-charged"]);
      const sent = rowsOf(address, ["quick-rounds-sent"]);
      const base = line({
        key: `${contract}:quick-rounds`, name: `Quick Rounds fee${c.name ? ` (${c.name})` : ""}`, contract,
        rule: `${percent(c.feeBps, "10%")} of each winner's profit, taken when they claim. Refunded rounds pay no fee.`,
        goesToNow: maskWallet(c.treasury),
      }, charged, () => "Quick Rounds contract");
      const destinations = destinationsFor(sent, tokens, monthAgo, nameOf("Quick Rounds treasury at the time"));
      const held = c.heldNow && c.token && BigInt(c.heldNow) > 0n
        ? [{ label: "Still in the contract", wallet: contract, allTime: sumByToken([{ kind: "quick-rounds-charged", contract: address, recipient: address, token: c.token.toLowerCase(), amount: c.heldNow, at: input.now }], tokens), last30Days: [] }]
        : [];
      lines.push({ ...base, destinations: [...destinations, ...held], note: held.length ? "Fees stay in the contract until anyone sends them on to the treasury." : undefined });
    } else if (c.kind === "proposal-escrow") {
      const kept = rowsOf(address, ["proposal-kept"]);
      const returned = rowsOf(address, ["proposal-returned"]);
      const paid = rowsOf(address, ["proposal-escrowed"]);
      const base = line({
        key: `${contract}:proposal`, name: "Market proposal fee (escrow)", contract,
        rule: "Paid when someone proposes a market. Held in the escrow until a reviewer keeps it (approved) or refunds it; the proposer can take it back after 14 days with no decision.",
        goesToNow: maskWallet(c.treasury),
      }, kept, nameOf("Treasury at the time"));
      const destinations = [...base.destinations];
      if (returned.length) destinations.push({ label: "Back to proposers", wallet: `${new Set(returned.map((r) => r.recipient)).size} wallet(s)`, ...amounts(returned, tokens, monthAgo) });
      if (c.heldNow && c.token && BigInt(c.heldNow) > 0n) {
        destinations.push({ label: "Held in escrow now", wallet: contract, allTime: sumByToken([{ kind: "proposal-escrowed", contract: address, recipient: address, token: c.token.toLowerCase(), amount: c.heldNow, at: input.now }], tokens), last30Days: [] });
      }
      lines.push({
        ...base,
        destinations,
        note: paid.length ? `${paid.length} fee${paid.length === 1 ? "" : "s"} paid in so far; the total shows what the treasury kept.` : undefined,
      });
    } else if (c.kind === "api-plans") {
      lines.push(line({
        key: `${contract}:api-plans`, name: "Developer API plans", contract: "Paid by transfer",
        rule: "Monthly price of a paid API plan, sent straight to the Treasury and checked on-chain.",
        goesToNow: maskWallet(c.treasury),
      }, rowsOf(address, ["api-plan"]), nameOf("Treasury")));
    }
  }
  return lines;
}

/** Pure: the chain's total of fees charged (what each line counts), by token. */
export function chainTotals(lines: readonly FeeLine[]): { allTime: Amount[]; last30Days: Amount[] } {
  const add = (pick: (line: FeeLine) => Amount[]) => {
    // Amounts are decimal strings, so they are added as scaled integers (no float error).
    const scales = new Map<string, number>();
    for (const line of lines) for (const item of pick(line)) {
      scales.set(item.symbol, Math.max(scales.get(item.symbol) ?? 0, (item.amount.split(".")[1] ?? "").length));
    }
    const totals = new Map<string, bigint>();
    for (const line of lines) for (const item of pick(line)) {
      const scale = scales.get(item.symbol) ?? 0;
      const negative = item.amount.startsWith("-");
      const [whole, frac = ""] = item.amount.replace(/^-/, "").split(".");
      const scaled = BigInt(whole || "0") * 10n ** BigInt(scale) + BigInt((frac + "0".repeat(scale)).slice(0, scale) || "0");
      totals.set(item.symbol, (totals.get(item.symbol) ?? 0n) + (negative ? -scaled : scaled));
    }
    return [...totals.entries()].map(([symbol, value]) => ({ symbol, amount: formatUnitsPlain(value, scales.get(symbol) ?? 0) }));
  };
  return { allTime: add((line) => line.allTime), last30Days: add((line) => line.last30Days) };
}
