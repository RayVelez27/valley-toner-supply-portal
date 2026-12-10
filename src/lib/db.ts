/** Tiny Postgres layer: one small pool per function instance and a few helpers. Plain SQL, no ORM. */

import pg from "pg";
import { settings } from "./config";

// Type handling: ids and counts as numbers, dates as 'YYYY-MM-DD' text, numeric left as exact text.
pg.types.setTypeParser(20, (v) => Number(v)); // int8 / bigint / count(*)
pg.types.setTypeParser(1082, (v) => v); // date

export type Row = Record<string, any>;
export type Client = pg.PoolClient;

let pool: pg.Pool | null = null;

function getPool(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: settings.databaseUrl,
      // Serverless: each function instance only needs a couple of connections.
      max: 3,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 10_000,
    });
    // A connection dropped while the function was frozen must not crash the process.
    pool.on("error", (err) => console.warn("Postgres pool error:", err.message));
  }
  return pool;
}

export async function all<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
  const res = await getPool().query(sql, params);
  return res.rows as T[];
}

export async function one<T = Row>(sql: string, params: unknown[] = []): Promise<T | null> {
  const res = await getPool().query(sql, params);
  return (res.rows[0] as T) ?? null;
}

export async function exec(sql: string, params: unknown[] = []): Promise<number> {
  const res = await getPool().query(sql, params);
  return res.rowCount ?? 0;
}

/** Run fn inside a transaction on one connection. Commits on success, rolls back on error. */
export async function tx<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const c = await getPool().connect();
  try {
    await c.query("begin");
    const result = await fn(c);
    await c.query("commit");
    return result;
  } catch (err) {
    await c.query("rollback").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

export async function getSetting(key: string): Promise<string | null> {
  const row = await one<{ value: string }>("select value from settings where key = $1", [key]);
  return row ? row.value : null;
}

export async function setSetting(key: string, value: string | null): Promise<void> {
  if (value === null) {
    await exec("delete from settings where key = $1", [key]);
  } else {
    await exec(
      "insert into settings (key, value) values ($1, $2) " +
        "on conflict (key) do update set value = excluded.value, updated_at = now()",
      [key, value],
    );
  }
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
