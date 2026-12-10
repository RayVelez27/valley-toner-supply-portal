import type { APIRoute } from "astro";
import { disconnect } from "../../../lib/qbo";

export const POST: APIRoute = async ({ redirect }) => {
  await disconnect();
  return redirect("/admin/qbo?ok=qbo_disconnected", 303);
};
