/**
 * Runs before every page and API route:
 *  - blocks cross-site form posts (CSRF), except Stripe's webhook
 *  - loads the signed-in user from the session cookie
 *  - gates the customer and admin areas
 *  - keeps QuickBooks routes closed while QuickBooks is "coming soon"
 *  - adds security headers
 */

import { defineMiddleware } from "astro:middleware";
import { currentUser } from "./lib/auth";
import { settings } from "./lib/config";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

export const onRequest = defineMiddleware(async (ctx, next) => {
  const { request, url } = ctx;
  const path = url.pathname;

  if (!SAFE_METHODS.has(request.method) && !path.startsWith("/webhooks/")) {
    const origin = hostOf(request.headers.get("origin") || request.headers.get("referer") || "");
    const allowed = new Set([request.headers.get("host") ?? "", url.host, hostOf(settings.baseUrl)]);
    if (!origin || !allowed.has(origin)) {
      return new Response("Cross-site request blocked.", { status: 403 });
    }
  }

  const user = path.startsWith("/webhooks/") || path === "/healthz" ? null : await currentUser(ctx.cookies);
  ctx.locals.user = user;

  const adminArea = path === "/admin" || path.startsWith("/admin/") || path.startsWith("/qbo/");
  const customerArea = path === "/" || path === "/orders" || path.startsWith("/orders/") || path === "/checkout";
  if (adminArea || customerArea) {
    if (!user) return ctx.redirect(`/login?next=${encodeURIComponent(path + url.search)}`, 303);
    if (adminArea && user.role !== "admin") return ctx.rewrite("/forbidden");
    if (customerArea && user.role === "admin") return ctx.redirect("/admin", 303);
  }

  // QuickBooks is "coming soon": its actions and OAuth routes all lead to the placeholder page.
  if (!settings.qboEnabled && (path.startsWith("/admin/qbo/") || path.startsWith("/qbo/"))) {
    return ctx.redirect("/admin/qbo", 303);
  }

  const response = await next();
  try {
    const h = response.headers;
    if (!h.has("X-Frame-Options")) h.set("X-Frame-Options", "DENY");
    if (!h.has("X-Content-Type-Options")) h.set("X-Content-Type-Options", "nosniff");
    if (!h.has("Referrer-Policy")) h.set("Referrer-Policy", "same-origin");
    if (settings.secureCookies && !h.has("Strict-Transport-Security")) h.set("Strict-Transport-Security", "max-age=31536000");
    if (user && !h.has("Cache-Control")) h.set("Cache-Control", "private, no-store");
  } catch {
    // Some responses (e.g. Response.redirect) have immutable headers.
  }
  return response;
});
