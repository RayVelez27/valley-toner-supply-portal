/**
 * Customer-facing data: their catalog, purchase history, and portal orders.
 *
 * Every query here takes customer_id from the signed-in user. That scoping is the
 * security boundary between customers.
 */

import { settings } from "./config";
import { all, one, tx } from "./db";
import { localDate } from "./format";
import type { ShipTo, User } from "./auth";
import { computeTotals, fromCents, lineCents, orderNumber, resolvePrice, toCents } from "./money";

export interface CatalogItem {
  id: number;
  sku: string;
  name: string;
  description: string;
  oem_equivalent: string;
  color: string | null;
  yield_pages: number | null;
  list_price: string;
  contract_price: string | null;
  last_date: string | null;
  last_qty: number | null;
  times: number;
  /** Current price for this customer, as a decimal string. */
  price: string;
  usual_qty: number;
}

/** Products this customer is assigned, has a negotiated price for, or has bought before. */
export async function catalog(customerId: number): Promise<CatalogItem[]> {
  const rows = await all(
    `with hist as (
       select product_id,
              max(txn_date) as last_date,
              (array_agg(qty order by txn_date desc))[1] as last_qty,
              percentile_cont(0.5) within group (order by qty) as median_qty,
              count(*) as times
       from customer_purchases
       where customer_id = $1
       group by product_id
     )
     select p.id, p.sku, p.name, p.description, p.oem_equivalent, p.color, p.yield_pages,
            p.list_price, cp.unit_price as contract_price,
            h.last_date, h.last_qty, h.median_qty, coalesce(h.times, 0) as times
     from products p
     left join customer_prices cp on cp.product_id = p.id and cp.customer_id = $1
     left join hist h on h.product_id = p.id
     where p.active and (h.product_id is not null or cp.product_id is not null
       or exists (select 1 from customer_products a where a.customer_id = $1 and a.product_id = p.id))
     order by h.last_date desc nulls last, p.name`,
    [customerId],
  );
  return rows.map((r) => ({
    ...r,
    price: fromCents(resolvePrice(r.list_price, r.contract_price)),
    usual_qty: Math.max(1, Math.round(Number(r.median_qty ?? 1))),
    last_qty: r.last_qty !== null ? Math.trunc(Number(r.last_qty)) : null,
  })) as CatalogItem[];
}

interface Priced {
  id: number;
  sku: string;
  name: string;
  priceCents: number;
}

async function priced(customerId: number, productIds: number[]): Promise<Map<number, Priced>> {
  const rows = await all(
    `select p.id, p.sku, p.name, p.list_price, cp.unit_price as contract_price
     from products p
     left join customer_prices cp on cp.product_id = p.id and cp.customer_id = $1
     where p.active and p.id = any($2::bigint[])
       -- Same rule as catalog(): only products this customer can see can be ordered.
       and (cp.product_id is not null
         or exists (select 1 from customer_products a where a.customer_id = $1 and a.product_id = p.id)
         or exists (select 1 from customer_purchases h where h.customer_id = $1 and h.product_id = p.id))`,
    [customerId, productIds],
  );
  return new Map(
    rows.map((r) => [r.id, { id: r.id, sku: r.sku, name: r.name, priceCents: resolvePrice(r.list_price, r.contract_price) }]),
  );
}

export interface HistoryLine {
  product_id: number;
  name: string;
  sku: string;
  qty: string | number;
  unit_price: string | number;
}

export interface HistoryEntry {
  kind: "portal" | "qbo";
  id: number | string;
  label: string;
  /** 'YYYY-MM-DD' */
  date: string;
  status: string;
  total: string;
  lines: HistoryLine[];
  reorder: Array<{ id: number; qty: number; name: string; sku: string; price: string }>;
}

