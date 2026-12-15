/**
 * Products managed in the portal: form parsing, saves with a change log, and customer assignment.
 * Saving never talks to Stripe directly: database triggers (migration 003) queue the Stripe sync,
 * and the pages call syncProductSoon() afterwards.
 */

import { one, tx, type Client } from "./db";
import { fromCents, toCents } from "./money";

export const COLORS = ["black", "cyan", "magenta", "yellow"] as const;
export const MAX_PRICE_CENTS = 100_000_00;

export interface ProductInput {
  name: string;
  sku: string;
  description: string;
  list_price: string; // normalized "12.50"
  oem_equivalent: string;
  color: string | null;
  yield_pages: number | null;
  active: boolean;
}

export type FieldErrors = Record<string, string>;

export class ConflictError extends Error {}

/** "$1,234.5" -> "1234.50". Returns null for anything that isn't a valid, sane price. */
export function parsePrice(raw: string): string | null {
  const value = raw.trim().replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{0,2})?$|^\.\d{1,2}$/.test(value)) return null;
  const cents = toCents(value);
  if (cents < 0 || cents > MAX_PRICE_CENTS) return null;
  return fromCents(cents);
}

const text = (form: FormData, key: string, max: number) => String(form.get(key) ?? "").trim().slice(0, max);

export function parseProductForm(form: FormData): { values: ProductInput; errors: FieldErrors } {
  const errors: FieldErrors = {};
  const rawName = String(form.get("name") ?? "").trim();
  const name = rawName.slice(0, 250);
  if (!name) errors.name = "Enter a product name.";
  else if (rawName.length > 250) errors.name = "Keep the name under 250 characters.";

  const rawPrice = text(form, "list_price", 40);
  const list_price = parsePrice(rawPrice);
  if (!rawPrice) errors.list_price = "Enter a list price.";
  else if (list_price === null) errors.list_price = "Enter a price like 49.95 (up to $100,000).";

  const colorRaw = text(form, "color", 20).toLowerCase();
  const color = (COLORS as readonly string[]).includes(colorRaw) ? colorRaw : null;
  if (colorRaw && !color) errors.color = "Pick a color from the list.";

  const yieldRaw = text(form, "yield_pages", 12).replace(/[,\s]/g, "");
  let yield_pages: number | null = null;
  if (yieldRaw) {
    const n = Number(yieldRaw);
    if (!Number.isInteger(n) || n < 1 || n > 1_000_000) errors.yield_pages = "Enter a whole number of pages.";
    else yield_pages = n;
  }

  return {
    values: {
      name,
      sku: text(form, "sku", 60),
      description: text(form, "description", 2000),
      list_price: list_price ?? rawPrice,
      oem_equivalent: text(form, "oem_equivalent", 200),
      color,
      yield_pages,
      active: form.get("active") !== null,
    },
    errors,
  };
}

const LABELS: Record<keyof ProductInput, string> = {
  name: "Name", sku: "SKU", description: "Description", list_price: "List price",
  oem_equivalent: "OEM equivalent", color: "Color", yield_pages: "Page yield", active: "Active",
};

const show = (key: keyof ProductInput, v: unknown): string => {
  if (v === null || v === undefined || v === "") return "";
  if (key === "list_price") return fromCents(toCents(v as string));
  if (key === "active") return v ? "Yes" : "No";
  return String(v);
};

/** Field-by-field changes, keyed by label: {"List price": ["49.95", "52.50"]}. */
export function diffProduct(before: Partial<Record<keyof ProductInput, unknown>>, after: ProductInput): Record<string, [string, string]> {
  const changes: Record<string, [string, string]> = {};
  for (const key of Object.keys(LABELS) as Array<keyof ProductInput>) {
    const a = show(key, before[key]);
    const b = show(key, after[key]);
    if (a !== b) changes[LABELS[key]] = [a, b];
  }
  return changes;
}

/** Another active product already uses this SKU (blank SKUs are fine). */
export async function skuTaken(sku: string, excludeId: number | null = null): Promise<boolean> {
  if (!sku) return false;
  const row = await one(
    "select 1 from products where active and lower(sku) = lower($1) and ($2::bigint is null or id <> $2) limit 1",
    [sku, excludeId],
  );
  return Boolean(row);
}

async function logChange(c: Client, productId: number, userId: number | null, changes: Record<string, unknown>): Promise<void> {
  if (!Object.keys(changes).length) return;
  await c.query("insert into product_changes (product_id, user_id, changes) values ($1, $2, $3)", [productId, userId, JSON.stringify(changes)]);
}

