import type { APIRoute } from "astro";
import { timingSafeEqual } from "node:crypto";
import { QBO_STATE_COOKIE, exchangeCode } from "../../lib/qbo";

function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const GET: APIRoute = async ({ url, cookies, redirect }) => {
  const code = url.searchParams.get("code") ?? "";
  const state = url.searchParams.get("state") ?? "";
  const realmId = url.searchParams.get("realmId") ?? "";
  const expected = cookies.get(QBO_STATE_COOKIE)?.value ?? "";
  if (url.searchParams.get("error") || !code || !realmId || !expected || !sameString(state, expected)) {
    return redirect("/admin/qbo?error=QuickBooks+connection+was+cancelled+or+invalid", 303);
  }
  try {
    await exchangeCode(code, realmId);
  } catch (err) {
    console.error("QuickBooks connect failed", err);
    return redirect("/admin/qbo?error=QuickBooks+connection+failed.+Check+the+function+logs.", 303);
  }
  cookies.delete(QBO_STATE_COOKIE, { path: "/" });
  return redirect("/admin/qbo?ok=qbo_connected", 303);
};
