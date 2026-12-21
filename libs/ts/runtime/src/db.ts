// Database access. Tenant work runs in transactions that set app.tenant_id locally, so forced
// row-level security decides what a service sees (DB-4). Cross-tenant work (the outbox relay, a
// sweeper's listing) runs on a separate pool that switches to svc_maintenance (BYPASSRLS).
import pg from "pg";

// bigint columns are minor units and counters: never let them become imprecise JavaScript numbers.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => BigInt(v));

export type Tx = pg.PoolClient;
export type Pool = pg.Pool;

/**
 * A pool of login connections. With `role`, every session starts as that group role (a startup
 * parameter, so it is in force before the first query): BYPASSRLS is a role attribute that
 * membership does not pass on.
 */
export function newPool(url: string, max: number, onError: (err: Error) => void, role?: "svc_maintenance"): Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...(role === undefined ? {} : { options: `-c role=${role}` }),
  });
  pool.on("error", onError);
  return pool;
}

export interface TxOptions {
  /** One consistent read-only snapshot for the whole transaction (REPEATABLE READ READ ONLY). */
  snapshot?: boolean;
}

/** Runs fn in one transaction with app.tenant_id set for that transaction only. */
export async function inTenant<T>(pool: Pool, tenantID: string, fn: (tx: Tx) => Promise<T>, opts: TxOptions = {}): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query(opts.snapshot === true ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
    // Bounded waits: a stuck lock holder fails this transaction (55P03, retried) instead of
    // holding a consumer partition or an API request forever.
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('lock_timeout', '15s', true), set_config('statement_timeout', '120s', true)",
      [tenantID],
    );
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      broken = true; // never return a connection in an unknown transaction state to the pool
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

/** The SQLSTATE of a database error, or "". */
export function sqlState(err: unknown): string {
  return typeof err === "object" && err !== null && "code" in err && typeof err.code === "string" ? err.code : "";
}

/** The constraint a database error names, or "". */
export function constraintOf(err: unknown): string {
  return typeof err === "object" && err !== null && "constraint" in err && typeof err.constraint === "string"
    ? err.constraint
    : "";
}
