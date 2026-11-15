import type { NextFunction, Request, Response } from "express";
import { isAddress } from "viem";
import { isAdminWallet } from "../services/adminAuth.js";

const ID = "[0-9a-fA-F-]{36}";

type Rule = { pattern: RegExp; applies: (body: unknown) => boolean; action: string };

function statusOf(body: unknown): unknown {
  return body && typeof body === "object" ? (body as { status?: unknown }).status : undefined;
}

/**
 * Approving a market is what makes the lifecycle bot publish it, so approval and the manual
 * publish step are owner-only. Market makers can still review, promote, reject and request changes.
 */
const RULES: Rule[] = [
  { pattern: new RegExp(`^/automated/${ID}/decision/session$`), applies: (body) => statusOf(body) === "APPROVED", action: "approve a market" },
  { pattern: new RegExp(`^/admin/proposals/${ID}/decision/session$`), applies: (body) => statusOf(body) === "APPROVED", action: "approve a market" },
  { pattern: new RegExp(`^/admin/proposals/${ID}/publish(/session)?$`), applies: () => true, action: "publish a market" },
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
