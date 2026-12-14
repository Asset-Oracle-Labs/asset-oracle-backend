import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { NetworkName } from "../config/network.js";

/**
 * Mainnet-only additions to a repository config list. Mainnet reads the shared file (for example
 * config/market-generation-templates.json) plus config/<name>.mainnet-extra.json when it exists; testnet reads the
 * shared file only, so mainnet can carry a richer set of markets and release dates without loading testnet.
 */
export function mainnetExtraFile(baseFile: string): string {
  return baseFile.replace(/\.json$/, ".mainnet-extra.json");
}

/**
 * Pure: the shared list with the mainnet extras added. An extra with the same `id` as a shared entry replaces it; an
 * extra `{"id": "...", "remove": true}` takes that shared entry out (mainnet's own curation). Entries without an id
 * (release dates) are simply added.
 */
export function mergeConfigLists(shared: unknown[], extras: unknown[]): unknown[] {
  const idOf = (entry: unknown) => (entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string" ? (entry as { id: string }).id : null);
  const isRemoval = (entry: unknown) => Boolean(entry && typeof entry === "object" && (entry as { remove?: unknown }).remove === true);
  const replaced = new Set(extras.map(idOf).filter((id): id is string => id !== null));
  return [
    ...shared.filter((entry) => { const id = idOf(entry); return id === null || !replaced.has(id); }),
    ...extras.filter((entry) => !isRemoval(entry)),
  ];
}

/**
 * Testnet loads the mainnet extras too, so it carries the full market set (owner, 14 Dec 2026: "all of these markets
 * should be available on testnet"). MAINNET_MARKETS_ON_TESTNET=false goes back to the shared list only.
 */
export function mainnetMarketsOnTestnet(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MAINNET_MARKETS_ON_TESTNET?.trim().toLowerCase() !== "false";
}

function readArray(file: string): unknown[] {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error(`${file} is not valid JSON.`); }
  if (!Array.isArray(parsed)) throw new Error(`${file} must be a JSON array.`);
  return parsed;
}

/**
 * The repository list for this network as JSON text, or null when the shared file is missing. On mainnet a missing
 * extras file is fine (the shared list alone); an invalid one throws, like an invalid shared file.
 */
export function repositoryConfigJson(baseFile: string, network: NetworkName, cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): string | null {
  const shared = resolve(cwd, baseFile);
  if (!existsSync(shared)) return null;
  const extra = resolve(cwd, mainnetExtraFile(baseFile));
  if ((network !== "mainnet" && !mainnetMarketsOnTestnet(env)) || !existsSync(extra)) return readFileSync(shared, "utf8");
  return JSON.stringify(mergeConfigLists(readArray(shared), readArray(extra)));
}
