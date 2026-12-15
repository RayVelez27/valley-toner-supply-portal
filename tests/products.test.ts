import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/db", () => ({ all: vi.fn(), one: vi.fn(), exec: vi.fn(), tx: vi.fn() }));

import { diffProduct, parsePrice, parseProductForm, type ProductInput } from "../src/lib/products";
import { checkoutLineItem, type StripeCatalogRow } from "../src/lib/stripe";
import { parseCustomerForm } from "../src/lib/customers";

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

describe("parsePrice", () => {
  it("accepts normal prices and normalizes them", () => {
    expect(parsePrice("49.95")).toBe("49.95");
    expect(parsePrice("$1,250")).toBe("1250.00");
    expect(parsePrice("12.5")).toBe("12.50");
    expect(parsePrice(".99")).toBe("0.99");
    expect(parsePrice("0")).toBe("0.00");
  });
  it("rejects junk, negatives, extra decimals and absurd amounts", () => {
    for (const bad of ["", "abc", "-5", "12.345", "1e3", "100000.01", "12..5"]) expect(parsePrice(bad)).toBeNull();
  });
});

describe("parseProductForm", () => {
  it("reads a valid product", () => {
    const { values, errors } = parseProductForm(form({
      name: "  TN-450 Toner ", list_price: "$49.95", sku: "TN450", color: "Black", yield_pages: "2,600", active: "1",
    }));
    expect(errors).toEqual({});
    expect(values).toMatchObject({ name: "TN-450 Toner", list_price: "49.95", color: "black", yield_pages: 2600, active: true });
  });
  it("reports each bad field", () => {
    const { errors, values } = parseProductForm(form({ name: "", list_price: "free", color: "green", yield_pages: "-3" }));
    expect(Object.keys(errors).sort()).toEqual(["color", "list_price", "name", "yield_pages"]);
    expect(values.active).toBe(false); // unchecked box
  });
  it("requires a price", () => {
    expect(parseProductForm(form({ name: "X" })).errors.list_price).toMatch(/Enter a list price/);
  });
});

describe("diffProduct", () => {
  const base: ProductInput = {
    name: "TN-450", sku: "TN450", description: "", list_price: "49.95", oem_equivalent: "", color: "black", yield_pages: 2600, active: true,
  };
  it("lists only what changed, with readable labels", () => {
    const before = { ...base, list_price: "49.950" as string, yield_pages: 2600 };
    expect(diffProduct(before, { ...base, list_price: "52.50", active: false })).toEqual({
      "List price": ["49.95", "52.50"],
      Active: ["Yes", "No"],
    });
  });
  it("treats null and empty as the same", () => {
    expect(diffProduct({ ...base, color: null }, { ...base, color: null })).toEqual({});
  });
});

describe("checkoutLineItem", () => {
  const line = { product_id: 7, sku: "TN450", name: "TN-450", qty: 2, unit_price: "44.00" };
  const row = (over: Partial<StripeCatalogRow> = {}): StripeCatalogRow => ({
    stripe_product_id: "prod_1", stripe_price_id: "price_list", stripe_price_cents: 4995, stripe_sync_status: "synced",
    contract_price: "44.00", contract_price_id: "price_c", contract_price_cents: 4400, ...over,
  });

  it("uses the customer's contract Price when it matches the amount", () => {
    expect(checkoutLineItem(line, row())).toEqual({ price: "price_c", quantity: 2 });
  });
  it("uses the list Price for customers without their own price", () => {
    const l = { ...line, unit_price: "49.95" };
    expect(checkoutLineItem(l, row({ contract_price: null, contract_price_id: null, contract_price_cents: null }))).toEqual({ price: "price_list", quantity: 2 });
  });
  it("never charges a stale Stripe amount: falls back to an inline price on the Product", () => {
    expect(checkoutLineItem(line, row({ contract_price_cents: 4500 }))).toEqual({
      price_data: { currency: "usd", unit_amount: 4400, product: "prod_1" }, quantity: 2,
    });
  });
  it("doesn't depend on Stripe while a sync is pending or the product was never synced", () => {
    for (const r of [row({ stripe_sync_status: "pending" }), row({ stripe_product_id: null }), undefined]) {
      expect(checkoutLineItem(line, r)).toEqual({
        price_data: { currency: "usd", unit_amount: 4400, product_data: { name: "TN-450", description: "SKU TN450" } }, quantity: 2,
      });
    }
  });
});

describe("parseCustomerForm", () => {
  it("reads a customer with an address", () => {
    const { values, errors } = parseCustomerForm(form({
      company_name: "Acme Dental", billing_email: "AP@Acme.com", line1: "1 Main St", city: "Fresno", state: "CA", postal_code: "93701", active: "1",
    }));
    expect(errors).toEqual({});
    expect(values).toEqual({
      company_name: "Acme Dental", billing_email: "ap@acme.com", active: true,
      ship_to: { line1: "1 Main St", city: "Fresno", state: "CA", postal_code: "93701" },
    });
  });
  it("needs a name and a valid email", () => {
    const { errors } = parseCustomerForm(form({ company_name: " ", billing_email: "nope" }));
    expect(Object.keys(errors).sort()).toEqual(["billing_email", "company_name"]);
  });
});
