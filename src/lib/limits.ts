/**
 * Rate limits and locks kept in Postgres, because serverless functions share no memory.
 */

import { randomUUID } from "node:crypto";
import { exec, one } from "./db";

/** Sliding window: allow at most `limit` hits per `windowSeconds` for this key. */
export async function allow(key: string, limit: number, windowSeconds: number): Promise<boolean> {
  const row = await one<{ ok: boolean }>(
    `with recent as (
       select count(*) as n from rate_hits where key = $1 and at > now() - make_interval(secs => $3)
     ), ins as (
       insert into rate_hits (key) select $1 where (select n from recent) < $2 returning 1
     )
     select exists (select 1 from ins) as ok`,
    [key, limit, windowSeconds],
  );
  return Boolean(row?.ok);
}

export const loginLimit = (key: string) => allow(`login:${key}`, 5, 15 * 60);
export const checkoutLimit = (key: string) => allow(`checkout:${key}`, 10, 60);

export async function pruneRateHits(): Promise<void> {
  await exec("delete from rate_hits where at < now() - interval '1 day'");
}

export class LockBusy extends Error {
  constructor(name: string) {
    super(`${name} is already running`);
  }
}

/**
 * Run fn while holding a named lease. The lease expires on its own after ttlSeconds,
 * so a function that is killed mid-run can't block the next one forever.
 */
export async function withLock<T>(name: string, ttlSeconds: number, fn: () => Promise<T>): Promise<T> {
  const token = randomUUID();
  const got = await one(
    `insert into locks (name, token, expires_at) values ($1, $2, now() + make_interval(secs => $3))
     on conflict (name) do update set token = excluded.token, expires_at = excluded.expires_at
       where locks.expires_at < now()
     returning name`,
    [name, token, ttlSeconds],
  );
  if (!got) throw new LockBusy(name);
  try {
    return await fn();
  } finally {
    await exec("delete from locks where name = $1 and token = $2", [name, token]).catch(() => {});
  }
}
