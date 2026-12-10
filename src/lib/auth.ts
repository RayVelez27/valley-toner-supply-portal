/** Passwordless login (email magic link), signed session cookie, and access helpers. */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { AstroCookies } from "astro";
import { settings } from "./config";
import { exec, one } from "./db";

export const COOKIE = "vts_session";
const SESSION_MAX_AGE = 30 * 24 * 3600;
export const TOKEN_MINUTES = 15;

export interface ShipTo {
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  postal_code?: string;
}

export interface User {
  id: number;
  email: string;
  name: string;
  role: "customer" | "admin";
  customer_id: number | null;
  company_name: string | null;
  ship_to: ShipTo | null;
  billing_email: string | null;
  stripe_customer_id: string | null;
  qbo_customer_id: string | null;
}

function secret(): string {
  if (settings.sessionSecret) return settings.sessionSecret;
  if (settings.secureCookies) throw new Error("SESSION_SECRET must be set in production.");
  return "dev-only-session-secret-do-not-use-in-production";
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function findLoginUser(email: string): Promise<User | null> {
  return one<User>(
    `select u.* from users u
     left join customers c on c.id = u.customer_id
     where lower(u.email) = lower($1) and u.active
       and (u.role = 'admin' or c.active)`,
    [email.trim()],
  );
}

export async function createLoginLink(userId: number): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await exec(
    "insert into login_tokens (token_hash, user_id, expires_at) values ($1, $2, now() + make_interval(mins => $3))",
    [hashToken(token), userId, TOKEN_MINUTES],
  );
  return `${settings.baseUrl}/login/verify?token=${token}`;
}

/**
 * Single use: the token is burned when the user presses "Sign in" (a POST),
 * so email link scanners that pre-fetch the GET link don't use it up.
 */
export async function consumeLoginToken(token: string): Promise<User | null> {
  const row = await one<{ user_id: number }>(
    "update login_tokens set used_at = now() " +
      "where token_hash = $1 and used_at is null and expires_at > now() returning user_id",
    [hashToken(token)],
  );
  if (!row) return null;
  await exec("update users set last_login_at = now() where id = $1", [row.user_id]);
  return loadUser(row.user_id);
}

export async function tokenIsValid(token: string): Promise<boolean> {
  const row = await one(
    "select 1 from login_tokens where token_hash = $1 and used_at is null and expires_at > now()",
    [hashToken(token)],
  );
  return row !== null;
}

export async function loadUser(userId: number): Promise<User | null> {
  return one<User>(
    `select u.id, u.email, u.name, u.role, u.customer_id,
            c.company_name, c.ship_to, c.billing_email, c.stripe_customer_id, c.qbo_customer_id
     from users u
     left join customers c on c.id = u.customer_id
     where u.id = $1 and u.active and (u.role = 'admin' or c.active)`,
    [userId],
  );
}

function sign(payload: string): string {
  return createHmac("sha256", secret()).update(`vts-session:${payload}`).digest("base64url");
}

export function sessionCookieValue(userId: number, issuedAt = Math.floor(Date.now() / 1000)): string {
  const payload = `${userId}.${issuedAt}`;
  return `${payload}.${sign(payload)}`;
}

/** Returns the user id from a cookie value, or null if it is forged, malformed or expired. */
export function readSessionCookie(raw: string | undefined): number | null {
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 3) return null;
  const [uid, issued, sig] = parts;
  const expected = Buffer.from(sign(`${uid}.${issued}`));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const age = Math.floor(Date.now() / 1000) - Number(issued);
  if (!Number.isFinite(age) || age < 0 || age > SESSION_MAX_AGE) return null;
  const id = Number(uid);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function setSession(cookies: AstroCookies, userId: number): void {
  cookies.set(COOKIE, sessionCookieValue(userId), {
    maxAge: SESSION_MAX_AGE,
    httpOnly: true,
    secure: settings.secureCookies,
    sameSite: "lax",
    path: "/",
  });
}

export function clearSession(cookies: AstroCookies): void {
  cookies.delete(COOKIE, { path: "/" });
}

export async function currentUser(cookies: AstroCookies): Promise<User | null> {
  const id = readSessionCookie(cookies.get(COOKIE)?.value);
  return id ? loadUser(id) : null;
}

/** Only allow same-site relative paths as post-login destinations. */
export function safeNext(url: string | null | undefined, fallback: string): string {
  if (url && url.startsWith("/") && !url.startsWith("//") && !url.includes("\\")) return url;
  return fallback;
}
