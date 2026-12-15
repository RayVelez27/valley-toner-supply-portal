import type { APIRoute } from "astro";
import { one } from "../../../../lib/db";
import { setActive, skuTaken } from "../../../../lib/products";
import { syncProductSoon } from "../../../../lib/stripe-catalog";

/** Archive (active=0) or restore (active=1). Stripe Products can't be deleted once they have Prices. */
export const POST: APIRoute = async ({ params, request, redirect, locals }) => {
  const id = Number(params.id);
  const product = Number.isSafeInteger(id) ? await one("select id, sku from products where id = $1", [id]) : null;
  if (!product) return new Response("Not found", { status: 404 });
  const active = (await request.formData()).get("active") === "1";
  if (active && (await skuTaken(product.sku, id))) {
    return redirect(`/admin/products/${id}?error=${encodeURIComponent("Another active product uses this SKU. Change one of the SKUs first.")}`, 303);
  }
  await setActive(id, active, locals.user!.id);
  await syncProductSoon(id);
  return redirect(`/admin/products/${id}?ok=${active ? "product_restored" : "product_archived"}`, 303);
};
