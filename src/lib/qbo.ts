/**
 * QuickBooks Online: OAuth2 connection, import, change polling (CDC), and order push.
 *
 * Plain REST over fetch. Tokens are stored AES-256-GCM encrypted in the `settings` table.
 * Serverless functions only run for seconds, so the full import is a resumable job that
 * processes one page at a time (see startImport / stepImport).
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { settings } from "./config";
import { all, exec, getSetting, setSetting, tx } from "./db";
import { localDate } from "./format";
import { fromCents, lineCents, orderNumber, toCents } from "./money";

const AUTH_URL = "https://appcenter.intuit.com/connect/oauth2";
const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
const SCOPE = "com.intuit.quickbooks.accounting";
const MINOR_VERSION = "75";
const LIST_PAGE = 1000;
const TXN_PAGE = 250;
const CDC_MAX_DAYS = 29; // QuickBooks CDC looks back at most 30 days

export const TOKEN_KEY = "qbo_tokens";
export const LAST_SYNC_KEY = "qbo_last_sync";
export const ERROR_KEY = "qbo_last_error";
export const IMPORT_KEY = "qbo_import_job";
export const QBO_STATE_COOKIE = "vts_qbo_state";

const UPSERT_SETTING =
  "insert into settings (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value, updated_at = now()";

export class QBOError extends Error {}
export class QBONotConnected extends QBOError {}

// ---------------------------------------------------------------- token storage

interface Tokens {
  realm_id: string;
  access_token: string;
  refresh_token: string;
  access_expires_at: string;
  refresh_expires_at: string;
}

function key(): Buffer {
  if (!settings.tokenEncryptionKey) throw new QBOError("TOKEN_ENCRYPTION_KEY is not set.");
  return createHash("sha256").update(settings.tokenEncryptionKey).digest();
}

function encrypt(text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return `v1:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url")}`;
}

function decrypt(raw: string): string | null {
  try {
    if (!raw.startsWith("v1:")) return null;
    const buf = Buffer.from(raw.slice(3), "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key(), buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
  } catch (err) {
    if (err instanceof QBOError) throw err;
    console.error("Stored QuickBooks tokens could not be decrypted (TOKEN_ENCRYPTION_KEY changed?)");
    return null;
  }
}

function parseTokens(raw: string | null | undefined): Tokens | null {
  if (!raw) return null;
  const text = decrypt(raw);
  return text ? (JSON.parse(text) as Tokens) : null;
}

async function loadTokens(): Promise<Tokens | null> {
  return parseTokens(await getSetting(TOKEN_KEY));
}

function tokenRecord(tok: Record<string, any>, realmId: string): Tokens {
  const now = Date.now();
  return {
    realm_id: realmId,
    access_token: tok.access_token,
    refresh_token: tok.refresh_token,
    access_expires_at: new Date(now + Number(tok.expires_in ?? 3600) * 1000).toISOString(),
    refresh_expires_at: new Date(now + Number(tok.x_refresh_token_expires_in ?? 8_640_000) * 1000).toISOString(),
  };
}

// ---------------------------------------------------------------- connection

export interface ImportJob {
  phase: "Customer" | "Item" | "Invoice" | "SalesReceipt";
  start: number;
  since: string;
  started: string;
  updated: string;
  counts: { customers: number; items: number; transactions: number; lines: number };
  error?: string | null;
}

export interface QboStatus {
  configured: boolean;
  connected: boolean;
  realmId: string | null;
  refreshExpiresAt: string | null;
  lastSync: string | null;
  lastError: string | null;
  environment: string;
  importJob: ImportJob | null;
}

/** Connection summary for the admin page. */
export async function status(): Promise<QboStatus> {
  const tokens = settings.qboConfigured ? await loadTokens() : null;
  return {
    configured: settings.qboConfigured,
    connected: Boolean(tokens),
    realmId: tokens?.realm_id ?? null,
    refreshExpiresAt: tokens?.refresh_expires_at ?? null,
    lastSync: await getSetting(LAST_SYNC_KEY),
    lastError: await getSetting(ERROR_KEY),
    environment: settings.qboEnv,
    importJob: await getImportJob(),
  };
}

export async function isConnected(): Promise<boolean> {
  return settings.qboConfigured && (await loadTokens()) !== null;
}

