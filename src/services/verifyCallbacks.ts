import { lookup } from "node:dns/promises";
import { database } from "../config/database.js";
import { VERIFY_COLUMNS } from "./verifyStore.js";
import { isSafeCallbackUrl, publicVerifyRequest, type VerifyRequestRow } from "./verifyRequests.js";
import { callbackSignatureHeader, isPublicIpAddress, nextCallbackDelayMs, partnerCallbackSecret, type CallbackEvent } from "./verifyAttestation.js";
export { initializeVerifyCallbacks, queueCallback, queueCallbacks } from "./verifyCallbackQueue.js";
import { attestVerifyResult } from "./verifySigner.js";
import { getDispute, listVotes } from "./verifyResolutionStore.js";

/**
 * Asset Oracle Verify callbacks (pilot). When a partner's request is proposed, disputed or final, a callback is queued;
 * the Verify worker delivers it to the request's callbackUrl with a signed body and retries with growing delays.
 * Partners can always poll GET /v1/verify/requests/:id as well; callbacks are a convenience, not the source of truth.
 */
/** The request's columns, qualified with the request table's alias (the callback table also has an "id"). */
const REQUEST_COLUMNS = VERIFY_COLUMNS.split(",").map((column) => `r.${column.trim()}`).join(", ");

/** True when every address the host resolves to is public. Checked right before each delivery. */
async function resolvesPublicly(hostname: string): Promise<boolean> {
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  return addresses.length > 0 && addresses.every((entry) => isPublicIpAddress(entry.address));
}

export type DeliveryReport = { delivered: number; failed: number; gaveUp: number };

/** Delivers due callbacks. Each one is claimed with a row lock, so two workers never send the same callback twice at once. */
export async function deliverDueCallbacks(limit: number, deadline: number): Promise<DeliveryReport> {
  const report: DeliveryReport = { delivered: 0, failed: 0, gaveUp: 0 };
  const masterSecret = process.env.VERIFY_CALLBACK_SECRET?.trim() ?? "";
  if (masterSecret.length < 32) {
    // Unsigned callbacks would let anyone forge results to partners, so none are sent without a proper secret.
    return report;
  }
  for (let sent = 0; sent < limit && Date.now() < deadline; sent++) {
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      const claimed = await client.query(
        `SELECT c.id AS callback_id, c.event, c.attempts, r.partner_wallet, ${REQUEST_COLUMNS}
         FROM verify_callbacks c JOIN verify_requests r ON r.id = c.request_id
         WHERE c.delivered_at IS NULL AND c.gave_up_at IS NULL AND c.next_attempt_at <= NOW()
         ORDER BY c.next_attempt_at LIMIT 1 FOR UPDATE OF c SKIP LOCKED`);
      const job = claimed.rows[0] as (VerifyRequestRow & { callback_id: string; event: CallbackEvent; attempts: number; partner_wallet: string }) | undefined;
      if (!job) {
        await client.query("ROLLBACK");
        break;
      }
      const callbackId = job.callback_id;
      const attempts = job.attempts + 1;
      let status: number | null = null;
      let error: string | null = null;
      try {
        const url = job.callback_url ?? "";
        if (!isSafeCallbackUrl(url) || !(await resolvesPublicly(new URL(url).hostname))) {
          throw new Error("The callback address is not a public https address.");
        }
        const [votes, dispute] = await Promise.all([listVotes([job.id]), getDispute(job.id)]);
        const body = JSON.stringify({
          event: job.event,
          sentAt: new Date().toISOString(),
          request: publicVerifyRequest(job, { votes: votes.get(job.id) ?? [], dispute }),
          attestation: await attestVerifyResult(job),
        });
        const secret = partnerCallbackSecret(masterSecret, job.partner_wallet);
        const response = await fetch(url, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "AssetOracleVerify/1",
            "X-Asset-Oracle-Event": job.event,
            "X-Asset-Oracle-Signature": callbackSignatureHeader(secret, Math.floor(Date.now() / 1000), body),
          },
          body,
        });
        status = response.status;
        if (!response.ok) throw new Error(`The partner answered HTTP ${response.status}.`);
      } catch (caught) {
        error = (caught instanceof Error ? caught.message : "Delivery failed.").slice(0, 300);
      }
      if (!error) {
        await client.query(`UPDATE verify_callbacks SET delivered_at=NOW(), attempts=$2, last_status=$3, last_error=NULL WHERE id=$1`, [callbackId, attempts, status]);
        report.delivered++;
      } else {
        const delay = nextCallbackDelayMs(attempts);
        if (delay === null) {
          await client.query(`UPDATE verify_callbacks SET gave_up_at=NOW(), attempts=$2, last_status=$3, last_error=$4 WHERE id=$1`, [callbackId, attempts, status, error]);
          report.gaveUp++;
        } else {
          await client.query(
            `UPDATE verify_callbacks SET attempts=$2, last_status=$3, last_error=$4, next_attempt_at=NOW() + make_interval(secs => $5) WHERE id=$1`,
            [callbackId, attempts, status, error, delay / 1000]);
          report.failed++;
        }
      }
      await client.query("COMMIT");
    } catch (failure) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw failure;
    } finally {
      client.release();
    }
  }
  return report;
}
