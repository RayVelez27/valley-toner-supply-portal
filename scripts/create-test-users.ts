/**
 * Create the two test accounts used by one-click test sign-in (TEST_LOGIN=true):
 *   test-admin@example.com     admin
 *   test-customer@example.com  customer login on an existing customer account
 *
 *   npm run create-test-users                 (uses the demo customer, or the first active customer)
 *   npm run create-test-users -- <customer id>
 */

import { closePool, one } from "../src/lib/db";
import { TEST_ACCOUNTS } from "../src/lib/test-login";
import { migrate } from "./migrate";

await migrate();

const wanted = process.argv[2] ? Number(process.argv[2]) : null;
const customer = await one<{ id: number; company_name: string }>(
  wanted
    ? "select id, company_name from customers where id = $1 and active"
    : `select id, company_name from customers where active
       order by coalesce(qbo_customer_id = 'demo-1', false) desc, id limit 1`,
  wanted ? [wanted] : [],
);
if (!customer) {
  console.error(
    wanted
      ? `No active customer with id ${wanted}.`
      : "No customers yet. Run `npm run seed-demo` (or the QuickBooks import) first, then run this again.",
  );
  await closePool();
  process.exit(1);
}

await one(
  `insert into users (email, name, role) values ($1, 'Test Admin', 'admin')
   on conflict ((lower(email))) do update set role = 'admin', customer_id = null, active = true
   returning id`,
  [TEST_ACCOUNTS.admin],
);
await one(
  `insert into users (customer_id, email, name, role) values ($1, $2, 'Test Customer', 'customer')
   on conflict ((lower(email))) do update set role = 'customer', customer_id = excluded.customer_id, active = true
   returning id`,
  [customer.id, TEST_ACCOUNTS.customer],
);

console.log(`Test admin:    ${TEST_ACCOUNTS.admin}`);
console.log(`Test customer: ${TEST_ACCOUNTS.customer} (${customer.company_name}, customer ${customer.id})`);
console.log("Set TEST_LOGIN=true in .env, run `npm run dev`, and use the buttons on /login.");
await closePool();
