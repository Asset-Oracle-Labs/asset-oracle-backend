import { assetClawConnection, toMs } from "./assetClaw.js";

/**
 * AssetClaw's live price stream (GET /stream/prices, Server-Sent Events, added 14 Dec 2026): each followed token's US
 * dollar price is pushed when it changes (AssetClaw checks every 5 seconds), with a ping every 20 seconds. One open
 * connection replaces asking every 30 seconds per token. AssetClaw allows few open streams per key (Free 1, Genesis
 * holder 2, Partner 5) and ends each after 6 hours; this reconnects, and pauses for 10 minutes when refused (429), so
 * the live chart falls back to asking for the price.
 */
const ADDRESS = /^0x[0-9a-f]{40}$/;
const MAX_TOKENS = 100;
const HEALTHY_MS = 60_000;
const PAUSE_ON_REFUSAL_MS = 10 * 60_000;
const FIRST_RETRY_MS = 5_000;
const LONGEST_RETRY_MS = 5 * 60_000;

export type StreamPrice = { token: string; priceUsd: number; t: number };

/** Pure: complete event blocks from a stream buffer, and the unfinished rest to keep for the next chunk. */
export function splitSseBlocks(buffer: string): { blocks: string[]; rest: string } {
  const parts = buffer.replace(/\r\n/g, "\n").split("\n\n");
  const rest = parts.pop() ?? "";
  return { blocks: parts.filter((block) => block.trim() !== ""), rest };
}

/**
 * Pure: the prices in one event of /stream/prices. Its data is { body: "<JSON text>", sig } and the body is
 * { type, seq, at, data: [{ token, priceUsd, priceUpdatedAt, … }] }. Null for a ping or anything unreadable. A price's
 * time is when it changed (priceUpdatedAt), else the event's time, else when it arrived.
 */
export function pricesFromStreamBlock(block: string, receivedAtMs: number): { type: string; seq: number | null; prices: StreamPrice[] } | null {
  const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, ""));
  if (data.length === 0) return null;
  let event: unknown;
  try {
    const outer = JSON.parse(data.join("\n")) as { body?: unknown };
    event = typeof outer?.body === "string" ? JSON.parse(outer.body) : outer;
  } catch {
    return null;
  }
  if (!event || typeof event !== "object") return null;
  const body = event as { type?: unknown; seq?: unknown; at?: unknown; data?: unknown };
  const eventAt = toMs(body.at);
  const prices: StreamPrice[] = [];
  for (const raw of Array.isArray(body.data) ? body.data : []) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const token = String(row.token ?? row.address ?? "").toLowerCase();
    const priceUsd = typeof row.priceUsd === "string" ? Number(row.priceUsd) : row.priceUsd;
    if (!ADDRESS.test(token) || typeof priceUsd !== "number" || !Number.isFinite(priceUsd) || !(priceUsd > 0)) continue;
    const t = Math.min(toMs(row.priceUpdatedAt) ?? eventAt ?? receivedAtMs, receivedAtMs);
    prices.push({ token, priceUsd, t });
  }
  return { type: typeof body.type === "string" ? body.type : "", seq: typeof body.seq === "number" ? body.seq : null, prices };
}

const state = {
  tokensKey: "",
  controller: null as AbortController | null,
  lastActivityAt: 0,
  pausedUntil: 0,
};

/** Whether the stream is open and has said something (a price or a ping) in the last minute. */
export function assetClawStreamHealthy(now = Date.now()): boolean {
  return state.controller !== null && now - state.lastActivityAt < HEALTHY_MS;
}

/** Opens the stream for these tokens, or keeps the open one when it already follows them. */
export function followAssetClawStream(tokens: readonly string[], onPrices: (prices: StreamPrice[]) => void): void {
  const list = [...new Set(tokens.map((token) => token.toLowerCase()).filter((token) => ADDRESS.test(token)))].sort().slice(0, MAX_TOKENS);
  if (list.length === 0) return;
  const key = list.join(",");
  if (state.controller && state.tokensKey === key) return;
  if (!state.controller && Date.now() < state.pausedUntil) return;
  state.controller?.abort();
  const controller = new AbortController();
  state.controller = controller;
  state.tokensKey = key;
  void run(list, onPrices, controller);
}

async function run(tokens: string[], onPrices: (prices: StreamPrice[]) => void, controller: AbortController): Promise<void> {
  let retryMs = FIRST_RETRY_MS;
  const stop = (pauseMs: number) => {
    if (state.controller === controller) { state.controller = null; state.tokensKey = ""; state.pausedUntil = Date.now() + pauseMs; }
  };
  while (!controller.signal.aborted) {
    try {
      const { baseUrl, key } = assetClawConnection();
      const response = await fetch(`${baseUrl}/stream/prices?tokens=${tokens.join(",")}`, {
        headers: { accept: "text/event-stream", "x-api-key": key },
        signal: controller.signal,
      });
      if (response.status === 429 || response.status === 401 || response.status === 403) {
        console.warn(`AssetClaw price stream refused (HTTP ${response.status}); asking for prices instead for 10 minutes.`);
        stop(PAUSE_ON_REFUSAL_MS);
        return;
      }
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { blocks, rest } = splitSseBlocks(buffer);
        buffer = rest;
        for (const block of blocks) {
          const now = Date.now();
          state.lastActivityAt = now;
          retryMs = FIRST_RETRY_MS;
          const event = pricesFromStreamBlock(block, now);
          if (event && event.prices.length > 0) onPrices(event.prices);
        }
      }
      // AssetClaw ends each stream after 6 hours: open it again straight away.
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : "Unknown error";
      if (message.includes("ASSETCLAW_API_KEY")) { stop(PAUSE_ON_REFUSAL_MS); return; }
      console.warn(`AssetClaw price stream dropped (${message}); reconnecting in ${retryMs / 1000} seconds.`);
      await new Promise((resolve) => setTimeout(resolve, retryMs));
      retryMs = Math.min(retryMs * 2, LONGEST_RETRY_MS);
    }
  }
}
