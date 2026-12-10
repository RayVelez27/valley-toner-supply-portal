import type { APIRoute } from "astro";
import { setSetting } from "../../../lib/db";
import { ERROR_KEY } from "../../../lib/qbo";
import { runLocked } from "../../../lib/sync";

export const POST: APIRoute = async ({ redirect }) => {
  try {
    const ran = await runLocked(8_000);
    if (!ran) return redirect("/admin/qbo?ok=sync_busy", 303);
  } catch (err) {
    await setSetting(ERROR_KEY, `Sync failed: ${(err as Error).message}`.slice(0, 1000));
    console.error("Manual sync failed", err);
  }
  return redirect("/admin/qbo?ok=sync_started", 303);
};
