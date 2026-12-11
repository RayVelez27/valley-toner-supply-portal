import type { APIRoute } from "astro";
import { safeNext, setSession } from "../../lib/auth";
import { settings } from "../../lib/config";
import { findTestUser, isTestRole } from "../../lib/test-login";

/** One-click sign-in for the two test accounts. Off (404) unless TEST_LOGIN=true. */
export const POST: APIRoute = async ({ request, cookies, redirect }) => {
  if (!settings.testLogin) return new Response("Not found", { status: 404 });
  const form = await request.formData();
  const role = form.get("role");
  if (!isTestRole(role)) return new Response("Unknown test account", { status: 400 });
  const user = await findTestUser(role);
  if (!user) {
    return new Response("Test account not found. Run: npm run create-test-users", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  setSession(cookies, user.id);
  const home = user.role === "admin" ? "/admin" : "/";
  const next = safeNext(String(form.get("next") ?? ""), home);
  // Don't send an admin into the customer area or a customer into admin pages.
  const allowed = user.role === "admin" ? /^\/(admin|qbo)(\/|$|\?)/.test(next) : !/^\/(admin|qbo)(\/|$|\?)/.test(next);
  return redirect(allowed ? next : home, 303);
};