export async function createProduct(v: ProductInput, userId: number): Promise<number> {
  return tx(async (c) => {
    const row = (await c.query(
      `insert into products (sku, name, description, list_price, oem_equivalent, color, yield_pages, active)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [v.sku, v.name, v.description, v.list_price, v.oem_equivalent, v.color, v.yield_pages, v.active],
    )).rows[0];
    await logChange(c, row.id, userId, { Created: ["", `${v.name} at $${v.list_price}`] });
    return row.id as number;
  });
}

/** The edit form's version stamp: the product's last edit time. Customer price changes don't move it. */
export function editVersion(updatedAt: Date | string): string {
  return String(new Date(updatedAt).getTime());
}

/**
 * Save an edit. `expectedVersion` is editVersion() when the admin's form was loaded: if someone
 * else saved the product in between, this throws ConflictError instead of overwriting their change.
 */
export async function updateProduct(id: number, expectedVersion: string, v: ProductInput, userId: number): Promise<boolean> {
  return tx(async (c) => {
    const current = (await c.query("select * from products where id = $1 for update", [id])).rows[0];
    if (!current) throw new ConflictError("This product no longer exists.");
    if (editVersion(current.updated_at) !== expectedVersion) {
      throw new ConflictError("Someone else changed this product while you were editing. Reload to see their changes, then edit again.");
    }
    const changes = diffProduct(current, v);
    if (!Object.keys(changes).length) return false;
    await c.query(
      `update products set sku = $2, name = $3, description = $4, list_price = $5, oem_equivalent = $6,
         color = $7, yield_pages = $8, active = $9, updated_at = now()
       where id = $1`,
      [id, v.sku, v.name, v.description, v.list_price, v.oem_equivalent, v.color, v.yield_pages, v.active],
    );
    await logChange(c, id, userId, changes);
    return true;
  });
}

export async function setActive(id: number, active: boolean, userId: number): Promise<void> {
  await tx(async (c) => {
    const res = await c.query("update products set active = $2, updated_at = now() where id = $1 and active <> $2", [id, active]);
    if (res.rowCount) await logChange(c, id, userId, { Active: [active ? "No" : "Yes", active ? "Yes" : "No"] });
  });
}

/* Customer assignment ------------------------------------------------------------------------ */

/**
 * Assign a customer to a product, optionally at their own price (null = list price).
 * A customer price implies the assignment, so both are written together.
 */
export async function assignCustomer(productId: number, customerId: number, price: string | null, userId: number): Promise<void> {
  await tx(async (c) => {
    const company = (await c.query("select company_name from customers where id = $1", [customerId])).rows[0]?.company_name;
    if (!company) throw new ConflictError("That customer no longer exists.");
    const added = await c.query(
      `insert into customer_products (customer_id, product_id, assigned_by) values ($1, $2, $3)
       on conflict do nothing`,
      [customerId, productId, userId],
    );
    const before = (await c.query(
      "select unit_price from customer_prices where customer_id = $1 and product_id = $2", [customerId, productId],
    )).rows[0]?.unit_price ?? null;
    await writePrice(c, productId, customerId, price, userId);
    const was = before === null ? "List price" : fromCents(toCents(before));
    const now = price === null ? "List price" : price;
    if (added.rowCount) await logChange(c, productId, userId, { [`Assigned to ${company}`]: ["", now] });
    else if (was !== now) await logChange(c, productId, userId, { [`${company} price`]: [was, now] });
  });
}

/** Remove the assignment and any customer price (the customer keeps seeing it only if they've bought it). */
export async function unassignCustomer(productId: number, customerId: number, userId: number): Promise<void> {
  await tx(async (c) => {
    const company = (await c.query("select company_name from customers where id = $1", [customerId])).rows[0]?.company_name ?? `Customer ${customerId}`;
    const a = await c.query("delete from customer_products where customer_id = $1 and product_id = $2", [customerId, productId]);
    const b = await c.query("delete from customer_prices where customer_id = $1 and product_id = $2", [customerId, productId]);
    if (a.rowCount || b.rowCount) await logChange(c, productId, userId, { [`Removed from ${company}`]: ["Assigned", ""] });
  });
}

/** Set or clear (null) one customer's price, skipping no-op writes so Stripe isn't touched needlessly. */
export async function writePrice(c: Client, productId: number, customerId: number, price: string | null, userId: number): Promise<void> {
  if (price === null) {
    await c.query("delete from customer_prices where customer_id = $1 and product_id = $2", [customerId, productId]);
  } else {
    await c.query(
      `insert into customer_prices (customer_id, product_id, unit_price, updated_by) values ($1, $2, $3, $4)
       on conflict (customer_id, product_id) do update
         set unit_price = excluded.unit_price, updated_by = excluded.updated_by, updated_at = now()
         where customer_prices.unit_price is distinct from excluded.unit_price`,
      [customerId, productId, price, userId],
    );
  }
}