function apiBase(): string {
  return settings.qboEnv === "production" ? "https://quickbooks.api.intuit.com" : "https://sandbox-quickbooks.api.intuit.com";
}

export function authorizeUrl(state: string): string {
  const q = new URLSearchParams({
    client_id: settings.qboClientId,
    response_type: "code",
    scope: SCOPE,
    redirect_uri: settings.qboRedirectUri,
    state,
  });
  return `${AUTH_URL}?${q}`;
}

function basicAuth(): string {
  return `Basic ${Buffer.from(`${settings.qboClientId}:${settings.qboClientSecret}`).toString("base64")}`;
}

function tokenRequest(data: Record<string, string>): Promise<Response> {
  return fetch(TOKEN_URL, {
    method: "POST",
    headers: { Authorization: basicAuth(), Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(data),
    signal: AbortSignal.timeout(20_000),
  });
}

export async function exchangeCode(code: string, realmId: string): Promise<void> {
  const r = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: settings.qboRedirectUri });
  if (r.status !== 200) throw new QBOError(`QuickBooks connection failed (${r.status}): ${(await r.text()).slice(0, 300)}`);
  await setSetting(TOKEN_KEY, encrypt(JSON.stringify(tokenRecord(await r.json(), realmId))));
  await setSetting(ERROR_KEY, null);
}

export async function disconnect(): Promise<void> {
  const tokens = settings.qboConfigured ? await loadTokens() : null;
  if (tokens) {
    try {
      await fetch(REVOKE_URL, {
        method: "POST",
        headers: { Authorization: basicAuth(), Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ token: tokens.refresh_token }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      console.warn("Token revoke call failed; clearing local tokens anyway");
    }
  }
  await setSetting(TOKEN_KEY, null);
  await setSetting(IMPORT_KEY, null);
}

async function notifyDisconnected(): Promise<void> {
  const { sendAdminAlert } = await import("./email");
  try {
    await sendAdminAlert(
      "QuickBooks disconnected",
      "The portal lost its QuickBooks connection. New orders will queue until an admin " +
        `reconnects at ${settings.baseUrl}/admin/qbo.`,
    );
  } catch (err) {
    console.error("Could not send disconnect alert", err); // alerting must never break the caller
  }
}

/**
 * A valid access token. Refreshing happens under a row lock on the stored tokens, because
 * QuickBooks may rotate the refresh token: two functions refreshing at once would leave
 * one of them holding a dead token.
 */
async function access(forceRefresh = false, failedToken?: string): Promise<Tokens> {
  const soon = () => Date.now() + 5 * 60_000;
  if (!forceRefresh) {
    const tokens = await loadTokens();
    if (!tokens) throw new QBONotConnected("QuickBooks is not connected.");
    if (new Date(tokens.access_expires_at).getTime() > soon()) return tokens;
  }

  let lost = false;
  const result = await tx(async (c) => {
    const row = (await c.query("select value from settings where key = $1 for update", [TOKEN_KEY])).rows[0];
    const tokens = parseTokens(row?.value);
    if (!tokens) return null;
    const fresh = new Date(tokens.access_expires_at).getTime() > soon();
    // Someone else may have refreshed while we waited for the lock.
    if (fresh && (!forceRefresh || tokens.access_token !== failedToken)) return tokens;

    const r = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    if (r.status !== 200) {
      const text = await r.text();
      if (text.includes("invalid_grant")) {
        await c.query("delete from settings where key = $1", [TOKEN_KEY]);
        await c.query(UPSERT_SETTING, [ERROR_KEY, "QuickBooks connection expired or was revoked. Reconnect it."]);
        lost = true;
        return null;
      }
      throw new QBOError(`Token refresh failed (${r.status}): ${text.slice(0, 300)}`);
    }
    const next = tokenRecord(await r.json(), tokens.realm_id);
    await c.query(UPSERT_SETTING, [TOKEN_KEY, encrypt(JSON.stringify(next))]);
    return next;
  });
  if (lost) {
    await notifyDisconnected();
    throw new QBONotConnected("QuickBooks connection expired. An admin needs to reconnect.");
  }
  if (!result) throw new QBONotConnected("QuickBooks is not connected.");
  return result;
}

export async function api(
  method: string,
  path: string,
  opts: { params?: Record<string, string>; body?: unknown; timeoutMs?: number } = {},
): Promise<any> {
  let tokens = await access();
  let r: Response | null = null;
  for (const attempt of [1, 2]) {
    const url = new URL(`${apiBase()}/v3/company/${tokens.realm_id}/${path}`);
    for (const [k, v] of Object.entries({ minorversion: MINOR_VERSION, ...opts.params })) url.searchParams.set(k, v);
    r = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: "application/json",
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 25_000),
    });
    if (r.status === 401 && attempt === 1) {
      tokens = await access(true, tokens.access_token);
      continue;
    }
    break;
  }
  if (!r!.ok) throw new QBOError(`QuickBooks ${r!.status} on ${path}: ${(await r!.text()).slice(0, 500)}`);
  return r!.json();
}

