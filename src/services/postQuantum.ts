/**
 * Post-quantum readiness checks (docs/POST-QUANTUM-READINESS.md). Pure, so they can be tested.
 *
 * Outgoing TLS: Node.js 22.20.0 and later bundle OpenSSL 3.5, which offers the hybrid X25519MLKEM768 key exchange
 * by default. Connections to servers that support it (Cloudflare, Google, many APIs) are then protected against
 * traffic recorded today and decrypted by a quantum computer later. Servers that don't support it fall back to
 * X25519 automatically, so nothing breaks.
 */

/** True when this OpenSSL version (process.versions.openssl) offers hybrid post-quantum TLS key exchange by default. */
export function opensslOffersHybridPqTls(version: string | undefined = process.versions.openssl): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version ?? "");
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 3 || (major === 3 && minor >= 5);
}

/** One start-up log line saying whether outgoing TLS can use post-quantum key exchange. */
export function postQuantumTlsLine(versions: { node?: string; openssl?: string } = process.versions): string {
  const ready = opensslOffersHybridPqTls(versions.openssl);
  return ready
    ? `Post-quantum TLS: ready (Node ${versions.node}, OpenSSL ${versions.openssl} offers X25519MLKEM768).`
    : `Post-quantum TLS: NOT available (Node ${versions.node}, OpenSSL ${versions.openssl ?? "unknown"}). Run Node.js 22.20.0 or newer.`;
}
