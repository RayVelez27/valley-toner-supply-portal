/**
 * Keeps Stripe's catalog in step with the portal's products. The portal is the source of truth.
 *
 *   portal product        -> Stripe Product (name, description, active, metadata)
 *   products.list_price   -> the Product's default Price   (lookup key vts_p{id}_list)
 *   customer_prices row   -> an extra Price on the Product (lookup key vts_p{id}_c{customer})
 *
 * Stripe Prices can't change amount, so a new amount means: create a new Price (moving the lookup
 * key to it), make it the default if it's the list price, then archive the old one.
 *
 * Flow: an edit marks the product 'pending' (database triggers, migration 003). Then
 * syncProduct() claims it, pushes it with pushProduct(), and marks it 'synced'; or, on error,
 * 'pending' again with backoff, and 'failed' after MAX_ATTEMPTS. The background job retries.
 *
 * pushProduct() talks only to Stripe and a small store interface, so it's tested with fakes.
 */

import { createHash } from "node:crypto";
import type Stripe from "stripe";
import { settings } from "./config";
import { all, exec, one } from "./db";
import { sendAdminAlert } from "./email";
import { toCents } from "./money";
import { stripe } from "./stripe";

export const MAX_ATTEMPTS = 5;
/** Minutes to wait before attempt n+1 after n failures. */
const BACKOFF_MINUTES = [1, 5, 15, 60, 60];
/** A claim older than this is treated as abandoned (e.g. a function stopped mid-sync). */
const LEASE_MINUTES = 10;

export const listLookupKey = (productId: number) => `vts_p${productId}_list`;
export const contractLookupKey = (productId: number, customerId: number) => `vts_p${productId}_c${customerId}`;

export interface SyncProduct {
  id: number;
  revision: number;
  name: string;
  description: string;
  sku: string;
  oem_equivalent: string;
  color: string | null;
  yield_pages: number | null;
  list_price: string;
  active: boolean;
  stripe_product_id: string | null;
  stripe_price_id: string | null;
  stripe_price_cents: number | null;
}

export interface SyncContract {
  customer_id: number;
  company_name: string;
  unit_price: string;
  stripe_price_id: string | null;
  stripe_price_cents: number | null;
}

export interface SyncStore {
  saveProduct(fields: { stripe_product_id?: string | null; stripe_price_id?: string | null; stripe_price_cents?: number | null }): Promise<void>;
  saveContract(customerId: number, priceId: string | null, cents: number | null): Promise<void>;
  retirementDone(priceId: string): Promise<void>;
}

/** The parts of the Stripe client this module uses (so tests can pass a fake). */
export type StripeCatalogApi = Pick<Stripe, "products" | "prices">;

/**
 * Idempotency key for a create call: the same request retried (within Stripe's 24 hours) returns
 * the same object, and a different request never collides with an earlier one.
 */
export function idemKey(base: string, params: unknown): string {
  return `${base}-${createHash("sha256").update(JSON.stringify(params)).digest("hex").slice(0, 16)}`;
}

function isMissing(err: unknown): boolean {
  const e = err as { statusCode?: number; code?: string };
  return e?.statusCode === 404 || e?.code === "resource_missing";
}

/** Product metadata. On update, empty values are sent as "" so Stripe removes the key. */
export function productMetadata(p: SyncProduct, forUpdate: boolean): Record<string, string> {
  const meta: Record<string, string> = {
    portal_product_id: String(p.id),
    sku: p.sku,
    oem_equivalent: p.oem_equivalent,
    color: p.color ?? "",
    yield_pages: p.yield_pages ? String(p.yield_pages) : "",
  };
  for (const [k, v] of Object.entries(meta)) {
    const value = v.slice(0, 500);
    if (value) meta[k] = value;
    else if (forUpdate) meta[k] = "";
    else delete meta[k];
  }
  return meta;
}

/** Find a Price we created earlier but may not have saved (a crash between Stripe and the database). */
async function findByLookupKey(s: StripeCatalogApi, key: string): Promise<Stripe.Price | null> {
  const res = await s.prices.list({ lookup_keys: [key], limit: 1 });
  return res.data[0] ?? null;
}

