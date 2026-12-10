/**
 * Apply migrations/*.sql in name order, once each.
 *   npm run migrate
 * Runs automatically on production deploys (see netlify.toml). Everything happens in one
 * transaction holding a transaction-level advisory lock, so it also works through a pooler.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { settings } from "../src/lib/config";

export async function migrate(): Promise<string[]> {
  const dir = join(import.meta.dirname, "..", "migrations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const client = new pg.Client({ connectionString: settings.migrationDatabaseUrl });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(7212001)");
    await client.query(
      "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    const done = new Set((await client.query("select name from schema_migrations")).rows.map((r) => r.name));
    for (const f of files) {
      if (done.has(f)) continue;
      await client.query(readFileSync(join(dir, f), "utf8"));
      await client.query("insert into schema_migrations (name) values ($1)", [f]);
      applied.push(f);
    }
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
  return applied;
}

if (import.meta.filename === process.argv[1] || process.argv[1]?.endsWith("migrate.ts")) {
  migrate()
    .then((applied) => console.log("Applied:", applied.length ? applied.join(", ") : "nothing (up to date)"))
    .catch((err) => {
      console.error("Migration failed:", err.message);
      process.exit(1);
    });
}
