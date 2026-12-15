/** Stripe Checkout: create a hosted payment session, and handle the webhook. */

import Stripe from "stripe";
import { settings } from "./config";
import { all, exec, one } from "./db";
import type { User } from "./auth";
import type { NewOrderLine } from "./orders";
import { orderNumber, toCents } from "./money";

export class PaymentUnavailable extends Error {}

let client: Stripe | null = null;

/** The one shared Stripe client (checkout, webhooks and the product catalog sync). */
export function stripe(): Stripe {
  if (!settings.stripeConfigured) throw new PaymentUnavailable("Stripe is not configured (STRIPE_SECRET_KEY).");
  client ??= new Stripe(settings.stripeSecretKey, { maxNetworkRetries: 2, timeout: 20_000 });
  return client;
}

/** Keep the Stripe Customer's name and email in step after an admin edit. Best effort. */
export async function updateStripeCustomer(stripeCustomerId: string, name: string, email: string | null): Promise<void> {
  if (!settings.stripeConfigured) return;
  try {
    await stripe().customers.update(stripeCustomerId, { name, ...(email ? { email } : {}) });
  } catch (err) {
    console.warn(`Could not update Stripe customer ${stripeCustomerId}:`, (err as Error).message);
  }
}

async function ensureStripeCustomer(user: User): Promise<string> {
  if (user.stripe_customer_id) return user.stripe_customer_id;
  const customer = await stripe().customers.create(
    {
      name: user.company_name ?? undefined,
      email: user.billing_email || user.email,
      metadata: { portal_customer_id: String(user.customer_id) },
    },
    { idempotencyKey: `vts-customer-${user.customer_id}` },
  );
  await exec("update customers set stripe_customer_id = $1, updated_at = now() where id = $2", [customer.id, user.customer_id]);
  return customer.id;
}

/** What the catalog sync has stored in Stripe for one product, from this customer's point of view. */
export interface StripeCatalogRow {
  stripe_product_id: string | null;
  stripe_price_id: string | null;
  stripe_price_cents: number | null;
  stripe_sync_status: string;
  contract_price: string | null;
  contract_price_id: string | null;
  contract_price_cents: number | null;
}

/**
 * One Checkout line. The amount always comes from the portal's order (never from Stripe). When the
 * product is in sync and a Stripe Price for exactly that amount exists, the line points at it, so
 * Stripe's reports show sales per Product and Price. Otherwise it falls back to an inline price.
 */
export function checkoutLineItem(l: NewOrderLine, row: StripeCatalogRow | undefined): Stripe.Checkout.SessionCreateParams.LineItem {
  const cents = toCents(l.unit_price);
  if (row?.stripe_product_id && row.stripe_sync_status === "synced") {
    if (row.contract_price !== null && row.contract_price_id && row.contract_price_cents === cents) {
      return { price: row.contract_price_id, quantity: l.qty };
    }
    if (row.stripe_price_id && row.stripe_price_cents === cents) return { price: row.stripe_price_id, quantity: l.qty };
    return { price_data: { currency: "usd", unit_amount: cents, product: row.stripe_product_id }, quantity: l.qty };
  }
  return {
    price_data: {
      currency: "usd",
      unit_amount: cents,
      product_data: { name: l.name, ...(l.sku ? { description: `SKU ${l.sku}` } : {}) },
    },
    quantity: l.qty,
  };
}

/** Returns the Stripe-hosted checkout URL. Amounts come from the server-side order. */
export async function createCheckoutSession(user: User, order: Record<string, any>, lines: NewOrderLine[]): Promise<string> {
  const s = stripe();
  const number = orderNumber(order.id);
  const catalogRows = await all<StripeCatalogRow & { id: number }>(
    `select p.id, p.stripe_product_id, p.stripe_price_id, p.stripe_price_cents, p.stripe_sync_status,
            cp.unit_price as contract_price, cp.stripe_price_id as contract_price_id, cp.stripe_price_cents as contract_price_cents
     from products p
     left join customer_prices cp on cp.product_id = p.id and cp.customer_id = $1
     where p.id = any($2::bigint[])`,
    [order.customer_id, lines.map((l) => l.product_id)],
  );
  const byId = new Map(catalogRows.map((r) => [r.id, r]));
  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = lines.map((l) => checkoutLineItem(l, byId.get(l.product_id)));
  const shipping = toCents(order.shipping);
  const tax = toCents(order.tax);
  if (shipping > 0) {
    lineItems.push({ price_data: { currency: "usd", unit_amount: shipping, product_data: { name: "Shipping" } }, quantity: 1 });
  }
  if (tax > 0) {
    lineItems.push({ price_data: { currency: "usd", unit_amount: tax, product_data: { name: "Sales tax" } }, quantity: 1 });
  }

  const session = await s.checkout.sessions.create(
    {
      mode: "payment",
      customer: await ensureStripeCustomer(user),
      line_items: lineItems,
      client_reference_id: String(order.id),
      metadata: { order_id: String(order.id), order_number: number },
      payment_intent_data: {
        description: `Valley Toner Supply portal order ${number}`,
        metadata: { order_id: String(order.id), order_number: number },
      },
      success_url: `${settings.baseUrl}/orders/${order.id}?checkout=success`,
      cancel_url: `${settings.baseUrl}/?checkout=cancelled`,
    },
    { idempotencyKey: `vts-checkout-${order.id}` },
  );
  await exec("update orders set stripe_session_id = $1, updated_at = now() where id = $2", [session.id, order.id]);
  if (!session.url) throw new PaymentUnavailable("Stripe did not return a checkout URL.");
  return session.url;
}

/**
 * Verify and apply a Stripe event. Returns an order id when it just became paid.
 * Throws if the signature is invalid.
 *
 * Idempotent: the conditional UPDATE only matches a pending order once, so Stripe
 * retries and duplicate deliveries are harmless.
 */
export async function handleWebhook(payload: string, signature: string): Promise<number | null> {
  if (!settings.stripeWebhookSecret) throw new PaymentUnavailable("STRIPE_WEBHOOK_SECRET is not set.");
  const event = await stripe().webhooks.constructEventAsync(payload, signature, settings.stripeWebhookSecret);
  const obj = event.data.object as Record<string, any>;
  const rawId = obj?.metadata?.order_id || obj?.client_reference_id;
  if (!rawId) return null;
  const orderId = Number(rawId);
  if (!Number.isSafeInteger(orderId)) return null;

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    if (obj.payment_status !== "paid") return null;
    const row = await one(
      `update orders
       set status = 'paid', paid_at = now(), stripe_payment_intent = $1,
           qbo_sync_status = case when $4 then 'pending' else 'none' end,
           qbo_next_attempt_at = case when $4 then now() end, updated_at = now()
       where id = $2 and stripe_session_id = $3 and status = 'pending_payment'
       returning id`,
      // While QuickBooks is "coming soon", paid orders carry no QuickBooks status at all.
      [obj.payment_intent ?? null, orderId, obj.id, settings.qboEnabled],
    );
    if (row) {
      console.info(`Order ${orderId} paid`);
      return orderId;
    }
  } else if (event.type === "checkout.session.expired" || event.type === "checkout.session.async_payment_failed") {
    await exec(
      "update orders set status = 'expired', updated_at = now() " +
        "where id = $1 and stripe_session_id = $2 and status = 'pending_payment'",
      [orderId, obj.id],
    );
  }
  return null;
}
