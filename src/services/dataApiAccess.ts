import { NETWORK, type NetworkName } from "../config/network.js";
import { DATA_FEEDS, type DataFeed } from "./dataFeedCatalog.js";

/**
 * Feeds whose numbers come from a provider whose licence does not allow us to pass the data on through a paid API.
 * On mainnet they stay out of the developer API (they still drive markets and the website). Testnet shows every feed.
 * DATA_API_HIDDEN_SOURCES overrides the list (comma-separated source IDs; "none" shows all, e.g. once licensed).
 */
export const DEFAULT_HIDDEN_SOURCES = ["coingecko", "coinmarketcap-rwa", "exchangerate"] as const;

export function hiddenSources(env: NodeJS.ProcessEnv = process.env, network: NetworkName = NETWORK.name): Set<string> {
  const raw = env.DATA_API_HIDDEN_SOURCES?.trim();
  if (raw !== undefined && raw !== "") {
    if (raw.toLowerCase() === "none") return new Set();
    return new Set(raw.split(",").map((value) => value.trim().toLowerCase()).filter(Boolean));
  }
  return network === "mainnet" ? new Set(DEFAULT_HIDDEN_SOURCES) : new Set();
}

export function apiFeedsFrom(feeds: readonly DataFeed[], hidden: Set<string>): readonly DataFeed[] {
  return hidden.size === 0 ? feeds : feeds.filter((feed) => !hidden.has(feed.sourceId.toLowerCase()));
}

/** The feeds this deployment's developer API serves. */
export const apiDataFeeds: readonly DataFeed[] = apiFeedsFrom(DATA_FEEDS, hiddenSources());

export function findApiDataFeed(id: string): DataFeed | undefined {
  return apiDataFeeds.find((feed) => feed.id === id);
}
