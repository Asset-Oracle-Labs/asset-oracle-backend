import { createHash, timingSafeEqual } from "node:crypto";
import { NETWORK } from "../config/network.js";

/**
 * Wealth lines on both networks from one save (owner, 26 Dec 2026). Testnet and mainnet run separate backends with
 * separate databases, so a save on one Support Admin page is copied to the other backend straight away.
 *
 * Set the same two variables on both backends to switch it on:
 *   WEALTH_LINES_PEER_URL     the other backend's address, such as https://backend.assetoracleapp.xyz (https only)
 *   WEALTH_LINES_SYNC_SECRET  one long random value (32 characters or more), the same on both backends
 * With either missing, nothing is copied and each network keeps its own lines, as before.
 */
export const WEALTH_SYNC_PATH = "/api/support/wealth-lines/peer-sync";
export const WEALTH_SYNC_HEADER = "x-wealth-sync-secret";

export type SyncedLine = { personKey: string; lineBillions: number | null };
export type PeerCopy = { status: "off" } | { status: "copied" } | { status: "failed"; reason: string };

/** The other network's name, for messages. */
export const otherNetworkName = (): string => (NETWORK.name === "mainnet" ? "testnet" : "mainnet");

/** Pure: the copy settings, or null when copying is off or set up wrongly. */
export function wealthSyncConfig(env: NodeJS.ProcessEnv = process.env): { peerUrl: string; secret: string } | null {
  const peerUrl = env.WEALTH_LINES_PEER_URL?.trim().replace(/\/+$/, "") ?? "";
  const secret = env.WEALTH_LINES_SYNC_SECRET?.trim() ?? "";
  if (!peerUrl || secret.length < 32) return null;
  try {
    const url = new URL(peerUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  } catch { return null; }
  return { peerUrl, secret };
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Pure: whether a copy request carries this backend's secret (never true while copying is off). */
export function syncSecretMatches(given: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const config = wealthSyncConfig(env);
  if (!config) return false;
  return timingSafeEqual(digest(given?.trim() ?? ""), digest(config.secret));
}

/** Sends this week's lines (every person, null for no market) to the other backend. Never throws. */
export async function pushWealthLinesToPeer(
  week: string,
  lines: SyncedLine[],
  setBy: string,
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<PeerCopy> {
  const config = wealthSyncConfig(options.env ?? process.env);
  if (!config) return { status: "off" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  try {
    const response = await (options.fetchImpl ?? fetch)(`${config.peerUrl}${WEALTH_SYNC_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", [WEALTH_SYNC_HEADER]: config.secret },
      body: JSON.stringify({ week, from: NETWORK.name, setBy, lines }),
      signal: controller.signal,
      redirect: "error",
    });
    if (response.ok) return { status: "copied" };
    let reason = `it answered ${response.status}`;
    try {
      const body = await response.json() as { error?: unknown };
      if (typeof body.error === "string" && body.error) reason = body.error.slice(0, 200);
    } catch { /* keep the status */ }
    return { status: "failed", reason };
  } catch (error) {
    return { status: "failed", reason: controller.signal.aborted ? "it didn't answer in time" : "it couldn't be reached" };
  } finally {
    clearTimeout(timer);
  }
}

/** Pure: the Save message on the Support Admin page. */
export function saveMessage(copy: PeerCopy, here: string = NETWORK.name, there: string = otherNetworkName()): string {
  const opens = "The markets open on Monday morning from these lines.";
  if (copy.status === "off") return `Saved. ${opens}`;
  if (copy.status === "copied") return `Saved on ${here} and ${there}. ${opens}`;
  return `Saved on ${here}, but the copy to ${there} didn't go through (${copy.reason}). Set them on the ${there} Support Admin page.`;
}
