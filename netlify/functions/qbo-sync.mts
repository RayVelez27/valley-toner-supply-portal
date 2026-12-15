/**
 * Scheduled portal background sync, every 10 minutes: housekeeping, the Stripe product catalog
 * sync (create, update and retry products and prices), and, only when QuickBooks is switched on,
 * the QuickBooks push and pull. The file keeps its name so the Netlify schedule doesn't change.
 */

import type { Config } from "@netlify/functions";
import { runLocked } from "../../src/lib/sync";

export default async () => {
  try {
    const ran = await runLocked(20_000);
    console.info(ran ? "Background sync cycle finished" : "Background sync skipped: another run holds the lock");
  } catch (err) {
    console.error("Background sync cycle crashed", err);
  }
};

export const config: Config = {
  schedule: "*/10 * * * *",
};