/** Past orders: portal orders plus QuickBooks invoices/sales receipts, newest first. */
export async function history(customerId: number, limit = 50): Promise<HistoryEntry[]> {
  const entries: Array<Omit<HistoryEntry, "reorder">> = [];

  const portal = await all(
    `select o.*, coalesce(json_agg(json_build_object(
              'product_id', l.product_id, 'name', l.name, 'sku', l.sku,
              'qty', l.qty, 'unit_price', l.unit_price) order by l.id), '[]') as lines
     from orders o join order_lines l on l.order_id = o.id
     where o.customer_id = $1 and o.status in ('pending_payment', 'paid', 'fulfilled')
     group by o.id order by o.created_at desc limit $2`,
    [customerId, limit],
  );
  const portalTxnIds = new Set(portal.filter((o) => o.qbo_txn_id).map((o) => o.qbo_txn_id));
  for (const o of portal) {
    entries.push({
      kind: "portal",
      id: o.id,
      label: `Order ${orderNumber(o.id)}`,
      date: localDate(o.paid_at ?? o.created_at),
      status: o.status,
      total: o.total,
      lines: o.lines,
    });
  }

  const qboRows = await all(
    `with t as (
       select qbo_txn_type, qbo_txn_id, max(doc_number) as doc_number, max(txn_date) as txn_date
       from purchase_history
       where customer_id = $1
       group by qbo_txn_type, qbo_txn_id
       order by max(txn_date) desc
       limit $2
     )
     select t.*, ph.product_id, ph.qty, ph.unit_price, p.name, p.sku
     from t
     join purchase_history ph on ph.qbo_txn_type = t.qbo_txn_type and ph.qbo_txn_id = t.qbo_txn_id
     join products p on p.id = ph.product_id
     where ph.customer_id = $1
     order by t.txn_date desc, ph.id`,
    [customerId, limit],
  );
  const grouped = new Map<string, Omit<HistoryEntry, "reorder"> & { totalCents: number }>();
  for (const r of qboRows) {
    if (r.qbo_txn_type === "SalesReceipt" && portalTxnIds.has(r.qbo_txn_id)) continue; // already shown as a portal order
    const key = `${r.qbo_txn_type}:${r.qbo_txn_id}`;
    let g = grouped.get(key);
    if (!g) {
      const kind = r.qbo_txn_type === "Invoice" ? "Invoice" : "Sales receipt";
      g = {
        kind: "qbo",
        id: r.qbo_txn_id,
        label: `${kind} ${r.doc_number ?? ""}`.trim(),
        date: r.txn_date,
        status: "completed",
        total: "0.00",
        totalCents: 0,
        lines: [],
      };
      grouped.set(key, g);
    }
    g.lines.push({ product_id: r.product_id, name: r.name, sku: r.sku, qty: r.qty, unit_price: r.unit_price });
    g.totalCents += lineCents(toCents(r.unit_price), r.qty);
  }
  for (const g of grouped.values()) {
    const { totalCents, ...entry } = g;
    entries.push({ ...entry, total: fromCents(totalCents) });
  }

  // Attach current prices so "Reorder" uses today's price, not the historical one.
  const allIds = [...new Set(entries.flatMap((e) => e.lines.map((l) => Number(l.product_id))))].sort((a, b) => a - b);
  const current = allIds.length ? await priced(customerId, allIds) : new Map<number, Priced>();
  const withReorder: HistoryEntry[] = entries.map((e) => ({
    ...e,
    reorder: e.lines
      .filter((l) => current.has(Number(l.product_id)))
      .map((l) => {
        const p = current.get(Number(l.product_id))!;
        return { id: p.id, qty: Math.max(1, Math.round(Number(l.qty))), name: p.name, sku: p.sku, price: fromCents(p.priceCents) };
      }),
  }));
  withReorder.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return withReorder.slice(0, limit);
}

export class CheckoutError extends Error {}

export interface NewOrderLine {
  product_id: number;
  sku: string;
  name: string;
  qty: number;
  unit_price: string;
}

