import type { APIRoute } from "astro";
import { handleWebhook } from "../../lib/stripe";
import { afterPayment } from "../../lib/sync";

export const POST: APIRoute = async ({ request }) => {
  // Stripe signs the raw body, so read it as text before anything parses it.
  const payload = await request.text();
  let paidOrderId: number | null;
  try {
    paidOrderId = await handleWebhook(payload, request.headers.get("stripe-signature") ?? "");
  } catch (err) {
    console.warn("Rejected Stripe webhook:", (err as Error).message);
    return new Response("invalid", { status: 400 });
  }
  if (paidOrderId) {
    // Emails and the QuickBooks push. If this is cut short, the scheduled sync picks the order up.
    try {
      await afterPayment(paidOrderId);
    } catch (err) {
      console.error(`After-payment work failed for order ${paidOrderId}`, err);
    }
  }
  return Response.json({ received: true });
};
