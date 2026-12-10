import { describe, expect, it } from "vitest";
import { QBOError, buildSalesReceipt, extractHistoryLines, type ReceiptOrder } from "../src/lib/qbo";

function order(over: Partial<ReceiptOrder> = {}): ReceiptOrder {
  return {
    id: 42, qbo_customer_id: "58", paid_at: new Date("2026-11-20T18:00:00Z"), created_at: new Date("2026-11-20T17:55:00Z"),
    shipping: "0.00", tax: "0.00", po_number: "", billing_email: "ap@example.com", stripe_payment_intent: "pi_123",
    ...over,
  };
}

const LINES = [
  { name: "HP 26X High Yield Black", qbo_item_id: "19", qty: 4, unit_price: "89.95" },
  { name: "Brother TN-760", qbo_item_id: "23", qty: 6, unit_price: "39.95" },
];

describe("buildSalesReceipt", () => {
  it("builds the payload", () => {
    const r = buildSalesReceipt(order({ po_number: "PO-778" }), LINES, { depositAccountId: "35" });
    expect(r.CustomerRef).toEqual({ value: "58" });
    expect(r.DocNumber).toBe("W10042");
    expect(r.TxnDate).toBe("2026-11-20");
    expect(r.DepositToAccountRef).toEqual({ value: "35" });
    expect(r.CustomerMemo).toEqual({ value: "PO PO-778" });
    expect(r.PrivateNote).toContain("pi_123");
    expect(r.Line[0].Amount).toBe(359.8);
    expect(r.Line[0].SalesItemLineDetail).toEqual({ ItemRef: { value: "19" }, Qty: 4, UnitPrice: 89.95 });
    expect(r.Line.reduce((s: number, l: any) => s + l.Amount, 0)).toBeCloseTo(599.5);
    expect(r.TxnTaxDetail).toBeUndefined();
  });

  it("uses the Pacific date for the transaction", () => {
    // 05:00 UTC on Nov 21 is still Nov 20 in California.
    expect(buildSalesReceipt(order({ paid_at: new Date("2026-11-21T05:00:00Z") }), LINES).TxnDate).toBe("2026-11-20");
  });

  it("requires a shipping item when there is shipping", () => {
    expect(() => buildSalesReceipt(order({ shipping: "12.50" }), LINES)).toThrow(QBOError);
    const r = buildSalesReceipt(order({ shipping: "12.50" }), LINES, { shippingItemId: "SHIP" });
    expect(r.Line.at(-1).SalesItemLineDetail.ItemRef).toEqual({ value: "SHIP" });
  });

  it("adds tax detail", () => {
    const r = buildSalesReceipt(order({ tax: "47.84" }), LINES, { taxCodeId: "TAX" });
    expect(r.TxnTaxDetail).toEqual({ TotalTax: 47.84, TxnTaxCodeRef: { value: "TAX" } });
  });

  it("errors on a missing item id", () => {
    expect(() => buildSalesReceipt(order(), [{ ...LINES[0], qbo_item_id: null }])).toThrow(QBOError);
  });
});

describe("extractHistoryLines", () => {
  it("handles groups and skips unknowns", () => {
    const txn = {
      Id: "900",
      Line: [
        { Id: "1", DetailType: "SalesItemLineDetail", Amount: 359.8,
          SalesItemLineDetail: { ItemRef: { value: "19" }, Qty: 4, UnitPrice: 89.95 } },
        { Id: "2", DetailType: "SalesItemLineDetail", Amount: 80, // no UnitPrice: derive it
          SalesItemLineDetail: { ItemRef: { value: "23" }, Qty: 2 } },
        { Id: "3", DetailType: "SalesItemLineDetail", Amount: 10, // unknown item: skipped
          SalesItemLineDetail: { ItemRef: { value: "999" }, Qty: 1 } },
        { Id: "4", DetailType: "SalesItemLineDetail", Amount: -10, // return / credit: skipped
          SalesItemLineDetail: { ItemRef: { value: "19" }, Qty: -1 } },
        { DetailType: "SubTotalLineDetail", Amount: 439.8 },
        { Id: "5", DetailType: "GroupLineDetail", GroupLineDetail: { Line: [
          { Id: "6", DetailType: "SalesItemLineDetail", Amount: 39.95,
            SalesItemLineDetail: { ItemRef: { value: "23" }, Qty: 1, UnitPrice: 39.95 } }] } },
      ],
    };
    const rows = extractHistoryLines(txn, new Map([["19", 1], ["23", 2]]));
    expect(rows.map((r) => [r.product_id, r.qty, r.unit_price])).toEqual([
      [1, "4", "89.95"],
      [2, "2", "40.00"],
      [2, "1", "39.95"],
    ]);
  });
});
