/**
 * Pure money math in integer cents. No database or network access, so it is easy to test.
 * Values from Postgres `numeric` columns arrive as exact decimal strings.
 */

export const MAX_QTY = 999;
export const MAX_LINES = 100;

/** Round a decimal string or number to whole cents, halves away from zero (like ROUND_HALF_UP). */
export function toCents(value: string | number | null | undefined): number {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Not a number: ${value}`);
    const scaled = Number((Math.abs(value) * 100).toFixed(6));
    return Math.sign(value) * Math.floor(scaled + 0.5);
  }
  const s = value.trim();
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) throw new Error(`Not a number: ${value}`);
  const sign = m[1] === "-" ? -1 : 1;
  const frac = (m[3] ?? "").padEnd(3, "0");
  let cents = Number(m[2] || "0") * 100 + Number(frac.slice(0, 2));
  if (Number(frac[2]) >= 5) cents += 1;
  return cents === 0 ? 0 : sign * cents;
}

/** Cents to a plain decimal string ("89.95"), as stored in numeric(10, 2) columns. */
export function fromCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.round(cents));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/** Cents times a (possibly fractional) quantity, rounded to cents. */
export function lineCents(unitCents: number, qty: string | number): number {
  return toCents((unitCents * Number(qty)) / 100);
}

/** Negotiated customer price wins; otherwise the product's list price. */
export function resolvePrice(listPrice: string | number | null, contractPrice: string | number | null): number {
  return toCents(contractPrice !== null && contractPrice !== undefined ? contractPrice : listPrice);
}

/** round_half_up(cents * rate) with the rate given as a decimal string, using exact integer math. */
export function applyRate(cents: number, rate: string): number {
  const m = /^\s*(\d*)(?:\.(\d*))?\s*$/.exec(rate);
  if (!m) throw new Error(`Invalid rate: ${rate}`);
  const fracDigits = m[2] ?? "";
  const num = BigInt((m[1] || "0") + fracDigits);
  const den = 10n ** BigInt(fracDigits.length);
  const product = BigInt(cents) * num;
  return Number((2n * product + den) / (2n * den));
}

export interface Totals {
  subtotal: number;
  shipping: number;
  tax: number;
  total: number;
}

/** lines: [qty, unit price in cents]. Tax applies to goods only, not to shipping. All values in cents. */
export function computeTotals(
  lines: Array<[number, number]>,
  opts: { taxRate?: string; shippingFlat?: number; freeShippingOver?: number } = {},
): Totals {
  const { taxRate = "0", shippingFlat = 0, freeShippingOver = 0 } = opts;
  const subtotal = lines.reduce((sum, [qty, price]) => sum + price * qty, 0);
  const shipping = subtotal === 0 || (freeShippingOver > 0 && subtotal >= freeShippingOver) ? 0 : shippingFlat;
  const tax = applyRate(subtotal, taxRate);
  return { subtotal, shipping, tax, total: subtotal + shipping + tax };
}

function toInt(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && /^\s*[+-]?\d+\s*$/.test(v)) return parseInt(v, 10);
  throw new Error("bad int");
}

/**
 * Parse the cart JSON posted by the browser: [{"id": 12, "qty": 3}, ...].
 * Only product ids and quantities are trusted. Prices from the browser are ignored.
 * Returns product id -> qty, in the order first seen. Throws Error on anything malformed.
 */
export function parseCart(raw: string): Map<number, number> {
  let data: unknown;
  try {
    data = JSON.parse(raw || "[]");
  } catch {
    throw new Error("Cart data is not valid.");
  }
  if (!Array.isArray(data)) throw new Error("Cart data is not valid.");
  const cart = new Map<number, number>();
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Cart data is not valid.");
    let pid: number;
    let qty: number;
    try {
      pid = toInt((item as any).id);
      qty = toInt((item as any).qty);
    } catch {
      throw new Error("Cart data is not valid.");
    }
    if (pid <= 0 || qty <= 0) throw new Error("Cart quantities must be at least 1.");
    cart.set(pid, Math.min((cart.get(pid) ?? 0) + qty, MAX_QTY));
  }
  if (cart.size === 0) throw new Error("Your cart is empty.");
  if (cart.size > MAX_LINES) throw new Error(`Orders are limited to ${MAX_LINES} different items.`);
  return cart;
}

/** Human-facing order number, also used as the QuickBooks DocNumber. */
export function orderNumber(orderId: number): string {
  return `W${10000 + orderId}`;
}