/** Reprice the cart server-side and insert a pending order with line snapshots. */
export async function createOrder(
  user: User,
  cart: Map<number, number>,
  poNumber = "",
  notes = "",
): Promise<{ order: Record<string, any>; lines: NewOrderLine[] }> {
  const customerId = user.customer_id!;
  const prices = await priced(customerId, [...cart.keys()]);
  if ([...cart.keys()].some((pid) => !prices.has(pid))) {
    throw new CheckoutError("Some items in your cart are no longer available. Remove them and try again.");
  }
  const lines: NewOrderLine[] = [...cart.entries()].map(([pid, qty]) => {
    const p = prices.get(pid)!;
    return { product_id: pid, sku: p.sku, name: p.name, qty, unit_price: fromCents(p.priceCents) };
  });
  const totals = computeTotals(
    [...cart.entries()].map(([pid, qty]) => [qty, prices.get(pid)!.priceCents]),
    {
      taxRate: settings.taxRate,
      shippingFlat: toCents(settings.shippingFlat),
      freeShippingOver: toCents(settings.freeShippingOver),
    },
  );
  if (totals.total <= 0) {
    throw new CheckoutError("Order total must be greater than $0. Contact us about pricing for these items.");
  }

  const order = await tx(async (c) => {
    const res = await c.query(
      `insert into orders (customer_id, user_id, po_number, notes, subtotal, shipping, tax, total)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
      [
        customerId, user.id, poNumber.slice(0, 40), notes.slice(0, 1000),
        fromCents(totals.subtotal), fromCents(totals.shipping), fromCents(totals.tax), fromCents(totals.total),
      ],
    );
    const row = res.rows[0];
    await c.query(
      `insert into order_lines (order_id, product_id, sku, name, qty, unit_price)
       select $1, x.product_id, x.sku, x.name, x.qty, x.unit_price
       from jsonb_to_recordset($2::jsonb) as x(product_id bigint, sku text, name text, qty integer, unit_price numeric)`,
      [row.id, JSON.stringify(lines)],
    );
    return row;
  });
  return { order, lines };
}

export interface OrderLine {
  id: number;
  product_id: number;
  sku: string;
  name: string;
  qty: number;
  unit_price: string;
  line_total: string;
  qbo_item_id: string | null;
}

export interface Order {
  id: number;
  number: string;
  customer_id: number;
  user_id: number | null;
  status: string;
  po_number: string;
  notes: string;
  subtotal: string;
  shipping: string;
  tax: string;
  total: string;
  stripe_session_id: string | null;
  stripe_payment_intent: string | null;
  qbo_sync_status: string;
  qbo_txn_id: string | null;
  qbo_sync_attempts: number;
  qbo_sync_error: string | null;
  paid_at: Date | null;
  created_at: Date;
  company_name: string;
  billing_email: string | null;
  ship_to: ShipTo | null;
  qbo_customer_id: string | null;
  user_name: string | null;
  user_email: string | null;
  lines: OrderLine[];
}

/** customerId = null is for admins only. */
export async function getOrder(orderId: number, customerId: number | null = null): Promise<Order | null> {
  if (!Number.isSafeInteger(orderId) || orderId <= 0) return null;
  let sql = `select o.*, c.company_name, c.billing_email, c.ship_to, c.qbo_customer_id,
                    u.name as user_name, u.email as user_email
             from orders o
             join customers c on c.id = o.customer_id
             left join users u on u.id = o.user_id
             where o.id = $1`;
  const params: unknown[] = [orderId];
  if (customerId !== null) {
    sql += " and o.customer_id = $2";
    params.push(customerId);
  }
  const order = await one(sql, params);
  if (!order) return null;
  order.lines = await all(
    `select l.*, p.qbo_item_id from order_lines l join products p on p.id = l.product_id
     where l.order_id = $1 order by l.id`,
    [orderId],
  );
  order.number = orderNumber(order.id);
  return order as Order;
}
