import type { APIRoute } from "astro";
import { LockBusy, withLock } from "../../../../lib/limits";
import { stepImport } from "../../../../lib/qbo";
import { SYNC_LOCK } from "../../../../lib/sync";

/** Continue a running import for a few seconds. Called by the admin QuickBooks page while it is open. */
export const POST: APIRoute = async () => {
  try {
    const job = await withLock(SYNC_LOCK, 60, () => stepImport(Date.now() + 6_000));
    return Response.json({ done: job === null, job });
  } catch (err) {
    if (err instanceof LockBusy) return Response.json({ busy: true });
    console.error("QuickBooks import step failed", err);
    return Response.json({ error: (err as Error).message }, { status: 500 });
  }
};
