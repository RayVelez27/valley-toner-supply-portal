import { describe, expect, it, vi } from "vitest";

// pushProduct talks only to the Stripe API object and the store passed in; stub the modules
// that would touch the database or mail on import.
vi.mock("../src/lib/db", () => ({ all: vi.fn(), one: vi.fn(), exec: vi.fn() }));
vi.mock("../src/lib/email", () => ({ sendAdminAlert: vi.fn() }));

import {
  idemKey, listLookupKey, productMetadata, pushProduct,
  type SyncContract, type SyncProduct, type SyncStore,
} from "../src/lib/stripe-catalog";

/** A tiny in-memory Stripe: products and prices, with lookup keys and the default-price rule. */
function fakeStripe() {
  let n = 0;
  const products = new Map<string, any>();
  const prices = new Map<string, any>();
  const calls: string[] = [];
  const missing = (id: string) => Object.assign(new Error(`No such object: ${id}`), { statusCode: 404, code: "resource_missing" });
  const api = {
    products: {
      create: vi.fn(async (params: any) => {
        calls.push("products.create");
        const p = { id: `prod_${++n}`, default_price: null, ...params };
        products.set(p.id, p);
        return p;
      }),
      update: vi.fn(async (id: string, params: any) => {
        calls.push(`products.update${params.default_price ? ":default" : ""}`);
        const p = products.get(id);
        if (!p) throw missing(id);
        Object.assign(p, params);
        return p;
      }),
    },
    prices: {
      create: vi.fn(async (params: any) => {
        calls.push("prices.create");
        if (params.transfer_lookup_key) {
          for (const pr of prices.values()) if (pr.lookup_key === params.lookup_key) pr.lookup_key = null;
        }
        const pr = { id: `price_${++n}`, active: true, ...params };
        delete pr.transfer_lookup_key;
        prices.set(pr.id, pr);
        return pr;
      }),
      update: vi.fn(async (id: string, params: any) => {
        calls.push("prices.update");
        const pr = prices.get(id);
        if (!pr) throw missing(id);
        if (params.active === false) {
          for (const p of products.values()) {
            if (p.default_price === id) throw new Error("This price cannot be archived because it is the default price of its product.");
          }
        }
        Object.assign(pr, params);
        return pr;
      }),
      list: vi.fn(async (params: any) => ({
        data: [...prices.values()].filter((pr) => params.lookup_keys.includes(pr.lookup_key)),
      })),
    },
  };
  return { api: api as any, products, prices, calls };
}

function memoryStore(p: SyncProduct, contracts: SyncContract[] = []) {
  const retired: string[] = [];
  const store: SyncStore = {
    async saveProduct(fields) {
      Object.assign(p, fields);
    },
    async saveContract(customerId, priceId, cents) {
      const c = contracts.find((x) => x.customer_id === customerId)!;
      c.stripe_price_id = priceId;
      c.stripe_price_cents = cents;
    },
    async retirementDone(priceId) {
      retired.push(priceId);
    },
  };
  return { store, retired };
}

const product = (over: Partial<SyncProduct> = {}): SyncProduct => ({
  id: 7, revision: 1, name: "TN-450 Toner", description: "", sku: "TN450", oem_equivalent: "Brother TN-450",
  color: "black", yield_pages: 2600, list_price: "49.95", active: true,
  stripe_product_id: null, stripe_price_id: null, stripe_price_cents: null, ...over,
});

const activePrices = (prices: Map<string, any>) => [...prices.values()].filter((p) => p.active);

