import type { APIRoute } from "astro";
import { one } from "../../../../lib/db";

export const POST: APIRoute = async ({ params, redirect }) => {
  const id = Number(params.id);
  const target = Number.isSafeInteger(id)
    ? await one("update users set active = not active where id = $1 and role = 'customer' returning *", [id])
    : null;
  if (!target) return new Response("Not found", { status: 404 });
  return redirect(`/admin/customers/${target.customer_id}?ok=user_updated`, 303);
};