async function queryPage(entity: string, where: string, start: number, size: number): Promise<any[]> {
  const q = `select * from ${entity} ${where} startposition ${start} maxresults ${size}`;
  const data = await api("GET", "query", { params: { query: q } });
  return data?.QueryResponse?.[entity] ?? [];
}

// ---------------------------------------------------------------- import helpers

function addr(a: Record<string, any> | null | undefined): Record<string, string> {
  if (!a) return {};
  const out: Record<string, string> = {};
  const map: Record<string, unknown> = {
    line1: a.Line1, line2: a.Line2, city: a.City, state: a.CountrySubDivisionCode, postal_code: a.PostalCode,
  };
  for (const [k, v] of Object.entries(map)) if (v) out[k] = String(v);
  return out;
}

function dedupe<T extends { Id: string }>(list: T[]): T[] {
  return [...new Map(list.map((x) => [String(x.Id), x])).values()];
}

export async function upsertCustomers(list: any[]): Promise<void> {
  const rows = dedupe(list).map((c) => ({
    qbo_customer_id: String(c.Id),
    company_name: c.CompanyName || c.DisplayName || `Customer ${c.Id}`,
    billing_email: c.PrimaryEmailAddr?.Address ?? null,
    ship_to: addr(c.ShipAddr || c.BillAddr),
    active: c.Active ?? true,
  }));
  if (!rows.length) return;
  await exec(
    `insert into customers (qbo_customer_id, company_name, billing_email, ship_to, active)
     select x.qbo_customer_id, x.company_name, x.billing_email, x.ship_to, x.active
     from jsonb_to_recordset($1::jsonb) as x(qbo_customer_id text, company_name text, billing_email text, ship_to jsonb, active boolean)
     on conflict (qbo_customer_id) do update set
       company_name = excluded.company_name, billing_email = excluded.billing_email,
       ship_to = excluded.ship_to, active = excluded.active, updated_at = now()`,
    [JSON.stringify(rows)],
  );
}

export async function upsertItems(list: any[]): Promise<void> {
  // Services, categories and bundles aren't reorderable products.
  const rows = dedupe(list)
    .filter((i) => i.Type === "Inventory" || i.Type === "NonInventory")
    .map((i) => ({
      qbo_item_id: String(i.Id),
      sku: i.Sku || "",
      name: i.Name || `Item ${i.Id}`,
      description: String(i.Description || "").slice(0, 500),
      list_price: fromCents(toCents(i.UnitPrice ?? 0)),
      active: i.Active ?? true,
    }));
  if (!rows.length) return;
  await exec(
    `insert into products (qbo_item_id, sku, name, description, list_price, active)
     select x.qbo_item_id, x.sku, x.name, x.description, x.list_price, x.active
     from jsonb_to_recordset($1::jsonb) as x(qbo_item_id text, sku text, name text, description text, list_price numeric, active boolean)
     on conflict (qbo_item_id) do update set
       sku = excluded.sku, name = excluded.name, description = excluded.description,
       list_price = excluded.list_price, active = excluded.active, updated_at = now()`,
    [JSON.stringify(rows)],
  );
}

function* salesLines(lines: any[] | undefined): Generator<any> {
  for (const line of lines ?? []) {
    if (line?.DetailType === "SalesItemLineDetail") yield line;
    else if (line?.DetailType === "GroupLineDetail") yield* salesLines(line.GroupLineDetail?.Line);
  }
}

