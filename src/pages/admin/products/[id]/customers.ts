import type { APIRoute } from "astro";
import { one, tx } from "../../../../lib/db";
import { fromCents, toCents } from "../../../../lib/money";
import { ConflictError, assignCustomer, parsePrice, unassignCustomer, writePrice } from "../../../../lib/products";
import { syncProductSoon } from "../../../../lib/stripe-catalog";

/** Assign, re-price, or remove customers for one product. */
export const POST: APIRoute = async ({ params, request, redirect, locals }) => {
  const id = Number(params.id);
  const product = Number.isSafeInteger(id) ? await one("select id from products where id = $1", [id]) : null;
  if (!product) return new Response("Not found", { status: 404 });
  const userId = locals.user!.id;
  const back = (query: string) => redirect(`/admin/products/${id}?${query}`, 303);
  const fail = (message: string) => back(`error=${encodeURIComponent(message)}`);

  const form = await request.formData();
  const remove = Number(form.get("remove"));
  const action = String(form.get("action") ?? "");

  try {
    if (form.get("remove") !== null && Number.isSafeInteger(remove)) {
      await unassignCustomer(id, remove, userId);
      await syncProductSoon(id);
      return back("ok=customer_removed");
    }

    if (action === "add") {
      const customerId = Number(form.get("customer_id"));
      if (!Number.isSafeInteger(customerId) || customerId <= 0) return fail("Choose a customer to assign.");
      const raw = String(form.get("price") ?? "").trim();
      const price = raw ? parsePrice(raw) : null;
      if (raw && price === null) return fail(`"${raw}" isn't a valid price.`);
      await assignCustomer(id, customerId, price, userId);
      await syncProductSoon(id);
      return back("ok=customer_assigned");
    }

    if (action === "save") {
      const updates: Array<[number, string | null]> = [];
      const bad: string[] = [];
      for (const [key, value] of form.entries()) {
        if (!key.startsWith("price_")) continue;
        const customerId = Number(key.slice("price_".length));
        if (!Number.isSafeInteger(customerId)) continue;
        const raw = String(value).trim();
        const price = raw ? parsePrice(raw) : null;
        if (raw && price === null) bad.push(raw);
        else updates.push([customerId, price]);
      }
      if (bad.length) return fail(`These prices aren't valid: ${bad.slice(0, 5).join(", ")}`);
      // Every row shown is an assigned customer; a blank price means "list price", so the
      // assignment stays and only the custom price is cleared.
      await tx(async (c) => {
        for (const [customerId, price] of updates) {
          const before = (await c.query(
            "select cp.unit_price, cu.company_name from customers cu left join customer_prices cp on cp.customer_id = cu.id and cp.product_id = $2 where cu.id = $1",
            [customerId, id],
          )).rows[0];
          if (!before) continue;
          await c.query(
            "insert into customer_products (customer_id, product_id, assigned_by) values ($1, $2, $3) on conflict do nothing",
            [customerId, id, userId],
          );
          const was = before.unit_price === null ? null : fromCents(toCents(before.unit_price));
          if (was === price) continue;
          await writePrice(c, id, customerId, price, userId);
          await c.query("insert into product_changes (product_id, user_id, changes) values ($1, $2, $3)", [
            id, userId, JSON.stringify({ [`${before.company_name} price`]: [was ?? "List price", price ?? "List price"] }),
          ]);
        }
      });
      await syncProductSoon(id);
      return back("ok=prices_saved");
    }
  } catch (err) {
    if (err instanceof ConflictError) return fail(err.message);
    throw err;
  }
  return back("");
};
