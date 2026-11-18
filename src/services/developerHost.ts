/**
 * Requests to the developer API's own address (for example api-testnet.assetoracleapp.xyz) are
 * answered by the developer API at the root, with the same paths it always had (/v1/markets ...),
 * so the separate developer API service is no longer needed.
 * DEVELOPER_API_HOSTS can list other addresses, comma-separated.
 */
const DEFAULT_HOSTS = ["api-testnet.assetoracleapp.xyz", "api.assetoracleapp.xyz"];

export function developerApiHosts(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const configured = env.DEVELOPER_API_HOSTS?.split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  return new Set(configured?.length ? configured : DEFAULT_HOSTS);
}

export function isDeveloperApiHost(hostHeader: string | undefined, hosts: Set<string>): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.toLowerCase().split(":")[0].replace(/\.$/, "");
  return hosts.has(host);
}
