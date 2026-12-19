import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { getAddress } from "viem";
import { database } from "../config/database.js";
import { getEnabledEvmChains, type EvmChainConfig } from "../config/chainRegistry.js";

/**
 * Owllet Pay "Add money" (naira to USDT) and "Cash out" (USDT to naira) inside the site.
 *
 * - Owllet's widget runs in an iframe on the site; Owllet does the email code, KYC, bank transfer and payout there.
 * - The money only moves between the user's own bank and the user's own wallet. Asset Oracle never holds it: an Add
 *   money session always pays out to the signed-in wallet, and the bank details are typed into Owllet's widget,
 *   never sent to or stored by this backend.
 * - The secret key stays on this server. The site only gets the publishable key and a one-session client token.
 * - Works for every user on BNB Smart Chain and Base as soon as the three Owllet settings are set on the mainnet
 *   backend. Owllet doesn't support Asset Chain yet, so the site asks Asset Chain users to switch network.
 */

export const OWLLET_CHAIN_IDS: readonly number[] = [56, 8453];
const DEFAULT_API_URL = "https://core.owlletapp.com";
export const OWLLET_WIDGET_URL = "https://pay.owlletpay.com/widget";
export const OWLLET_WIDGET_ORIGIN = "https://pay.owlletpay.com";
/** Owllet's webhook rule: reject a signature more than 5 minutes away from now. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;
/** Sessions a wallet may open per hour (each opens Owllet's widget once). */
export const MAX_SESSIONS_PER_HOUR = 12;
const REQUEST_TIMEOUT_MS = 15_000;

export type OwlletDirection = "add" | "cashout";

export type OwlletConfig = {
  enabled: boolean;
  apiUrl: string;
  secretKey: string | null;
  publishableKey: string | null;
  webhookSecret: string | null;
  /** Why it is off, for the owner's logs and status (never shown to users). */
  missing: string[];
};

export function owlletConfig(env: NodeJS.ProcessEnv = process.env): OwlletConfig {
  const secretKey = env.OWLLET_SECRET_KEY?.trim() || null;
  const publishableKey = env.OWLLET_PUBLISHABLE_KEY?.trim() || null;
  const webhookSecret = env.OWLLET_WEBHOOK_SECRET?.trim() || null;
  const missing: string[] = [];
  if (!secretKey) missing.push("OWLLET_SECRET_KEY is missing");
  else if (!secretKey.startsWith("ow_sk_")) missing.push("OWLLET_SECRET_KEY must start with ow_sk_");
  if (!publishableKey) missing.push("OWLLET_PUBLISHABLE_KEY is missing");
  else if (!publishableKey.startsWith("ow_pk_")) missing.push("OWLLET_PUBLISHABLE_KEY must start with ow_pk_");
  if (!webhookSecret) missing.push("OWLLET_WEBHOOK_SECRET is missing");
  let apiUrl = DEFAULT_API_URL;
  const rawApi = env.OWLLET_API_URL?.trim();
  if (rawApi) {
    try {
      const parsed = new URL(rawApi);
      if (parsed.protocol !== "https:") missing.push("OWLLET_API_URL must use HTTPS");
      else apiUrl = parsed.origin;
    } catch { missing.push("OWLLET_API_URL is not a valid URL"); }
  }
  return {
    enabled: missing.length === 0, apiUrl, secretKey, publishableKey, webhookSecret,
    missing,
  };
}

export const owlletNetworkId = (chainId: number) => `evm:${chainId}`;

// ---------------------------------------------------------------------------------------------------------------
// Webhook signature (https://docs.owlletpay.com/webhooks.md): HMAC-SHA256 over "{timestamp}.{raw body}", sent as
// X-Owllet-Signature: v1=<hex>, with X-Owllet-Timestamp in seconds.

export function signOwlletWebhook(secret: string, timestamp: string, rawBody: Buffer | string): string {
  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  return createHmac("sha256", secret).update(Buffer.concat([Buffer.from(`${timestamp}.`, "utf8"), body])).digest("hex");
}

export type WebhookCheck = { ok: true } | { ok: false; reason: string };

