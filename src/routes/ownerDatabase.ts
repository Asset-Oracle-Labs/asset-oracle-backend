import { Router } from "express";
import { z } from "zod";
import { isAddress } from "viem";
import { database } from "../config/database.js";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { isAdminWallet } from "../services/adminAuth.js";
import { NETWORK } from "../config/network.js";

const router = Router();
const hiddenTable = /(^|_)(wallet_sessions|wallet_auth_nonces|api_keys|api_key|secrets|secret|credentials|sessions|nonces|private_keys|passwords|link_codes)(_|$)/i;
const hiddenColumn = /(token|secret|password|private.?key|signature|credential|api.?key|nonce|raw_data)/i;
const identifier = (value: string) => '"' + value.replace(/"/g, '""') + '"';

router.use(async (req, res, next) => {
  try {
    if (NETWORK.name !== "testnet") return res.status(404).json({ error: "Database inspection is available only on the testnet service." });
    const address = String(req.header("x-wallet-address") ?? "").trim();
    if (!isAddress(address) || !await verifyWalletSession(bearerToken(req.header("authorization")), address)) {
      return res.status(401).json({ error: "A valid owner wallet session is required." });
    }
    if (!isAdminWallet(address)) return res.status(403).json({ error: "Only the owner wallet can inspect the database." });
    return next();
  } catch (error) { return next(error); }
});

router.get("/", async (_req, res, next) => {
  try {
    const result = await database.query<{
      table_name: string; estimated_rows: string; total_bytes: string;
      columns: Array<{ name: string; type: string; nullable: boolean }>;
      indexes: string[];
    }>(`
      SELECT c.relname AS table_name,
             GREATEST(c.reltuples, 0)::bigint::text AS estimated_rows,
             pg_total_relation_size(c.oid)::bigint::text AS total_bytes,
             COALESCE((SELECT json_agg(json_build_object(
               'name', a.attname, 'type', pg_catalog.format_type(a.atttypid, a.atttypmod),
               'nullable', NOT a.attnotnull
             ) ORDER BY a.attnum)
             FROM pg_attribute a
             WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
               AND a.attname !~* '(token|secret|password|private.?key|signature|credential|api.?key|nonce|raw_data)'), '[]'::json) AS columns,
             COALESCE((SELECT array_agg(i.indexname ORDER BY i.indexname)
               FROM pg_indexes i WHERE i.schemaname = n.nspname AND i.tablename = c.relname), ARRAY[]::text[]) AS indexes
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
       ORDER BY c.relname
    `);
    const tables = result.rows.filter(row => !hiddenTable.test(row.table_name));
    return res.json({
      environment: "TESTNET",
      mode: "READ_ONLY",
      databaseEngine: "PostgreSQL (Supabase connection)",
      schema: "public",
      tableCount: tables.length,
      tables: tables.map(row => ({
        name: row.table_name,
        estimatedRows: Number(row.estimated_rows),
        sizeBytes: Number(row.total_bytes),
        columns: row.columns,
        indexes: row.indexes,
      })),
      note: "Row counts are PostgreSQL planner estimates. Sensitive authentication and credential tables are excluded.",
    });
  } catch (error) { return next(error); }
});

router.get("/:table/preview", async (req, res, next) => {
  try {
    const parsed = z.string().regex(/^[a-zA-Z0-9_]{1,63}$/).safeParse(req.params.table);
    if (!parsed.success || hiddenTable.test(parsed.data)) return res.status(400).json({ error: "Invalid or restricted table." });
    const table = parsed.data;
    const exists = await database.query<{ name: string }>(
      "SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=$1 AND c.relkind IN ('r','p')",
      [table],
    );
    if (!exists.rows.length) return res.status(404).json({ error: "Table not found." });
    const cols = await database.query<{ name: string }>(
      "SELECT attname AS name FROM pg_attribute WHERE attrelid = to_regclass($1) AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
      [`public.${table}`],
    );
    const safeColumns = cols.rows.map(row => row.name).filter(name => !hiddenColumn.test(name));
    if (!safeColumns.length) return res.json({ table, columns: [], rows: [], note: "No non-sensitive columns are available for preview." });
    const selected = safeColumns.map(identifier).join(", ");
    const rows = await database.query(
      `SELECT ${selected} FROM public.${identifier(table)} LIMIT 20`,
    );
    return res.json({ table, columns: safeColumns, rows: rows.rows, limit: 20, mode: "READ_ONLY" });
  } catch (error) { return next(error); }
});

export default router;
