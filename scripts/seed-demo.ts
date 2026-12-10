/**
 * Sample customer, products and purchase history so the portal can be clicked through
 * without QuickBooks. Prints a sign-in link for the demo customer.
 *   npm run seed-demo
 */

import { createLoginLink, findLoginUser } from "../src/lib/auth";
import { closePool, tx } from "../src/lib/db";
import { migrate } from "./migrate";

// sku, name, oem, color, yield, list price, contract price, qtys ordered
const DEMO_PRODUCTS: Array<[string, string, string, string, number, string, string | null, number[]]> = [
  ["VTS-CF226X-R", "HP 26X High Yield Black", "CF226X", "black", 9000, "104.95", "89.95", [4, 4, 3]],
  ["VTS-CF226A-R", "HP 26A Standard Black", "CF226A", "black", 3100, "62.95", "54.95", [2]],
  ["VTS-W2020X-R", "HP 414X High Yield Black", "W2020X", "black", 7500, "114.95", "99.95", [2, 2]],
  ["VTS-W2021X-R", "HP 414X High Yield Cyan", "W2021X", "cyan", 6000, "134.95", "119.95", [1, 1]],
  ["VTS-W2023X-R", "HP 414X High Yield Magenta", "W2023X", "magenta", 6000, "134.95", "119.95", [1]],
  ["VTS-W2022X-R", "HP 414X High Yield Yellow", "W2022X", "yellow", 6000, "134.95", "119.95", [1]],
  ["VTS-TN760-R", "Brother TN-760 High Yield Black", "TN-760", "black", 3000, "44.95", null, [6, 6, 5]],
  ["VTS-56F1H00-R", "Lexmark 56F1H00 High Yield Black", "56F1H00", "black", 15000, "159.95", "139.95", [1]],
];

function daysAgo(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
}

await migrate();
await tx(async (c) => {
  const cust = (
    await c.query(
      `insert into customers (qbo_customer_id, company_name, billing_email, ship_to)
       values ('demo-1', 'Harbor Point Dental Group', 'billing@example.com', $1)
       on conflict (qbo_customer_id) do update set company_name = excluded.company_name
       returning id`,
      [JSON.stringify({ line1: "1420 Harbor Point Blvd, Suite 300", city: "Fresno", state: "CA", postal_code: "93721" })],
    )
  ).rows[0].id;
  await c.query(
    `insert into users (customer_id, email, name) values ($1, 'jordan@example.com', 'Jordan Ellis')
     on conflict ((lower(email))) do nothing`,
    [cust],
  );
  for (const [i, [sku, name, oem, color, yld, listPrice, contract, qtys]] of DEMO_PRODUCTS.entries()) {
    const pid = (
      await c.query(
        `insert into products (qbo_item_id, sku, name, oem_equivalent, color, yield_pages, list_price)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (qbo_item_id) do update set name = excluded.name
         returning id`,
        [`demo-item-${i}`, sku, name, oem, color, yld, listPrice],
      )
    ).rows[0].id;
    if (contract) {
      await c.query(
        "insert into customer_prices (customer_id, product_id, unit_price) values ($1, $2, $3) on conflict do nothing",
        [cust, pid, contract],
      );
    }
    for (const [n, qty] of qtys.entries()) {
      await c.query(
        `insert into purchase_history (customer_id, product_id, qbo_txn_type, qbo_txn_id, qbo_line_id,
                                       doc_number, txn_date, qty, unit_price)
         values ($1, $2, 'Invoice', $3, $4, $5, $6, $7, $8)
         on conflict do nothing`,
        [cust, pid, `demo-inv-${n}-${i % 3}`, String(i), String(1040 + n * 3 + (i % 3)), daysAgo(30 + 45 * n + 7 * (i % 3)), qty, contract ?? listPrice],
      );
    }
  }
});

const user = await findLoginUser("jordan@example.com");
console.log("Demo data ready. Sign in as jordan@example.com:");
console.log(user ? await createLoginLink(user.id) : "(demo user is disabled)");
await closePool();
