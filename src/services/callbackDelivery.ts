import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import { isPublicIpAddress } from "./verifyAttestation.js";

/**
 * Sends partner callbacks over a connection to an address that was checked on that same lookup.
 * Checking the host first and letting fetch look it up again left a gap: a partner's DNS could answer with a public
 * address for the check and a private one for the connection. Here the lookup that opens the socket is the one checked.
 */
export const NOT_PUBLIC_MESSAGE = "The callback address is not a public https address.";

type Resolver = (
  hostname: string,
  options: { all: true; verbatim: true },
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

const systemResolver: Resolver = (hostname, options, callback) => dnsLookup(hostname, options, callback);

function notPublicError(): NodeJS.ErrnoException {
  return Object.assign(new Error(NOT_PUBLIC_MESSAGE), { code: "ENOTPUBLIC" });
}

/**
 * A lookup for node's https request that only hands back addresses when every address the host resolves to is public.
 * The socket then connects to one of those exact addresses, while TLS and the Host header still use the hostname.
 */
export function publicOnlyLookup(resolve: Resolver = systemResolver) {
  return (hostname: string, options: { family?: number | string; all?: boolean }, callback: LookupCallback): void => {
    resolve(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) {
        callback(error, "", 0);
        return;
      }
      if (addresses.length === 0 || !addresses.every((entry) => isPublicIpAddress(entry.address))) {
        callback(notPublicError(), "", 0);
        return;
      }
      const family = options.family === "IPv4" ? 4 : options.family === "IPv6" ? 6 : Number(options.family ?? 0);
      const usable = family === 4 || family === 6 ? addresses.filter((entry) => entry.family === family) : addresses;
      if (usable.length === 0) {
        callback(Object.assign(new Error(`No IPv${family} address for ${hostname}.`), { code: "ENOTFOUND" }), "", 0);
        return;
      }
      if (options.all) callback(null, usable);
      else callback(null, usable[0].address, usable[0].family);
    });
  };
}

/** POSTs a callback body and returns the partner's HTTP status. Redirects are not followed; the body is discarded. */
export function postCallback(
  url: string,
  headers: Record<string, string>,
  body: string,
  options: { timeoutMs?: number; resolve?: Resolver } = {},
): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const outgoing = request(url, {
      method: "POST",
      agent: false,
      lookup: publicOnlyLookup(options.resolve) as never,
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      headers: { ...headers, "Content-Length": String(Buffer.byteLength(body)) },
    }, (response) => {
      response.resume();
      response.on("error", () => undefined);
      resolvePromise(response.statusCode ?? 0);
    });
    outgoing.on("error", (error) => reject(error));
    outgoing.end(body);
  });
}
