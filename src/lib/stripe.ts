/** Stripe Checkout: create a hosted payment session, and handle the webhook. */

import Stripe from "stripe";
import { settings } from "./config";
import { exec, one } from "./db";
import type { User } from "./auth";
import type { NewOrderLine } from "./orders";
import { orderNumber, toCents } from "./money";

export class PaymentUnavailable extends Error {}

let client: Stripe | null = null;

function stripe(): Stripe {
  if (!settings.stripeConfigured) throw new PaymentUnavailable("Stripe is not configured (STRIPE_SECRET_KEY).");
  client ??= new Stripe(settings.stripeSecretKey, { maxNetworkRetries: 2, timeout: 20_000 });
  return client;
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

/** Returns the Stripe-hosted checkout URL. Amounts come from the server-side order. */
export async function createCheckoutSession(user: User, order: Record<string, any>, lines: NewOrderLine[]): Promise<string> {
  const s = stripe();
  const number = orderNumber(order.id);
  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = lines.map((l) => ({
    price_data: {
      currency: "usd",
      unit_amount: toCents(l.unit_price),
      product_data: { name: l.name, ...(l.sku ? { description: `SKU ${l.sku}` } : {}) },
    },
    quantity: l.qty,
  }));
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
           qbo_sync_status = 'pending', qbo_next_attempt_at = now(), updated_at = now()
       where id = $2 and stripe_session_id = $3 and status = 'pending_payment'
       returning id`,
      [obj.payment_intent ?? null, orderId, obj.id],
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
