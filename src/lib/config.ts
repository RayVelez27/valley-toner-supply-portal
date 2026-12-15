/**
 * Settings from environment variables. Netlify sets them in production; locally they come from
 * .env.local (written by `neon init` / `neon env pull`) and .env. Neither file overrides a variable
 * already set, so .env.local wins over .env and the real environment wins over both.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";

for (const name of [".env.local", ".env"]) {
  const envFile = resolve(process.cwd(), name);
  if (!existsSync(envFile)) continue;
  try {
    process.loadEnvFile(envFile);
  } catch {
    // A malformed env file shouldn't stop the app; missing settings are reported where they're used.
  }
}

function env(name: string, fallback = ""): string {
  return (process.env[name] ?? fallback).trim();
}

const baseUrl = env("BASE_URL", env("URL", "http://localhost:4321")).replace(/\/+$/, "");

export const settings = {
  baseUrl,
  /** Runtime queries. Netlify DB sets NETLIFY_DATABASE_URL; any Postgres URL works. */
  databaseUrl: env("DATABASE_URL") || env("NETLIFY_DATABASE_URL") || "postgresql://vts:vts@localhost:5432/vts_portal",
  /** Migrations want a direct (unpooled) connection when one is available. */
  migrationDatabaseUrl:
    env("DATABASE_URL_UNPOOLED") || env("NETLIFY_DATABASE_URL_UNPOOLED") || env("DATABASE_URL") || env("NETLIFY_DATABASE_URL") ||
    "postgresql://vts:vts@localhost:5432/vts_portal",

  sessionSecret: env("SESSION_SECRET"),
  tokenEncryptionKey: env("TOKEN_ENCRYPTION_KEY"),

  stripeSecretKey: env("STRIPE_SECRET_KEY"),
  stripeWebhookSecret: env("STRIPE_WEBHOOK_SECRET"),

  /** QuickBooks is "coming soon": everything QuickBooks stays off until QBO_ENABLED=true. */
  qboFlag: env("QBO_ENABLED").toLowerCase() === "true",
  qboClientId: env("QBO_CLIENT_ID"),
  qboClientSecret: env("QBO_CLIENT_SECRET"),
  qboEnv: env("QBO_ENV", "sandbox"),
  qboDepositAccountId: env("QBO_DEPOSIT_ACCOUNT_ID"),
  qboShippingItemId: env("QBO_SHIPPING_ITEM_ID"),
  qboTaxCodeId: env("QBO_TAX_CODE_ID"),

  resendApiKey: env("RESEND_API_KEY"),
  mailFrom: env("MAIL_FROM", "Valley Toner Supply <orders@notifications.ecotonerusa.com>"),
  orderNotifyTo: env("ORDER_NOTIFY_TO", "valleytoner@gmail.com").split(",").map((s) => s.trim()).filter(Boolean),

  /**
   * TEST_LOGIN=true shows one-click "test admin" / "test customer" buttons on the sign-in page,
   * skipping email. Only the two accounts in src/lib/test-login.ts can be used. Turn off before launch.
   */
  testLogin: env("TEST_LOGIN").toLowerCase() === "true",

  /** Decimal string, e.g. "0.0798". Kept as text so tax math stays exact. */
  taxRate: env("TAX_RATE", "0") || "0",
  shippingFlat: env("SHIPPING_FLAT", "0") || "0",
  freeShippingOver: env("FREE_SHIPPING_OVER", "0") || "0",

  get secureCookies(): boolean {
    return this.baseUrl.startsWith("https://");
  },
  get qboRedirectUri(): string {
    return `${this.baseUrl}/qbo/callback`;
  },
  get qboConfigured(): boolean {
    return Boolean(this.qboClientId && this.qboClientSecret && this.tokenEncryptionKey);
  },
  /** QuickBooks features are switched on and have the keys they need. */
  get qboEnabled(): boolean {
    return this.qboFlag && this.qboConfigured;
  },
  get stripeConfigured(): boolean {
    return Boolean(this.stripeSecretKey);
  },
};

export const TIME_ZONE = "America/Los_Angeles";