export function verifyOwlletWebhook(input: {
  secret: string; signatureHeader: string | undefined; timestampHeader: string | undefined; rawBody: Buffer; nowSeconds?: number;
}): WebhookCheck {
  const timestamp = input.timestampHeader?.trim() ?? "";
  if (!/^\d{9,12}$/.test(timestamp)) return { ok: false, reason: "missing or bad timestamp" };
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > WEBHOOK_TOLERANCE_SECONDS) return { ok: false, reason: "timestamp outside 5 minutes" };
  const match = /(?:^|,)\s*v1=([0-9a-f]{64})\s*(?:,|$)/.exec(input.signatureHeader?.trim() ?? "");
  if (!match) return { ok: false, reason: "missing or bad signature" };
  const expected = Buffer.from(signOwlletWebhook(input.secret, timestamp, input.rawBody), "hex");
  const given = Buffer.from(match[1], "hex");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: "signature does not match" };
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------
// Owllet API

export class OwlletApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

type Fetch = typeof fetch;

async function owlletRequest<T>(config: OwlletConfig, path: string, init: { method?: string; body?: unknown; idempotencyKey?: string } = {}, fetchImpl: Fetch = fetch): Promise<T> {
  if (!config.secretKey) throw new OwlletApiError("Owllet is not configured.", 503);
  const response = await fetchImpl(`${config.apiUrl}${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${config.secretKey}`,
      Accept: "application/json",
      ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(init.idempotencyKey ? { "Idempotency-Key": init.idempotencyKey } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = await response.json().catch(() => null) as unknown;
  if (!response.ok) {
    // Owllet's error text is logged for the owner, never passed to users (it may name internal details).
    const detail = data && typeof data === "object" ? JSON.stringify(data).slice(0, 300) : "";
    console.error(`Owllet ${init.method ?? "GET"} ${path} failed (${response.status}) ${detail}`);
    throw new OwlletApiError(`Owllet answered ${response.status}.`, response.status);
  }
  return data as T;
}

export type OwlletSessionView = {
  session_id: string;
  status?: string;
  amounts?: { fiat_amount?: string | null; crypto_amount?: string | null; asset?: string | null; network?: string | null; currency?: string | null } | null;
  locked_parameters?: { mode?: string; destination_wallet?: string | null; asset?: string | null; network?: string | null } | null;
  tx_hash?: string | null;
  completed_at?: number | null;
};

export async function getOwlletSession(config: OwlletConfig, sessionId: string, fetchImpl: Fetch = fetch): Promise<OwlletSessionView> {
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(sessionId)) throw new OwlletApiError("Invalid session id.", 400);
  return owlletRequest<OwlletSessionView>(config, `/api/pay/v1/sessions/${encodeURIComponent(sessionId)}`, {}, fetchImpl);
}

/** The session body sent to Owllet. Exported for tests: the payout wallet is always the user's own. */
/** Naira amounts the site may pre-fill in Owllet's widget (Add money only; the user can still change it there). */
export const MIN_PREFILL_NAIRA = 1_000;
export const MAX_PREFILL_NAIRA = 10_000_000;

export function owlletSessionBody(input: { direction: OwlletDirection; wallet: string; chainId: number; reference: string; amountNaira?: number | null }) {
  const wallet = getAddress(input.wallet);
  return {
    mode: input.direction === "add" ? "widget_onramp" : "widget_offramp",
    direction: input.direction === "add" ? "onramp" : "offramp",
    merchant_reference: input.reference,
    currency: "NGN",
    ...(input.direction === "add" && input.amountNaira ? { amount: String(input.amountNaira), amount_kind: "fiat" } : {}),
    asset: "USDT",
    network: owlletNetworkId(input.chainId),
    // Add money pays out only to the user's own wallet. Cash out pays out to the user's own bank (typed in Owllet's
    // widget), and any refund goes back to the user's own wallet.
    destination_wallet: input.direction === "add" ? wallet : null,
    refund_wallet: wallet,
    metadata: { app: "asset-oracle", chain_id: String(input.chainId) },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Store: sessions for support (status, wallet, amounts; no bank details) and webhook events seen.

export async function initializeOwlletStore(): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS owllet_sessions (
      session_id TEXT PRIMARY KEY,
      merchant_reference TEXT NOT NULL UNIQUE,
      wallet TEXT NOT NULL,
      chain_id INTEGER NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('add', 'cashout')),
      status TEXT NOT NULL DEFAULT 'created',
      fiat_amount TEXT,
      crypto_amount TEXT,
      tx_hash TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      completed_at TIMESTAMPTZ
    )
  `);
  await database.query("CREATE INDEX IF NOT EXISTS owllet_sessions_wallet_idx ON owllet_sessions (wallet, created_at DESC)");
  await database.query(`
    CREATE TABLE IF NOT EXISTS owllet_webhook_events (
      event_id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      session_id TEXT,
      received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export function logOwlletReadiness(config: OwlletConfig = owlletConfig()): void {
  console.log(config.enabled ? "Owllet Add money and Cash out are on." : `Owllet Add money and Cash out are off: ${config.missing.join("; ")}.`);
}

export type OwlletChainOffer = { chainId: number; name: string };

/** Mainnet chains Owllet serves here: BNB Smart Chain and Base, when enabled with markets and a USDT contract. */
export function owlletCandidateChains(chains: readonly EvmChainConfig[] = getEnabledEvmChains()): EvmChainConfig[] {
  return chains.filter((chain) => chain.environment === "mainnet" && OWLLET_CHAIN_IDS.includes(chain.chainId)
    && Boolean(chain.tokens.USDT) && Boolean(chain.contracts.marketManager));
}

export function owlletChainOffers(chains: readonly EvmChainConfig[] = getEnabledEvmChains()): OwlletChainOffer[] {
  return owlletCandidateChains(chains).map((chain) => ({ chainId: chain.chainId, name: chain.name }));
}

export async function recentSessionCount(wallet: string): Promise<number> {
  const { rows } = await database.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM owllet_sessions WHERE wallet = $1 AND created_at > NOW() - INTERVAL '1 hour'", [wallet.toLowerCase()],
  );
  return Number(rows[0]?.count ?? 0);
}

export type CreatedOwlletSession = { sessionId: string; widgetUrl: string; expiresAt: number | null };

export async function createOwlletSession(config: OwlletConfig, input: { direction: OwlletDirection; wallet: string; chainId: number; amountNaira?: number | null }, fetchImpl: Fetch = fetch): Promise<CreatedOwlletSession> {
  const reference = `ao_${input.direction}_${randomBytes(9).toString("hex")}`;
  const created = await owlletRequest<{ session_id?: string; client_token?: string; expires_at?: number }>(config, "/api/pay/v1/sessions", {
    method: "POST", idempotencyKey: randomUUID(), body: owlletSessionBody({ ...input, reference }),
  }, fetchImpl);
  if (typeof created.session_id !== "string" || typeof created.client_token !== "string" || !config.publishableKey) {
    throw new OwlletApiError("Owllet did not return a session.", 502);
  }
  await database.query(
    `INSERT INTO owllet_sessions (session_id, merchant_reference, wallet, chain_id, direction) VALUES ($1, $2, $3, $4, $5)`,
    [created.session_id, reference, input.wallet.toLowerCase(), input.chainId, input.direction],
  );
  const url = new URL(OWLLET_WIDGET_URL);
  url.searchParams.set("session", created.session_id);
  url.searchParams.set("key", config.publishableKey);
  url.searchParams.set("token", created.client_token);
  return { sessionId: created.session_id, widgetUrl: url.toString(), expiresAt: typeof created.expires_at === "number" ? created.expires_at : null };
}

export type StoredOwlletSession = {
  session_id: string; wallet: string; chain_id: number; direction: OwlletDirection; status: string;
  fiat_amount: string | null; crypto_amount: string | null; tx_hash: string | null;
  created_at: string; updated_at: string; completed_at: string | null;
};

export async function storedSession(sessionId: string): Promise<StoredOwlletSession | null> {
  const { rows } = await database.query<StoredOwlletSession>("SELECT * FROM owllet_sessions WHERE session_id = $1", [sessionId]);
  return rows[0] ?? null;
}

export async function listOwlletSessions(limit = 100): Promise<StoredOwlletSession[]> {
  const { rows } = await database.query<StoredOwlletSession>("SELECT * FROM owllet_sessions ORDER BY created_at DESC LIMIT $1", [Math.min(Math.max(limit, 1), 500)]);
  return rows;
}

type Notify = (title: string, facts: [string, string][], action: string) => Promise<void>;

async function defaultNotify(title: string, facts: [string, string][], action: string): Promise<void> {
  try {
    const [{ sendTelegramMessage }, { adminCard }] = await Promise.all([import("./telegramNotifier.js"), import("./adminMessages.js")]);
    await sendTelegramMessage(adminCard({ icon: "💳", title, facts, action }), { html: true, audience: "admin" });
  } catch (error) {
    console.error("Owllet admin alert could not be sent:", error instanceof Error ? error.message : "unknown error");
  }
}

const SETTLED_STATUSES = new Set(["completed", "failed", "expired"]);

/** Read the session from Owllet (the source of truth) and store its status, amounts and transaction. */
export async function refreshOwlletSession(config: OwlletConfig, sessionId: string, options: { fetchImpl?: Fetch; notify?: Notify } = {}): Promise<StoredOwlletSession | null> {
  const stored = await storedSession(sessionId);
  if (!stored) return null;
  const view = await getOwlletSession(config, sessionId, options.fetchImpl);
  const status = typeof view.status === "string" ? view.status.slice(0, 40) : stored.status;
  const fiat = view.amounts?.fiat_amount ?? null;
  const crypto = view.amounts?.crypto_amount ?? null;
  const txHash = typeof view.tx_hash === "string" ? view.tx_hash.slice(0, 100) : null;
  const { rows } = await database.query<StoredOwlletSession>(
    `UPDATE owllet_sessions SET status = $2, fiat_amount = COALESCE($3, fiat_amount), crypto_amount = COALESCE($4, crypto_amount),
       tx_hash = COALESCE($5, tx_hash), updated_at = NOW(),
       completed_at = CASE WHEN $2 = 'completed' AND completed_at IS NULL THEN NOW() ELSE completed_at END
     WHERE session_id = $1 RETURNING *`,
    [sessionId, status, fiat === null ? null : String(fiat).slice(0, 40), crypto === null ? null : String(crypto).slice(0, 40), txHash],
  );
  if (status === "review_required" && stored.status !== "review_required") {
    await (options.notify ?? defaultNotify)("Owllet payment needs review", [["Session", sessionId], ["Direction", stored.direction === "add" ? "Add money" : "Cash out"]], "Check it in Owllet's dashboard.");
  }
  return rows[0] ?? null;
}

export function isSettledStatus(status: string): boolean { return SETTLED_STATUSES.has(status); }

/** Record a webhook event once. Returns false when it was already seen. */
export async function recordWebhookEvent(eventId: string, eventType: string, sessionId: string | null): Promise<boolean> {
  const { rows } = await database.query(
    "INSERT INTO owllet_webhook_events (event_id, event_type, session_id) VALUES ($1, $2, $3) ON CONFLICT (event_id) DO NOTHING RETURNING event_id",
    [eventId.slice(0, 120), eventType.slice(0, 80), sessionId],
  );
  return rows.length > 0;
}

/** Handle a verified webhook body. Unknown sessions (not opened here) are ignored. */
export async function handleOwlletEvent(config: OwlletConfig, payload: unknown, options: { fetchImpl?: Fetch; notify?: Notify } = {}): Promise<void> {
  if (!payload || typeof payload !== "object") return;
  const event = payload as { event_id?: unknown; event_type?: unknown; data?: { session_id?: unknown } };
  const eventId = typeof event.event_id === "string" ? event.event_id : null;
  const eventType = typeof event.event_type === "string" ? event.event_type : null;
  const sessionId = typeof event.data?.session_id === "string" ? event.data.session_id : null;
  if (!eventId || !eventType) return;
  if (!await recordWebhookEvent(eventId, eventType, sessionId)) return;
  if (!sessionId || !eventType.startsWith("session.")) return;
  const stored = await storedSession(sessionId);
  if (!stored) return;
  if (eventType.startsWith("session.anomaly.")) {
    await (options.notify ?? defaultNotify)("Owllet reported a problem after settlement", [["Event", eventType.replace("session.anomaly.", "")], ["Session", sessionId]], "Check it in Owllet's dashboard and contact the user if needed.");
  }
  await refreshOwlletSession(config, sessionId, options);
}
