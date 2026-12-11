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

const DB_VARS = ["DATABASE_URL_UNPOOLED", "NETLIFY_DATABASE_URL_UNPOOLED", "DATABASE_URL", "NETLIFY_DATABASE_URL"];

/** A readable reason, including connection errors (which can have an empty message) and the host tried. */
function describe(err: unknown): string {
  const e = err as { message?: string; code?: string; errors?: { message?: string; code?: string }[] };
  const parts = [e?.message, e?.code, ...(e?.errors ?? []).map((x) => x.message)].filter(Boolean);
  let host = "?";
  try {
    host = new URL(settings.migrationDatabaseUrl).host;
  } catch {
    // Not a URL.
  }
  return `${parts.join(" / ") || String(err)} (database host: ${host})`;
}

export async function migrate(): Promise<string[]> {
  if (process.env.NETLIFY && !DB_VARS.some((name) => process.env[name]?.trim())) {
    throw new Error(
      "No database URL is set for this build. In Netlify, add DATABASE_URL and DATABASE_URL_UNPOOLED " +
        "under Project configuration > Environment variables, with the Builds scope and this deploy context.",
    );
  }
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
      console.error("Migration failed:", describe(err));
      process.exit(1);
    });
}
