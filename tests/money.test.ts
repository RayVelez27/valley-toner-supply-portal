import { describe, expect, it } from "vitest";
import { applyRate, computeTotals, fromCents, orderNumber, parseCart, resolvePrice, toCents } from "../src/lib/money";

describe("pricing", () => {
  it("contract price wins over list price", () => {
    expect(resolvePrice("104.95", "89.95")).toBe(8995);
    expect(resolvePrice("104.95", null)).toBe(10495);
    expect(resolvePrice("10", "0")).toBe(0); // a $0 contract price still wins
  });

  it("totals basic", () => {
    const t = computeTotals([[4, 8995], [1, 11995]]);
    expect(t).toEqual({ subtotal: 47975, shipping: 0, tax: 0, total: 47975 });
  });

  it("tax on goods only, with half-up rounding", () => {
    const t = computeTotals([[3, 3333]], { taxRate: "0.0798", shippingFlat: 1250 });
    expect(t.subtotal).toBe(9999);
    expect(t.tax).toBe(798); // 99.99 * 0.0798 = 7.979 -> 7.98
    expect(t.total).toBe(12047);
  });

  it("free shipping threshold", () => {
    expect(computeTotals([[1, 25000]], { shippingFlat: 1500, freeShippingOver: 25000 }).shipping).toBe(0);
    expect(computeTotals([[1, 24999]], { shippingFlat: 1500, freeShippingOver: 25000 }).shipping).toBe(1500);
  });

  it("converts to and from cents exactly", () => {
    expect(toCents("89.95")).toBe(8995);
    expect(toCents("0.005")).toBe(1);
    expect(toCents(0.005)).toBe(1);
    expect(toCents(89.95)).toBe(8995);
    expect(toCents("12")).toBe(1200);
    expect(toCents("-1.005")).toBe(-101);
    expect(fromCents(8995)).toBe("89.95");
    expect(fromCents(5)).toBe("0.05");
    expect(fromCents(-150)).toBe("-1.50");
    expect(() => toCents("abc")).toThrow();
  });

  it("applies rates exactly", () => {
    expect(applyRate(10000, "0.0725")).toBe(725);
    expect(applyRate(9999, "0")).toBe(0);
    expect(applyRate(15, "0.5")).toBe(8); // 7.5 rounds half up
  });
});

describe("parseCart", () => {
  it("ignores client prices and merges duplicates", () => {
    const cart = parseCart('[{"id": 3, "qty": 2, "price": "0.01"}, {"id": 3, "qty": 1}, {"id": "7", "qty": "4"}]');
    expect([...cart.entries()]).toEqual([[3, 3], [7, 4]]);
  });

  it("caps quantity", () => {
    expect([...parseCart('[{"id": 1, "qty": 5000}]').entries()]).toEqual([[1, 999]]);
  });

  it.each(["", "[]", "{}", "not json", '[{"id": 1}]', '[{"id": 1, "qty": 0}]', '[{"id": -1, "qty": 1}]', '[{"id": "x", "qty": 1}]', '["a"]'])(
    "rejects %s",
    (raw) => {
      expect(() => parseCart(raw)).toThrow();
    },
  );
});

describe("orderNumber", () => {
  it("formats order numbers", () => {
    expect(orderNumber(1)).toBe("W10001");
    expect(orderNumber(10 ** 12).length).toBeLessThanOrEqual(21); // QuickBooks DocNumber limit
  });
});
