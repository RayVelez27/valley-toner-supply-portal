import type { APIRoute } from "astro";
import { exec } from "../../../../lib/db";

export const POST: APIRoute = async ({ params, redirect }) => {
  const id = Number(params.id);
  if (!Number.isSafeInteger(id)) return new Response("Not found", { status: 404 });
  await exec(
    "update orders set status = 'fulfilled', fulfilled_at = now(), updated_at = now() where id = $1 and status = 'paid'",
    [id],
  );
  return redirect(`/admin/orders/${id}?ok=fulfilled`, 303);
};
