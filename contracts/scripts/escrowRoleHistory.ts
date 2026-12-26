/**
 * Proposal fee escrow role history (final report 1.2, AUD-I15). AccessControl can't list who holds a role, so the
 * check replays every RoleGranted, RoleRevoked and RoleAdminChanged event since the escrow was created and compares
 * the result with what the deploy intended: the timelock alone is admin, the owner wallet alone is reviewer, and
 * nobody else was ever granted a role except the deployer, which gave up both.
 */
export type RoleEvent = { name: "RoleGranted" | "RoleRevoked" | "RoleAdminChanged"; role: string; account?: string; block: number; tx: string };
export const DEFAULT_ADMIN_ROLE = `0x${"0".repeat(64)}`;

const low = (a: string) => a.toLowerCase();

/** Pure: who holds each role after the events, in order. */
export function replayRoles(events: ReadonlyArray<RoleEvent>): Map<string, Set<string>> {
  const holders = new Map<string, Set<string>>();
  for (const event of events) {
    if (event.name === "RoleAdminChanged" || !event.account) continue;
    const set = holders.get(low(event.role)) ?? new Set<string>();
    if (event.name === "RoleGranted") set.add(low(event.account)); else set.delete(low(event.account));
    holders.set(low(event.role), set);
  }
  return holders;
}

/** Pure: every way the history differs from the deploy's plan. Empty means it matches. */
export function escrowRoleHistoryProblems(
  events: ReadonlyArray<RoleEvent>,
  expected: { deployer: string; timelock: string; reviewer: string; reviewerRole: string },
): string[] {
  const problems: string[] = [];
  if (events.length === 0) return ["no role events were found for the escrow"];
  const known = new Set([expected.deployer, expected.timelock, expected.reviewer].map(low));
  const roles = new Set([DEFAULT_ADMIN_ROLE, expected.reviewerRole].map(low));
  for (const event of events) {
    if (event.name === "RoleAdminChanged") problems.push(`a role's admin role was changed in block ${event.block} (${event.tx})`);
    else if (!roles.has(low(event.role))) problems.push(`an unknown role ${event.role} appears in block ${event.block} (${event.tx})`);
    else if (event.name === "RoleGranted" && !known.has(low(event.account!))) problems.push(`a role was granted to ${event.account} in block ${event.block} (${event.tx})`);
  }
  const holders = replayRoles(events);
  const same = (set: Set<string> | undefined, want: string) => Boolean(set && set.size === 1 && set.has(low(want)));
  if (!same(holders.get(low(DEFAULT_ADMIN_ROLE)), expected.timelock)) problems.push(`the admin role is held by ${[...(holders.get(low(DEFAULT_ADMIN_ROLE)) ?? [])].join(", ") || "nobody"}, not the timelock alone`);
  if (!same(holders.get(low(expected.reviewerRole)), expected.reviewer)) problems.push(`the reviewer role is held by ${[...(holders.get(low(expected.reviewerRole)) ?? [])].join(", ") || "nobody"}, not the owner wallet alone`);
  return problems;
}