const priceProductId = (price: Stripe.Price) => (typeof price.product === "string" ? price.product : price.product.id);

async function archivePrice(s: StripeCatalogApi, priceId: string): Promise<void> {
  try {
    await s.prices.update(priceId, { active: false });
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
}

/**
 * Make sure there is an active Price for `cents` with this lookup key on the product.
 * Returns the Price id to use. Archives `oldPriceId` when it is replaced (unless `keepOld`,
 * used for the list price, whose old Price can only be archived after the default moves).
 */
async function ensurePrice(
  s: StripeCatalogApi,
  opts: {
    productId: string; cents: number; lookupKey: string; nickname: string; metadata: Record<string, string>;
    idempotencyKey: string; oldPriceId: string | null; oldCents: number | null; keepOld?: boolean;
  },
): Promise<{ priceId: string }> {
  if (opts.oldPriceId && opts.oldCents === opts.cents) return { priceId: opts.oldPriceId };

  // Recover a Price created on an earlier attempt whose id never reached the database.
  const existing = await findByLookupKey(s, opts.lookupKey);
  let price: Stripe.Price;
  if (existing && existing.active && existing.unit_amount === opts.cents && priceProductId(existing) === opts.productId) {
    price = existing;
  } else {
    const params: Stripe.PriceCreateParams = {
      product: opts.productId,
      currency: "usd",
      unit_amount: opts.cents,
      lookup_key: opts.lookupKey,
      transfer_lookup_key: true,
      nickname: opts.nickname.slice(0, 250),
      metadata: opts.metadata,
    };
    price = await s.prices.create(params, { idempotencyKey: idemKey(opts.idempotencyKey, params) });
  }
  if (!opts.keepOld && opts.oldPriceId && opts.oldPriceId !== price.id) await archivePrice(s, opts.oldPriceId);
  return { priceId: price.id };
}

/**
 * Push one product (and its contract prices) to Stripe. Saves ids through `store` as soon as each
 * Stripe object exists, so a failure halfway never leaves an object Stripe has but we forgot.
 */
export async function pushProduct(
  s: StripeCatalogApi,
  p: SyncProduct,
  contracts: SyncContract[],
  retirements: string[],
  store: SyncStore,
): Promise<void> {
  let productId = p.stripe_product_id;
  let listPriceId = p.stripe_price_id;
  let listCents = p.stripe_price_cents;
  let fresh = false; // a new Stripe Product: every stored Price id belongs to something else

  // Never-synced inactive product: nothing to create.
  if (!productId && !p.active) return;

  if (productId) {
    try {
      await s.products.update(productId, {
        name: p.name,
        description: p.description || "",
        active: p.active,
        metadata: productMetadata(p, true),
      });
    } catch (err) {
      // The stored Product is gone, e.g. the Stripe keys moved from test to live mode. Start over.
      if (!isMissing(err)) throw err;
      productId = null;
    }
  }

  if (!productId) {
    fresh = true;
    listPriceId = null;
    listCents = null;
    // Recover a Product created on an earlier attempt, via its list Price's lookup key.
    const prior = await findByLookupKey(s, listLookupKey(p.id));
    if (prior) {
      productId = priceProductId(prior);
      await s.products.update(productId, {
        name: p.name, description: p.description || "", active: p.active, metadata: productMetadata(p, true),
      });
    } else {
      const params: Stripe.ProductCreateParams = {
        name: p.name,
        ...(p.description ? { description: p.description } : {}),
        active: p.active,
        metadata: productMetadata(p, false),
      };
      const created = await s.products.create(params, { idempotencyKey: idemKey(`vts-product-p${p.id}-r${p.revision}`, params) });
      productId = created.id;
    }
    await store.saveProduct({ stripe_product_id: productId, stripe_price_id: null, stripe_price_cents: null });
  }

  // Contract prices that were removed in the portal.
  for (const priceId of retirements) {
    if (!fresh) await archivePrice(s, priceId);
    await store.retirementDone(priceId);
  }

  // Archived products keep their Prices as they are; restoring the product syncs them again.
  if (!p.active) return;

  // List price -> the Product's default Price.
  const wantList = toCents(p.list_price);
  const list = await ensurePrice(s, {
    productId,
    cents: wantList,
    lookupKey: listLookupKey(p.id),
    nickname: "List price",
    metadata: { portal_product_id: String(p.id), kind: "list" },
    idempotencyKey: `vts-price-p${p.id}-r${p.revision}-list-${wantList}`,
    oldPriceId: listPriceId,
    oldCents: listCents,
    keepOld: true,
  });
  if (list.priceId !== listPriceId || fresh) {
    await s.products.update(productId, { default_price: list.priceId });
    await store.saveProduct({ stripe_price_id: list.priceId, stripe_price_cents: wantList });
    // Only now can the old default be archived (Stripe refuses to archive a default Price).
    if (listPriceId && listPriceId !== list.priceId && !fresh) await archivePrice(s, listPriceId);
  }

  // Contract prices.
  for (const c of contracts) {
    const want = toCents(c.unit_price);
    const res = await ensurePrice(s, {
      productId,
      cents: want,
      lookupKey: contractLookupKey(p.id, c.customer_id),
      nickname: `${c.company_name} contract`,
      metadata: { portal_product_id: String(p.id), portal_customer_id: String(c.customer_id), kind: "contract" },
      idempotencyKey: `vts-price-p${p.id}-r${p.revision}-c${c.customer_id}-${want}`,
      oldPriceId: fresh ? null : c.stripe_price_id,
      oldCents: fresh ? null : c.stripe_price_cents,
    });
    if (res.priceId !== c.stripe_price_id || want !== c.stripe_price_cents) await store.saveContract(c.customer_id, res.priceId, want);
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Database side                                                                                */
/* ------------------------------------------------------------------------------------------ */

/** "requeued": pushed, but an edit arrived meanwhile, so it's pending again (no backoff). */
export type SyncOutcome = "synced" | "requeued" | "pending" | "failed" | "busy" | "skipped";

function dbStore(productId: number): SyncStore {
  return {
    async saveProduct(fields) {
      const keys = Object.keys(fields) as Array<keyof typeof fields>;
      if (!keys.length) return;
      const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
      await exec(`update products set ${sets} where id = $1`, [productId, ...keys.map((k) => fields[k])]);
    },
    async saveContract(customerId, priceId, cents) {
      await exec(
        "update customer_prices set stripe_price_id = $3, stripe_price_cents = $4 where product_id = $1 and customer_id = $2",
        [productId, customerId, priceId, cents],
      );
    },
    async retirementDone(priceId) {
      await exec("update stripe_price_retirements set done_at = now() where stripe_price_id = $1", [priceId]);
    },
  };
}

/**
 * Sync one product now. Safe to call from a request and the background job at the same time:
 * only the caller that claims the row does the work. `force` also claims a 'failed' product
 * (the admin's retry button); the background job leaves those alone.
 */
export async function syncProduct(productId: number, force = false, api?: StripeCatalogApi): Promise<SyncOutcome> {
  if (!settings.stripeConfigured) return "skipped";
  const claimed = await one<SyncProduct>(
    `update products set stripe_sync_status = 'syncing',
       stripe_next_attempt_at = now() + make_interval(mins => $2)
     where id = $1 and (
       stripe_sync_status = 'pending'
       or ($3 and stripe_sync_status = 'failed')
       or (stripe_sync_status = 'syncing' and stripe_next_attempt_at <= now()))
     returning id, revision, name, description, sku, oem_equivalent, color, yield_pages, list_price, active,
               stripe_product_id, stripe_price_id, stripe_price_cents, stripe_sync_attempts`,
    [productId, LEASE_MINUTES, force],
  );
  if (!claimed) return "busy";
  const contracts = await all<SyncContract>(
    `select cp.customer_id, c.company_name, cp.unit_price, cp.stripe_price_id, cp.stripe_price_cents
     from customer_prices cp join customers c on c.id = cp.customer_id
     where cp.product_id = $1 order by cp.customer_id`,
    [productId],
  );
  const retirements = (await all<{ stripe_price_id: string }>(
    "select stripe_price_id from stripe_price_retirements where product_id = $1 and done_at is null",
    [productId],
  )).map((r) => r.stripe_price_id);

  try {
    await pushProduct(api ?? stripe(), claimed, contracts, retirements, dbStore(productId));
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 1000);
    const attempts = (claimed as SyncProduct & { stripe_sync_attempts: number }).stripe_sync_attempts + 1;
    const giveUp = attempts >= MAX_ATTEMPTS;
    const row = await one<{ stripe_sync_status: string }>(
      `update products set
         stripe_sync_status = case when revision <> $2 then 'pending' when $4 then 'failed' else 'pending' end,
         stripe_sync_attempts = case when revision <> $2 then 0 else $3 end,
         stripe_sync_error = $5,
         stripe_next_attempt_at = case when revision <> $2 then now()
                                       when $4 then null
                                       else now() + make_interval(mins => $6) end
       where id = $1 returning stripe_sync_status`,
      [productId, claimed.revision, attempts, giveUp, message, BACKOFF_MINUTES[Math.min(attempts, BACKOFF_MINUTES.length) - 1]],
    );
    console.error(`Stripe sync failed for product ${productId} (attempt ${attempts})`, message);
    if (row?.stripe_sync_status === "failed") {
      try {
        await sendAdminAlert(
          `Stripe sync failed for "${claimed.name}"`,
          `The product couldn't be updated in Stripe after ${attempts} attempts.\n\nLast error: ${message}\n\n` +
            `Retry it from ${settings.baseUrl}/admin/products/${productId}`,
        );
      } catch (alertErr) {
        console.error("Could not send the Stripe sync alert", alertErr);
      }
    }
    return row?.stripe_sync_status === "failed" ? "failed" : "pending";
  }

  // Done, unless someone edited the product while we were pushing: then go again.
  const row = await one<{ stripe_sync_status: string }>(
    `update products set
       stripe_sync_status = case when revision = $2 then 'synced' else 'pending' end,
       stripe_sync_attempts = 0, stripe_sync_error = null,
       stripe_synced_at = case when revision = $2 then now() else stripe_synced_at end,
       stripe_next_attempt_at = case when revision = $2 then null else now() end
     where id = $1 returning stripe_sync_status`,
    [productId, claimed.revision],
  );
  return row?.stripe_sync_status === "synced" ? "synced" : "requeued";
}

/**
 * Sync right after an admin edit, without making them wait long. If Stripe is slow the work goes
 * on in the background and, at worst, the background job finishes it once the lease runs out.
 */
export async function syncProductSoon(productId: number, waitMs = 8_000): Promise<SyncOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<SyncOutcome>((resolve) => {
    timer = setTimeout(() => resolve("pending"), waitMs);
  });
  const work = syncProduct(productId).catch((err): SyncOutcome => {
    console.error(`Stripe sync crashed for product ${productId}`, err);
    return "pending";
  });
  try {
    // If an edit arrived mid-push, push once more so Stripe ends on the latest version.
    return await Promise.race([
      work.then(async (first) => (first === "requeued" ? syncProduct(productId).catch(() => first) : first)),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Background job: sync products that are due, oldest first, until the deadline (epoch ms). */
export async function syncPendingProducts(deadline: number, batch = 25): Promise<number> {
  if (!settings.stripeConfigured) return 0;
  const due = await all<{ id: number }>(
    `select id from products
     where stripe_sync_status in ('pending', 'syncing') and stripe_next_attempt_at <= now()
     order by stripe_next_attempt_at limit $1`,
    [batch],
  );
  let done = 0;
  for (const { id } of due) {
    if (deadline - Date.now() < 3_000) break;
    try {
      await syncProduct(id);
      done++;
    } catch (err) {
      console.error(`Stripe sync crashed for product ${id}`, err);
    }
  }
  return done;
}

/** Link into the Stripe Dashboard, in test mode when the key is a test key. */
export function stripeDashboardUrl(path: string): string {
  const test = /^(sk|rk)_test_/.test(settings.stripeSecretKey);
  return `https://dashboard.stripe.com/${test ? "test/" : ""}${path.replace(/^\/+/, "")}`;
}