export interface HistoryRow {
  product_id: number;
  line_id: string;
  qty: string;
  unit_price: string;
}

/** Turn a QuickBooks Invoice/SalesReceipt into purchase_history rows (pure function). */
export function extractHistoryLines(txn: any, productIds: Map<string, number>): HistoryRow[] {
  const out: HistoryRow[] = [];
  for (const line of salesLines(txn?.Line)) {
    const d = line.SalesItemLineDetail ?? {};
    const pid = productIds.get(String(d.ItemRef?.value ?? ""));
    const qty = Number(d.Qty ?? 0);
    if (!pid || !(qty > 0)) continue;
    const unitCents = d.UnitPrice !== undefined && d.UnitPrice !== null ? toCents(d.UnitPrice) : toCents(Number(line.Amount ?? 0) / qty);
    out.push({ product_id: pid, line_id: String(line.Id || out.length), qty: String(qty), unit_price: fromCents(unitCents) });
  }
  return out;
}

async function loadMaps(): Promise<[Map<string, number>, Map<string, number>]> {
  const customers = await all("select id, qbo_customer_id from customers where qbo_customer_id is not null");
  const products = await all("select id, qbo_item_id from products where qbo_item_id is not null");
  return [
    new Map(customers.map((r) => [r.qbo_customer_id, r.id])),
    new Map(products.map((r) => [r.qbo_item_id, r.id])),
  ];
}

/** Replace the stored lines of these transactions. Returns how many lines were written. */
async function replaceTxns(kind: string, txns: any[], customers: Map<string, number>, products: Map<string, number>): Promise<number> {
  if (!txns.length) return 0;
  const rows: Record<string, unknown>[] = [];
  for (const txn of dedupe(txns)) {
    const customerId = customers.get(String(txn.CustomerRef?.value ?? ""));
    if (!customerId) continue;
    for (const l of extractHistoryLines(txn, products)) {
      rows.push({
        customer_id: customerId, product_id: l.product_id, qbo_txn_type: kind, qbo_txn_id: String(txn.Id),
        qbo_line_id: l.line_id, doc_number: txn.DocNumber ?? null, txn_date: txn.TxnDate, qty: l.qty, unit_price: l.unit_price,
      });
    }
  }
  await tx(async (c) => {
    await c.query("delete from purchase_history where qbo_txn_type = $1 and qbo_txn_id = any($2::text[])", [
      kind, txns.map((t) => String(t.Id)),
    ]);
    if (rows.length) {
      await c.query(
        `insert into purchase_history
           (customer_id, product_id, qbo_txn_type, qbo_txn_id, qbo_line_id, doc_number, txn_date, qty, unit_price)
         select x.customer_id, x.product_id, x.qbo_txn_type, x.qbo_txn_id, x.qbo_line_id, x.doc_number, x.txn_date, x.qty, x.unit_price
         from jsonb_to_recordset($1::jsonb) as x(customer_id bigint, product_id bigint, qbo_txn_type text, qbo_txn_id text,
           qbo_line_id text, doc_number text, txn_date date, qty numeric, unit_price numeric)
         on conflict do nothing`,
        [JSON.stringify(rows)],
      );
    }
  });
  return rows.length;
}

// ---------------------------------------------------------------- full import (resumable)

const PHASES: ImportJob["phase"][] = ["Customer", "Item", "Invoice", "SalesReceipt"];

export async function getImportJob(): Promise<ImportJob | null> {
  const raw = await getSetting(IMPORT_KEY);
  return raw ? (JSON.parse(raw) as ImportJob) : null;
}

/** Queue a full import. Safe to re-run: everything is matched by QuickBooks id. */
export async function startImport(months = 24): Promise<void> {
  const since = new Date(Date.now() - months * 31 * 86_400_000);
  const now = new Date().toISOString();
  const job: ImportJob = {
    phase: "Customer", start: 1, since: localDate(since), started: now, updated: now,
    counts: { customers: 0, items: 0, transactions: 0, lines: 0 },
  };
  await setSetting(IMPORT_KEY, JSON.stringify(job));
}

/**
 * Import pages until the deadline (epoch ms) passes. Progress is saved after every page,
 * so the next call carries on where this one stopped. Returns null once the import is done.
 */
