import type { APIRoute } from "astro";
import { createLoginLink } from "../../../../lib/auth";
import { one } from "../../../../lib/db";
import { sendLoginLink } from "../../../../lib/email";

export const POST: APIRoute = async ({ params, redirect }) => {
  const id = Number(params.id);
  const target = Number.isSafeInteger(id) ? await one("select * from users where id = $1 and active", [id]) : null;
  if (!target) return new Response("Not found", { status: 404 });
  try {
    await sendLoginLink(target.email, target.name, await createLoginLink(target.id));
  } catch (err) {
    console.error("Could not send sign-in link", err);
  }
  const dest = target.customer_id ? `/admin/customers/${target.customer_id}` : "/admin/orders";
  return redirect(`${dest}?ok=link_sent`, 303);
};
