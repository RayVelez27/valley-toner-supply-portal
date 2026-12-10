/**
 * Scheduled QuickBooks sync, every 10 minutes: push paid orders, retry failures,
 * pull changes (phone orders entered in QuickBooks), and continue a running import.
 */

import type { Config } from "@netlify/functions";
import { runLocked } from "../../src/lib/sync";

export default async () => {
  try {
    const ran = await runLocked(20_000);
    console.info(ran ? "QuickBooks sync cycle finished" : "QuickBooks sync skipped: another run holds the lock");
  } catch (err) {
    console.error("QuickBooks sync cycle crashed", err);
  }
};

export const config: Config = {
  schedule: "*/10 * * * *",
};
