/**
 * Print a sign-in link without sending email.
 *   npm run login-link -- you@example.com
 */

import { createLoginLink, findLoginUser } from "../src/lib/auth";
import { closePool } from "../src/lib/db";

const email = process.argv[2];
if (!email) {
  console.error("Usage: npm run login-link -- you@example.com");
  process.exit(1);
}
const user = await findLoginUser(email);
if (!user) {
  console.error(`No active user with email ${email}`);
  await closePool();
  process.exit(1);
}
console.log(await createLoginLink(user.id));
await closePool();
