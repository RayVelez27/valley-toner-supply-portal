import type { APIRoute } from "astro";
import { exec, one } from "../../../../../lib/db";

export const POST: APIRoute = async ({ params, redirect, locals }) => {
  const id = Number(params.id);
  const customer = Number.isSafeInteger(id) ? await one("select id from customers where id = $1", [id]) : null;
  if (!customer) return new Response("Not found", { status: 404 });
  await exec(
    `insert into customer_prices (customer_id, product_id, unit_price, updated_by)
     select distinct on (ph.product_id) ph.customer_id, ph.product_id, ph.unit_price, $1
     from purchase_history ph join products p on p.id = ph.product_id and p.active
     where ph.customer_id = $2
     order by ph.product_id, ph.txn_date desc, ph.id desc
     on conflict (customer_id, product_id) do nothing`,
    [locals.user!.id, id],
  );
  return redirect(`/admin/customers/${id}/prices?ok=prices_seeded`, 303);
};