export async function stepImport(deadline: number): Promise<ImportJob | null> {
  const job = await getImportJob();
  if (!job) return null;
  let maps: [Map<string, number>, Map<string, number>] | null = null;
  try {
    while (Date.now() < deadline) {
      const isTxn = job.phase === "Invoice" || job.phase === "SalesReceipt";
      const size = isTxn ? TXN_PAGE : LIST_PAGE;
      const where = isTxn ? `where TxnDate >= '${job.since}'` : "where Active in (true, false)";
      const batch = await queryPage(job.phase, where, job.start, size);
      if (job.phase === "Customer") {
        await upsertCustomers(batch);
        job.counts.customers += batch.length;
      } else if (job.phase === "Item") {
        await upsertItems(batch);
        job.counts.items += batch.length;
      } else {
        maps ??= await loadMaps();
        job.counts.lines += await replaceTxns(job.phase, batch, maps[0], maps[1]);
        job.counts.transactions += batch.length;
      }
      if (batch.length < size) {
        const next = PHASES.indexOf(job.phase) + 1;
        if (next >= PHASES.length) {
          await setSetting(LAST_SYNC_KEY, job.started);
          await setSetting(ERROR_KEY, null);
          await setSetting(IMPORT_KEY, null);
          console.info("QuickBooks import done", job.counts);
          return null;
        }
        job.phase = PHASES[next];
        job.start = 1;
      } else {
        job.start += size;
      }
      job.error = null;
      job.updated = new Date().toISOString();
      await setSetting(IMPORT_KEY, JSON.stringify(job));
    }
    return job;
  } catch (err) {
    if (!(err instanceof QBONotConnected)) {
      const message = err instanceof Error ? err.message : String(err);
      job.error = message.slice(0, 500);
      await setSetting(IMPORT_KEY, JSON.stringify(job));
      await setSetting(ERROR_KEY, `Import failed: ${message}`.slice(0, 1000));
    }
    throw err;
  }
}

/**
 * Incremental sync via Change Data Capture. Continues a running import instead, and
 * starts a full import when there is no recent sync to continue from.
 */
export async function pullChanges(deadline: number): Promise<void> {
  if (await getImportJob()) {
    await stepImport(deadline);
    return;
  }
  const last = await getSetting(LAST_SYNC_KEY);
  if (!last || new Date(last).getTime() < Date.now() - CDC_MAX_DAYS * 86_400_000) {
    await startImport();
    await stepImport(deadline);
    return;
  }
  const started = new Date().toISOString();
  const data = await api("GET", "cdc", { params: { entities: "Customer,Item,Invoice,SalesReceipt", changedSince: last } });
  const changed: Record<string, any[]> = { Customer: [], Item: [], Invoice: [], SalesReceipt: [] };
  for (const resp of data?.CDCResponse ?? []) {
    for (const qr of resp?.QueryResponse ?? []) {
      for (const entity of Object.keys(changed)) changed[entity].push(...(qr?.[entity] ?? []));
    }
  }

  const deleted = (list: any[]) => list.filter((x) => x.status === "Deleted");
  const live = (list: any[]) => list.filter((x) => x.status !== "Deleted");

  const goneCustomers = deleted(changed.Customer).map((c) => String(c.Id));
  if (goneCustomers.length) {
    await exec("update customers set active = false, updated_at = now() where qbo_customer_id = any($1::text[])", [goneCustomers]);
  }
  await upsertCustomers(live(changed.Customer));
  const goneItems = deleted(changed.Item).map((i) => String(i.Id));
  if (goneItems.length) {
    await exec("update products set active = false, updated_at = now() where qbo_item_id = any($1::text[])", [goneItems]);
  }
  await upsertItems(live(changed.Item));

  const [customers, products] = await loadMaps();
  for (const kind of ["Invoice", "SalesReceipt"]) {
    const gone = deleted(changed[kind]).map((t) => String(t.Id));
    if (gone.length) {
      await exec("delete from purchase_history where qbo_txn_type = $1 and qbo_txn_id = any($2::text[])", [kind, gone]);
    }
    await replaceTxns(kind, live(changed[kind]), customers, products);
  }

  await setSetting(LAST_SYNC_KEY, started);
  await setSetting(ERROR_KEY, null);
}

