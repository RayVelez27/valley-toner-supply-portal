/**
 * Background work: housekeeping, keeping Stripe's product catalog in step with the portal,
 * and (only when QuickBooks is switched on) pushing paid orders to QuickBooks and pulling changes.
 *
 * On Netlify this runs from the scheduled function (netlify/functions/qbo-sync.mts) every
 * 10 minutes, from the Stripe webhook right after a payment, and from the admin buttons.
 * A lease in the `locks` table keeps two runs from overlapping.
 */

import { settings } from "./config";
import { all, exec, one, setSetting } from "./db";
import { sendAdminAlert, sendOrderEmails } from "./email";
import { LockBusy, pruneRateHits, withLock } from "./limits";
import { getOrder } from "./orders";
import { ERROR_KEY, QBONotConnected, isConnected, pullChanges, pushOrder } from "./qbo";
import { syncPendingProducts } from "./stripe-catalog";

const MAX_ATTEMPTS = 5;
export const SYNC_LOCK = "qbo-sync";

/** Try to push one paid order. Safe to call from the webhook and a sync run at the same time. */
export async function pushOne(orderId: number): Promise<void> {
  const claimed = await one(
    "update orders set qbo_sync_status = 'syncing', updated_at = now() " +
      "where id = $1 and qbo_sync_status = 'pending' returning id",
    [orderId],
  );
  if (!claimed) return;
  const order = (await getOrder(orderId))!;
  let txnId: string;
  try {
    txnId = await pushOrder(order);
  } catch (err) {
    if (err instanceof QBONotConnected) {
      await exec("update orders set qbo_sync_status = 'pending', updated_at = now() where id = $1", [orderId]);
      return;
    }
    // Any other failure is recorded and retried with backoff.
    const message = err instanceof Error ? err.message : String(err);
    const attempts = order.qbo_sync_attempts + 1;
    const failed = attempts >= MAX_ATTEMPTS;
    await exec(
      `update orders set qbo_sync_status = $1, qbo_sync_attempts = $2, qbo_sync_error = $3,
              qbo_next_attempt_at = now() + make_interval(mins => $4), updated_at = now()
       where id = $5`,
      [failed ? "failed" : "pending", attempts, message.slice(0, 1000), 5 * 2 ** attempts, orderId],
    );
    console.warn(`QuickBooks push failed for order ${orderId} (attempt ${attempts}): ${message}`);
    if (failed) {
      try {
        await sendAdminAlert(
          `Order ${order.number} did not sync to QuickBooks`,
          `Order ${order.number} for ${order.company_name} was paid but could not be ` +
            `recorded in QuickBooks after ${attempts} tries.\n\nLast error: ${message}\n\n` +
            `Retry it from ${settings.baseUrl}/admin/orders/${orderId}`,
        );
      } catch (alertErr) {
        console.error("Could not send sync failure alert", alertErr);
      }
    }
    return;
  }
  await exec(
    "update orders set qbo_sync_status = 'synced', qbo_txn_id = $1, qbo_sync_error = null, " +
      "synced_at = now(), updated_at = now() where id = $2",
    [txnId, orderId],
  );
  console.info(`Order ${orderId} synced to QuickBooks as SalesReceipt ${txnId}`);
}

/** Runs right after the Stripe webhook marks an order paid. */
export async function afterPayment(orderId: number): Promise<void> {
  const order = await getOrder(orderId);
  if (!order) return;
  try {
    await sendOrderEmails(order);
  } catch (err) {
    console.error(`Order emails failed for order ${orderId}`, err);
  }
  if (settings.qboEnabled && (await isConnected())) await pushOne(orderId);
}

/** One sync cycle, stopping new work once the deadline (epoch ms) is near. */
export async function runCycle(deadline: number): Promise<void> {
  const timeLeft = () => deadline - Date.now();
  // Recover orders stuck mid-push (e.g. a function was stopped during a request).
  await exec(
    "update orders set qbo_sync_status = 'pending' " +
      "where qbo_sync_status = 'syncing' and updated_at < now() - interval '15 minutes'",
  );
  // Abandoned checkouts (Stripe sessions expire after 24h; the webhook normally handles this).
  await exec(
    "update orders set status = 'expired', updated_at = now() " +
      "where status = 'pending_payment' and created_at < now() - interval '26 hours'",
  );
  await pruneRateHits();
  await exec("delete from login_tokens where expires_at < now() - interval '1 day'");

  // Stripe product catalog: create, update and retry anything the portal changed.
  try {
    await syncPendingProducts(deadline - 6_000);
  } catch (err) {
    console.error("Stripe product sync failed", err);
  }

  // QuickBooks is "coming soon": nothing below runs until it's switched on and connected.
  if (!settings.qboEnabled || timeLeft() < 4_000 || !(await isConnected())) return;
  const pending = await all(
    "select id from orders where qbo_sync_status = 'pending' and qbo_next_attempt_at <= now() order by id limit 25",
  );
  for (const row of pending) {
    if (timeLeft() < 4_000) return;
    await pushOne(row.id);
  }
  if (timeLeft() < 4_000) return;
  try {
    await pullChanges(deadline - 3_000);
  } catch (err) {
    if (err instanceof QBONotConnected) return;
    const message = err instanceof Error ? err.message : String(err);
    await setSetting(ERROR_KEY, message.slice(0, 1000));
    console.error("QuickBooks pull failed", err);
  }
}

/** Run a cycle unless one is already running. Returns false when another run holds the lock. */
export async function runLocked(budgetMs: number): Promise<boolean> {
  try {
    await withLock(SYNC_LOCK, Math.ceil(budgetMs / 1000) + 60, () => runCycle(Date.now() + budgetMs));
    return true;
  } catch (err) {
    if (err instanceof LockBusy) return false;
    throw err;
  }
}
