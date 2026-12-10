/**
 * Create (or promote) an admin login.
 *   npm run create-admin -- you@example.com "Your Name"
 */

import { closePool, one } from "../src/lib/db";
import { migrate } from "./migrate";

const [email, name = ""] = process.argv.slice(2);
if (!email) {
  console.error('Usage: npm run create-admin -- you@example.com "Your Name"');
  process.exit(1);
}

await migrate();
const row = await one(
  `insert into users (email, name, role) values (lower($1), $2, 'admin')
   on conflict ((lower(email))) do update set role = 'admin', customer_id = null, active = true,
     name = coalesce(nullif(excluded.name, ''), users.name)
   returning id, email`,
  [email.trim(), name.trim()],
);
console.log(`Admin ready: ${row!.email} (id ${row!.id}). Sign in at /login, or run: npm run login-link -- ${row!.email}`);
await closePool();
