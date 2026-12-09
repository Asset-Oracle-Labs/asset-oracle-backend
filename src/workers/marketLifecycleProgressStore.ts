export interface LifecycleProgressQueryClient {
  query(sql: string, values?: unknown[]): Promise<unknown>;
}

const PROGRESS_SCHEMA_LOCK = 4_241_000_001;

const PROGRESS_TABLES = [
  "market_lifecycle_refund_progress",
  "market_lifecycle_payout_progress",
] as const;

/**
 * Scope resumable payout/refund cursors to both chain and manager.
 *
 * The old schema keyed rows only by market_id, which collides as soon as two
 * chains (or two managers on one chain) both have a market with the same ID.
 * Existing rows are backfilled to the currently configured chain/manager so
 * the Enugu testnet cursor is preserved during the migration.
 *
 * A session advisory lock makes the one-time PK migration safe when workers
 * for different chains start at the same time against the shared database.
 */
export async function initializeMarketLifecycleProgressStore(
  client: LifecycleProgressQueryClient,
  chainId: number,
  managerAddress: string,
): Promise<void> {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error("Lifecycle progress chainId must be a positive integer.");
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(managerAddress)) {
    throw new Error("Lifecycle progress managerAddress must be a valid EVM address.");
  }

  const manager = managerAddress.toLowerCase();
  await client.query("SELECT pg_advisory_lock($1)", [PROGRESS_SCHEMA_LOCK]);
  try {
    for (const table of PROGRESS_TABLES) {
      await client.query(`
        CREATE TABLE IF NOT EXISTS ${table} (
          chain_id INTEGER NOT NULL,
          manager_address TEXT NOT NULL,
          market_id TEXT NOT NULL,
          next_index INTEGER NOT NULL DEFAULT 0,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (chain_id, manager_address, market_id)
        )
      `);
      await client.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS chain_id INTEGER`);
      await client.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS manager_address TEXT`);
      await client.query(
        `UPDATE ${table} SET chain_id = $1, manager_address = $2 WHERE chain_id IS NULL OR manager_address IS NULL`,
        [chainId, manager],
      );
      await client.query(`ALTER TABLE ${table} ALTER COLUMN chain_id SET NOT NULL`);
      await client.query(`ALTER TABLE ${table} ALTER COLUMN manager_address SET NOT NULL`);
      await client.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${table}_pkey`);
      await client.query(
        `ALTER TABLE ${table} ADD CONSTRAINT ${table}_pkey PRIMARY KEY (chain_id, manager_address, market_id)`,
      );
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [PROGRESS_SCHEMA_LOCK]);
  }
}
