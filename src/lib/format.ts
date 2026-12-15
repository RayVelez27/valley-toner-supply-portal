/** Display helpers shared by pages and emails (the old Jinja filters). */

import { TIME_ZONE } from "./config";
import { toCents } from "./money";

const STATUS_LABELS: Record<string, string> = {
  pending_payment: "Awaiting payment",
  paid: "Paid",
  fulfilled: "Fulfilled",
  expired: "Not completed",
  cancelled: "Cancelled",
  completed: "Completed",
};

const usdFormat = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** Dollar amount from a decimal string (e.g. a numeric column). */
export function usd(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "-";
  return usdFormat.format(toCents(value) / 100);
}

/** Dollar amount from integer cents. */
export function usdCents(cents: number): string {
  return usdFormat.format(cents / 100);
}

const dateFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: TIME_ZONE });
const dateOnlyFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const isoDateFormat = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: TIME_ZONE });

/** "Nov 20, 2026". Accepts a Date, an ISO timestamp, or a plain 'YYYY-MM-DD' date. */
export function niceDate(value: Date | string | null | undefined): string {
  if (!value) return "-";
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return dateOnlyFormat.format(new Date(`${value}T00:00:00Z`));
    value = new Date(value);
  }
  if (Number.isNaN(value.getTime())) return "-";
  return dateFormat.format(value);
}

/** 'YYYY-MM-DD' for a moment in time, in the business's time zone. */
export function localDate(value: Date): string {
  return isoDateFormat.format(value);
}

/** Quantities: whole numbers without decimals, otherwise two decimals. */
export function qty(value: string | number): string {
  const n = Number(value);
  return Number.isInteger(n)
    ? n.toLocaleString("en-US")
    : n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function statusLabel(value: string): string {
  if (STATUS_LABELS[value]) return STATUS_LABELS[value];
  const s = value.replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

export function truncate(text: string, length = 80): string {
  if (text.length <= length) return text;
  const cut = text.slice(0, length - 3);
  const space = cut.lastIndexOf(" ");
  return `${space > length * 0.6 ? cut.slice(0, space) : cut}...`;
}

export function initials(nameOrEmail: string): string {
  return nameOrEmail
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Flash messages shown after a redirect with ?ok=<key>. */
export const MESSAGES: Record<string, string> = {
  user_added: "Login added. They can now request a sign-in link.",
  link_sent: "Sign-in link sent.",
  user_updated: "Login updated.",
  prices_saved: "Prices saved.",
  prices_seeded: "Prices filled in from each item's most recent invoice. Review before saving changes.",
  fulfilled: "Order marked fulfilled.",
  sync_queued: "QuickBooks sync ran for this order.",
  qbo_connected: "QuickBooks connected.",
  qbo_disconnected: "QuickBooks disconnected.",
  import_started: "Import started. It runs in steps; keep this page open to speed it up.",
  sync_started: "Sync ran. Results are below.",
  sync_busy: "A sync is already running. Try again in a minute.",
  customer_created: "Customer created. Next, assign the products they can order.",
  customer_saved: "Customer saved.",
  product_created: "Product created and sent to Stripe.",
  product_saved: "Product saved. Stripe is updated automatically.",
  no_changes: "Nothing changed.",
  product_archived: "Product archived here and in Stripe. Customers can no longer order it.",
  product_restored: "Product restored. Customers it's assigned to can order it again.",
  customer_assigned: "Customer assigned.",
  customer_removed: "Customer removed from this product.",
  stripe_synced: "Stripe is up to date.",
  stripe_retry: "Stripe didn't accept the update yet. It will keep retrying; see the error below.",
  stripe_busy: "A Stripe sync for this product is already running. Refresh in a moment.",
};
