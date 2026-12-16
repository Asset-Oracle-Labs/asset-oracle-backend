import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import type { NextFunction, Request, Response } from "express";

/** Bodies smaller than this are sent as they are: compressing them saves almost nothing. */
export const COMPRESS_MIN_BYTES = 1024;
const COMPRESSIBLE = /^(application\/(json|[\w.+-]+\+json|javascript|xml)|text\/)/i;

type Encoding = "br" | "gzip";

/** Picks brotli or gzip from the client's Accept-Encoding header, or nothing. */
export function chooseEncoding(acceptEncoding: string | undefined): Encoding | null {
  if (!acceptEncoding) return null;
  const offered = new Map<string, number>();
  for (const part of acceptEncoding.toLowerCase().split(",")) {
    const [name, ...params] = part.trim().split(";");
    if (!name) continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    offered.set(name.trim(), q ? Number(q.slice(2)) || 0 : 1);
  }
  const allowed = (name: string) => (offered.get(name) ?? offered.get("*") ?? 0) > 0;
  if (allowed("br")) return "br";
  if (allowed("gzip")) return "gzip";
  return null;
}

export function compressBody(body: Buffer, encoding: Encoding): Buffer {
  return encoding === "br"
    ? brotliCompressSync(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: body.length } })
    : gzipSync(body, { level: 6 });
}

/**
 * Compresses JSON and text responses (res.json / res.send) for clients that accept it, so the
 * same data uses far less bandwidth. Streams, files and already-encoded bodies are left alone.
 */
export function compressResponses() {
  return (req: Request, res: Response, next: NextFunction) => {
    const send = res.send.bind(res);
    res.send = ((body?: unknown) => {
      res.vary("Accept-Encoding");
      if (req.method === "HEAD" || res.getHeader("Content-Encoding") || res.statusCode === 204 || res.statusCode === 304) return send(body);
      if (typeof body !== "string" && !Buffer.isBuffer(body)) return send(body);
      const type = String(res.getHeader("Content-Type") ?? "");
      if (!COMPRESSIBLE.test(type)) return send(body);
      const raw = typeof body === "string" ? Buffer.from(body, "utf8") : body;
      if (raw.length < COMPRESS_MIN_BYTES) return send(body);
      const encoding = chooseEncoding(req.headers["accept-encoding"]);
      if (!encoding) return send(body);
      const compressed = compressBody(raw, encoding);
      if (compressed.length >= raw.length) return send(body);
      res.setHeader("Content-Encoding", encoding);
      if (!/charset=/i.test(type)) res.setHeader("Content-Type", `${type}; charset=utf-8`);
      return send(compressed);
    }) as Response["send"];
    next();
  };
}
