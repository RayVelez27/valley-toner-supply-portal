/**
 * Test accounts for one-click sign-in without email (only when TEST_LOGIN=true).
 * Create them with `npm run create-test-users`.
 */

import { settings } from "./config";
import { findLoginUser, type User } from "./auth";

export const TEST_ACCOUNTS = {
  admin: "test-admin@example.com",
  customer: "test-customer@example.com",
} as const;

export type TestRole = keyof typeof TEST_ACCOUNTS;

export function isTestRole(value: unknown): value is TestRole {
  return value === "admin" || value === "customer";
}

/** The active test user for a role, or null when test sign-in is off or the account is missing. */
export async function findTestUser(role: TestRole): Promise<User | null> {
  if (!settings.testLogin) return null;
  const user = await findLoginUser(TEST_ACCOUNTS[role]);
  // Guard against an account whose role was changed (e.g. the customer promoted to admin).
  if (!user || (role === "admin") !== (user.role === "admin")) return null;
  return user;
}