// ---------------------------------------------------------------- push

export interface ReceiptOrder {
  id: number;
  qbo_customer_id: string | null;
  paid_at?: Date | string | null;
  created_at?: Date | string | null;
  shipping: string | number;
  tax: string | number;
  po_number?: string | null;
  billing_email?: string | null;
  stripe_payment_intent?: string | null;
}

export interface ReceiptLine {
  name: string;
  qbo_item_id: string | null;
  qty: number;
  unit_price: string | number;
}

const dollars = (cents: number) => Number(fromCents(cents));

/** QuickBooks SalesReceipt payload for a paid portal order (pure function). */
export function buildSalesReceipt(
  order: ReceiptOrder,
  lines: ReceiptLine[],
  opts: { depositAccountId?: string; shippingItemId?: string; taxCodeId?: string } = {},
): Record<string, any> {
  const number = orderNumber(order.id);
  const qboLines: any[] = lines.map((l) => {
    if (!l.qbo_item_id) throw new QBOError(`Product '${l.name}' has no QuickBooks item id.`);
    const unit = toCents(l.unit_price);
    return {
      DetailType: "SalesItemLineDetail",
      Amount: dollars(lineCents(unit, l.qty)),
      Description: l.name,
      SalesItemLineDetail: { ItemRef: { value: l.qbo_item_id }, Qty: l.qty, UnitPrice: dollars(unit) },
    };
  });
  const shipping = toCents(order.shipping);
  if (shipping > 0) {
    if (!opts.shippingItemId) throw new QBOError("Order has shipping but QBO_SHIPPING_ITEM_ID is not set.");
    qboLines.push({
      DetailType: "SalesItemLineDetail",
      Amount: dollars(shipping),
      Description: "Shipping",
      SalesItemLineDetail: { ItemRef: { value: opts.shippingItemId }, Qty: 1, UnitPrice: dollars(shipping) },
    });
  }

  const paid = order.paid_at || order.created_at;
  const receipt: Record<string, any> = {
    CustomerRef: { value: order.qbo_customer_id },
    DocNumber: number,
    TxnDate: localDate(paid ? new Date(paid) : new Date()),
    Line: qboLines,
    PrivateNote: `Customer portal order ${number}. Stripe payment ${order.stripe_payment_intent || "-"}.`.slice(0, 4000),
  };
  if (order.po_number) receipt.CustomerMemo = { value: `PO ${order.po_number}` };
  if (order.billing_email) receipt.BillEmail = { Address: order.billing_email };
  if (opts.depositAccountId) receipt.DepositToAccountRef = { value: opts.depositAccountId };
  const tax = toCents(order.tax);
  if (tax > 0) {
    // Needs confirming against Valley Toner's QuickBooks sales-tax setup (see docs/PLAN.md).
    const detail: Record<string, any> = { TotalTax: dollars(tax) };
    if (opts.taxCodeId) detail.TxnTaxCodeRef = { value: opts.taxCodeId };
    receipt.TxnTaxDetail = detail;
  }
  return receipt;
}

/**
 * Create the SalesReceipt for a paid order and return its QuickBooks id.
 * Before creating, look for an existing receipt with this DocNumber so a retry after a
 * timeout can never create a duplicate.
 */
export async function pushOrder(order: ReceiptOrder & { company_name: string; lines: ReceiptLine[] }): Promise<string> {
  if (!order.qbo_customer_id) throw new QBOError(`Customer '${order.company_name}' is not linked to a QuickBooks customer.`);
  const number = orderNumber(order.id);
  const existing = await api("GET", "query", { params: { query: `select Id from SalesReceipt where DocNumber = '${number}'` } });
  const found = existing?.QueryResponse?.SalesReceipt ?? [];
  if (found.length) return String(found[0].Id);
  const payload = buildSalesReceipt(order, order.lines, {
    depositAccountId: settings.qboDepositAccountId,
    shippingItemId: settings.qboShippingItemId,
    taxCodeId: settings.qboTaxCodeId,
  });
  const created = await api("POST", "salesreceipt", { params: { requestid: `vts-order-${order.id}` }, body: payload });
  return String(created.SalesReceipt.Id);
}
