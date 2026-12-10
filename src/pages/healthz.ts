import type { APIRoute } from "astro";
import { one } from "../lib/db";

export const GET: APIRoute = async () => {
  await one("select 1");
  return Response.json({ ok: true });
};
