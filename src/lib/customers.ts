/** Customers created and edited in the portal (QuickBooks is "coming soon"). */

import type { ShipTo } from "./auth";

export interface CustomerInput {
  company_name: string;
  billing_email: string;
  ship_to: ShipTo;
  active: boolean;
}

export type FieldErrors = Record<string, string>;

const text = (form: FormData, key: string, max: number) => String(form.get(key) ?? "").trim().slice(0, max);

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Read and validate the customer form. `active` is a checkbox (unchecked = inactive). */
export function parseCustomerForm(form: FormData): { values: CustomerInput; errors: FieldErrors } {
  const errors: FieldErrors = {};
  const company_name = text(form, "company_name", 200);
  const billing_email = text(form, "billing_email", 200).toLowerCase();
  if (!company_name) errors.company_name = "Enter the company name.";
  if (billing_email && !EMAIL_RE.test(billing_email)) errors.billing_email = "Enter a valid email address.";

  const ship_to: ShipTo = {};
  for (const key of ["line1", "line2", "city", "state", "postal_code"] as const) {
    const value = text(form, key, key === "state" ? 40 : 120);
    if (value) ship_to[key] = value;
  }
  const active = form.get("active") !== null;
  return { values: { company_name, billing_email, ship_to, active }, errors };
}
