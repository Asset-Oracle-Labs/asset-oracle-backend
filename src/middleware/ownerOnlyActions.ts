import type { NextFunction, Request, Response } from "express";
import { isAddress } from "viem";
import { isAdminWallet } from "../services/adminAuth.js";

const ID = "[0-9a-fA-F-]{36}";

type Rule = { pattern: RegExp; applies: (body: unknown) => boolean; action: string };

/**
 * Approval, rejection and requesting changes are open to the owner AND market makers.
 * Only the manual "Publish to testnet" step (recording an on-chain publication) is owner-only;
 * the lifecycle bot publishes approved markets automatically and the owner is the backup.
 */
// Express matches routes case-insensitively and ignores a trailing slash, so this pattern must too;
// otherwise "/ADMIN/proposals/<id>/publish/session/" would skip the guard. The route handler also
// checks the owner itself, so this guard is defence in depth rather than the only check.
const RULES: Rule[] = [
  { pattern: new RegExp(`^/admin/proposals/${ID}/publish(/session)?/?$`, "i"), applies: () => true, action: "publish a market" },
];

function claimedAddress(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as { address?: unknown; walletAuth?: { address?: unknown } };
  const value = record.address ?? record.walletAuth?.address;
  return typeof value === "string" ? value : undefined;
}

/**
 * Mount before the markets router. The claimed wallet must be the owner; the router itself
 * then verifies that the caller really controls that wallet (signed session), so claiming the
 * owner's address without its signature still fails.
 */
export function ownerOnlyActionGuard(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== "POST") {
    next();
    return;
  }
  const rule = RULES.find((item) => item.pattern.test(req.path) && item.applies(req.body));
  if (!rule) {
    next();
    return;
  }
  const address = claimedAddress(req.body);
  if (address && isAddress(address) && isAdminWallet(address)) {
    next();
    return;
  }
  res.status(403).json({ error: `Only the owner wallet can ${rule.action}.` });
}
