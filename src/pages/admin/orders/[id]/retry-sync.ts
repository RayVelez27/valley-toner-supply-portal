import type { APIRoute } from "astro";
import { exec } from "../../../../lib/db";
import { pushOne } from "../../../../lib/sync";

export const POST: APIRoute = async ({ params, redirect }) => {
  const id = Number(params.id);
  if (!Number.isSafeInteger(id)) return new Response("Not found", { status: 404 });
  await exec(
    `update orders set qbo_sync_status = 'pending', qbo_sync_attempts = 0, qbo_next_attempt_at = now(), updated_at = now()
     where id = $1 and status in ('paid', 'fulfilled') and qbo_sync_status in ('failed', 'pending')`,
    [id],
  );
  try {
    await pushOne(id);
  } catch (err) {
    console.error(`Retry sync failed for order ${id}`, err);
  }
  return redirect(`/admin/orders/${id}?ok=sync_queued`, 303);
};
