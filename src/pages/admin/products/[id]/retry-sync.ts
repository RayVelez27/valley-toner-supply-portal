import type { APIRoute } from "astro";
import { exec } from "../../../../lib/db";
import { syncProduct } from "../../../../lib/stripe-catalog";

/** "Sync to Stripe now": clear the backoff and push immediately, even after a final failure. */
export const POST: APIRoute = async ({ params, redirect }) => {
  const id = Number(params.id);
  if (!Number.isSafeInteger(id)) return new Response("Not found", { status: 404 });
  await exec(
    `update products set stripe_sync_attempts = 0, stripe_next_attempt_at = now(),
       stripe_sync_status = case when stripe_sync_status = 'synced' then 'pending' else stripe_sync_status end
     where id = $1 and stripe_sync_status <> 'syncing'`,
    [id],
  );
  let outcome = "pending";
  try {
    outcome = await syncProduct(id, true);
  } catch (err) {
    console.error(`Manual Stripe sync failed for product ${id}`, err);
  }
  return redirect(`/admin/products/${id}?ok=${outcome === "synced" ? "stripe_synced" : outcome === "busy" ? "stripe_busy" : "stripe_retry"}`, 303);
};
