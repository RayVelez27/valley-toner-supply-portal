import type { APIRoute } from "astro";
import { LockBusy, withLock } from "../../../../lib/limits";
import { startImport, stepImport } from "../../../../lib/qbo";
import { SYNC_LOCK } from "../../../../lib/sync";

/** Start (or restart) a full import, and run its first few seconds right away. */
export const POST: APIRoute = async ({ redirect }) => {
  await startImport();
  try {
    await withLock(SYNC_LOCK, 60, () => stepImport(Date.now() + 6_000));
  } catch (err) {
    if (!(err instanceof LockBusy)) console.error("QuickBooks import step failed", err);
  }
  return redirect("/admin/qbo?ok=import_started", 303);
};