describe("pushProduct", () => {
  it("creates the Product, its list Price, and makes it the default", async () => {
    const s = fakeStripe();
    const p = product();
    const { store } = memoryStore(p);
    await pushProduct(s.api, p, [], [], store);

    expect(s.calls).toEqual(["products.create", "prices.create", "products.update:default"]);
    const stripeProduct = s.products.get(p.stripe_product_id!)!;
    expect(stripeProduct.name).toBe("TN-450 Toner");
    expect(stripeProduct.description).toBeUndefined(); // empty description is left out on create
    expect(stripeProduct.metadata).toMatchObject({ portal_product_id: "7", sku: "TN450", color: "black", yield_pages: "2600" });
    expect(stripeProduct.default_price).toBe(p.stripe_price_id);
    const price = s.prices.get(p.stripe_price_id!)!;
    expect(price).toMatchObject({ unit_amount: 4995, currency: "usd", lookup_key: listLookupKey(7) });
    expect(p.stripe_price_cents).toBe(4995);
  });

  it("changes a price in the safe order: create, set default, then archive the old one", async () => {
    const s = fakeStripe();
    const p = product();
    const { store } = memoryStore(p);
    await pushProduct(s.api, p, [], [], store);
    const oldPrice = p.stripe_price_id!;
    s.calls.length = 0;

    p.list_price = "52.50";
    p.revision = 2;
    await pushProduct(s.api, p, [], [], store);

    expect(s.calls).toEqual(["products.update", "prices.create", "products.update:default", "prices.update"]);
    expect(p.stripe_price_id).not.toBe(oldPrice);
    expect(p.stripe_price_cents).toBe(5250);
    expect(s.prices.get(oldPrice)!.active).toBe(false);
    expect(s.prices.get(oldPrice)!.lookup_key).toBeNull(); // the lookup key moved to the new Price
    expect(activePrices(s.prices).map((x) => x.unit_amount)).toEqual([5250]);
  });

  it("only updates the Product when the price didn't change", async () => {
    const s = fakeStripe();
    const p = product();
    const { store } = memoryStore(p);
    await pushProduct(s.api, p, [], [], store);
    s.calls.length = 0;

    p.name = "TN-450 High Yield Toner";
    p.description = "";
    p.oem_equivalent = "";
    await pushProduct(s.api, p, [], [], store);

    expect(s.calls).toEqual(["products.update"]);
    const sp = s.products.get(p.stripe_product_id!)!;
    expect(sp.name).toBe("TN-450 High Yield Toner");
    expect(sp.metadata.oem_equivalent).toBe(""); // "" removes the key in Stripe
  });

  it("archives and restores without touching Prices", async () => {
    const s = fakeStripe();
    const p = product();
    const { store } = memoryStore(p);
    await pushProduct(s.api, p, [], [], store);
    s.calls.length = 0;

    p.active = false;
    await pushProduct(s.api, p, [], [], store);
    expect(s.products.get(p.stripe_product_id!)!.active).toBe(false);
    expect(s.calls).toEqual(["products.update"]);

    p.active = true;
    await pushProduct(s.api, p, [], [], store);
    expect(s.products.get(p.stripe_product_id!)!.active).toBe(true);
  });

  it("creates nothing for a never-synced archived product", async () => {
    const s = fakeStripe();
    const p = product({ active: false });
    await pushProduct(s.api, p, [], [], memoryStore(p).store);
    expect(s.calls).toEqual([]);
  });

  it("creates, changes and retires customer contract Prices", async () => {
    const s = fakeStripe();
    const p = product();
    const contracts: SyncContract[] = [
      { customer_id: 3, company_name: "Acme Dental", unit_price: "44.00", stripe_price_id: null, stripe_price_cents: null },
    ];
    const { store, retired } = memoryStore(p, contracts);
    await pushProduct(s.api, p, contracts, [], store);

    const first = contracts[0].stripe_price_id!;
    expect(s.prices.get(first)).toMatchObject({ unit_amount: 4400, nickname: "Acme Dental contract", lookup_key: "vts_p7_c3" });
    expect(s.prices.get(first)!.metadata).toMatchObject({ portal_customer_id: "3", kind: "contract" });

    contracts[0].unit_price = "42.00";
    p.revision = 2;
    await pushProduct(s.api, p, contracts, [], store);
    expect(contracts[0].stripe_price_cents).toBe(4200);
    expect(s.prices.get(first)!.active).toBe(false);

    // The contract was removed in the portal: its Price is archived.
    const last = contracts[0].stripe_price_id!;
    await pushProduct(s.api, p, [], [last], store);
    expect(s.prices.get(last)!.active).toBe(false);
    expect(retired).toEqual([last]);
    expect(activePrices(s.prices).map((x) => x.unit_amount)).toEqual([4995]);
  });

  it("recovers a Product whose id never reached the database (no duplicate)", async () => {
    const s = fakeStripe();
    const p = product();
    await pushProduct(s.api, p, [], [], memoryStore(p).store);
    const realId = p.stripe_product_id;

    // Simulate the database losing the ids after Stripe succeeded.
    const lost = product();
    await pushProduct(s.api, lost, [], [], memoryStore(lost).store);
    expect(lost.stripe_product_id).toBe(realId);
    expect(s.products.size).toBe(1);
    expect(activePrices(s.prices)).toHaveLength(1);
  });

  it("starts over when the stored Product doesn't exist (e.g. test keys swapped for live)", async () => {
    const s = fakeStripe();
    const p = product({ stripe_product_id: "prod_from_test_mode", stripe_price_id: "price_from_test_mode", stripe_price_cents: 4995 });
    await pushProduct(s.api, p, [], [], memoryStore(p).store);
    expect(p.stripe_product_id).toMatch(/^prod_\d+$/);
    expect(s.products.get(p.stripe_product_id!)!.default_price).toBe(p.stripe_price_id);
  });

  it("surfaces Stripe errors so the caller can retry", async () => {
    const s = fakeStripe();
    s.api.products.create = vi.fn(async () => {
      throw new Error("The provided key does not have the required permissions");
    });
    const p = product();
    await expect(pushProduct(s.api, p, [], [], memoryStore(p).store)).rejects.toThrow(/permissions/);
  });
});

describe("helpers", () => {
  it("idempotency keys follow the request", () => {
    expect(idemKey("k", { a: 1 })).toBe(idemKey("k", { a: 1 }));
    expect(idemKey("k", { a: 1 })).not.toBe(idemKey("k", { a: 2 }));
  });

  it("metadata leaves out empty values on create and clears them on update", () => {
    const p = product({ oem_equivalent: "", color: null, yield_pages: null });
    expect(productMetadata(p, false)).toEqual({ portal_product_id: "7", sku: "TN450" });
    expect(productMetadata(p, true)).toEqual({ portal_product_id: "7", sku: "TN450", oem_equivalent: "", color: "", yield_pages: "" });
  });
});
