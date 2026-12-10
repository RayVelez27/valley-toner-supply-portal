import type { APIRoute } from "astro";
import { randomBytes } from "node:crypto";
import { settings } from "../../lib/config";
import { QBO_STATE_COOKIE, authorizeUrl } from "../../lib/qbo";

export const GET: APIRoute = ({ cookies, redirect }) => {
  if (!settings.qboConfigured) {
    return redirect("/admin/qbo?error=QuickBooks+keys+are+not+configured", 303);
  }
  const state = randomBytes(24).toString("base64url");
  cookies.set(QBO_STATE_COOKIE, state, {
    maxAge: 600, httpOnly: true, secure: settings.secureCookies, sameSite: "lax", path: "/",
  });
  return redirect(authorizeUrl(state), 303);
};
