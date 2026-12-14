import { describe, expect, it } from "vitest";
import {
  buildSplitInvoicePayload,
  buildSplitInvoicePreview,
  parseSplitRef,
  qbDocKeyForPo,
  shopifyNetUnitPrice,
} from "./split-shipment.js";
import type { QboInvoice } from "../../integrations/qb/types.js";

describe("parseSplitRef", () => {
  it("parses a -N split PO", () => {
    expect(parseSplitRef("SHOP110386-1")).toEqual({
      parentOrderNumber: "110386",
      suffix: 1,
      docNumber: "110386-1",
    });
    expect(parseSplitRef("shop110386-2")?.docNumber).toBe("110386-2");
  });
  it("ignores plain POs, non-numeric refs and junk", () => {
    expect(parseSplitRef("SHOP110386")).toBeNull();
    expect(parseSplitRef("SHOP#3QPDNK9XH4-1")).toBeNull();
    expect(parseSplitRef("SHOP110386-0")).toBeNull();
    expect(parseSplitRef("MERKAZleathers")).toBeNull();
    expect(parseSplitRef(null)).toBeNull();
  });
  it("qbDocKeyForPo matches split rows to their own invoice", () => {
    expect(qbDocKeyForPo("SHOP110386-1", "110386")).toBe("110386-1");
    expect(qbDocKeyForPo("SHOP110386", "110386")).toBe("110386");
    expect(qbDocKeyForPo(null, null)).toBeNull();
  });
});

describe("shopifyNetUnitPrice", () => {
  it("takes the allocated B2B discount off the list price", () => {
    // Live 110386: MAL01G list 86 × 2, discount 86 → 43 (what QBO billed).
    expect(shopifyNetUnitPrice({ price: "86.00", quantity: 2, total_discount: "86.00" })).toBe(43);
    expect(shopifyNetUnitPrice({ price: "105.00", quantity: 1, total_discount: "52.50" })).toBe(52.5);
    expect(shopifyNetUnitPrice({ price: "32.50", quantity: 4, total_discount: "0.00" })).toBe(32.5);
  });
});

function parent(lines: Array<{ sku: string; qty: number; price: number; itemId: string }>): QboInvoice {
  return {
    Id: "900",
    DocNumber: "110386",
    CustomerRef: { value: "55", name: "Creative Elements" },
    Line: lines.map((l, i) => ({
      Id: String(i + 1),
      DetailType: "SalesItemLineDetail",
      Description: l.sku,
      Amount: l.qty * l.price,
      SalesItemLineDetail: {
        ItemRef: { value: l.itemId, name: `Item ${l.sku}` },
        Qty: l.qty,
        UnitPrice: l.price,
        TaxCodeRef: { value: "NON" },
      },
    })),
    ...({
      SalesTermRef: { value: "3", name: "Net 30" },
      ShipAddr: { Id: "77", Line1: "1 Main St" },
      BillEmail: { Address: "ap@example.com" },
    } as object),
  } as QboInvoice;
}

const shopify = {
  line_items: [
    { sku: "BHZLRS01", quantity: 1, price: "105.00", total_discount: "52.50" },
    { sku: "NHRA01", quantity: 2, price: "48.00", total_discount: "48.00" },
    { sku: "WCRA01", quantity: 2, price: "52.00", total_discount: "52.00" },
  ],
} as unknown as Parameters<typeof buildSplitInvoicePreview>[0]["shopifyOrder"];

describe("buildSplitInvoicePreview", () => {
  const split = parseSplitRef("SHOP110386-1")!;

  it("prices shipped SKUs from the parent Shopify order and reuses parent items", () => {
    const p = buildSplitInvoicePreview({
      split,
      shipped: [
        { sku: "BHZLRS01", qty: 1 },
        { sku: "NHRA01", qty: 2 },
        { sku: "WCRA01", qty: 2 },
      ],
      shopifyOrder: shopify,
      parentInvoice: parent([
        { sku: "BHZLRS01", qty: 0, price: 0, itemId: "2386" },
        { sku: "NHRA01", qty: 0, price: 0, itemId: "2436" },
      ]),
    });
    expect(p.docNumber).toBe("110386-1");
    expect(p.missingPrice).toEqual([]);
    expect(p.lines.map((l) => [l.sku, l.qty, l.unitPrice, l.itemId])).toEqual([
      ["BHZLRS01", 1, 52.5, "2386"],
      ["NHRA01", 2, 24, "2436"],
      ["WCRA01", 2, 26, null],
    ]);
    expect(p.total).toBe(52.5 + 48 + 52);
  });

  it("falls back to a non-zero parent price, else flags the SKU", () => {
    const p = buildSplitInvoicePreview({
      split,
      shipped: [
        { sku: "MAL01G", qty: 1 },
        { sku: "ZZZ99", qty: 3 },
        { sku: "NHRA01", qty: 0 },
      ],
      shopifyOrder: null,
      parentInvoice: parent([{ sku: "MAL01G", qty: 2, price: 43, itemId: "2433" }]),
    });
    expect(p.lines).toHaveLength(2);
    expect(p.lines[0]).toMatchObject({ sku: "MAL01G", unitPrice: 43, priceSource: "parent_invoice" });
    expect(p.lines[1]).toMatchObject({ sku: "ZZZ99", unitPrice: null, priceSource: "missing" });
    expect(p.missingPrice).toEqual(["ZZZ99"]);
  });

  it("collapses duplicate SKU rows", () => {
    const p = buildSplitInvoicePreview({
      split,
      shipped: [
        { sku: "NHRA01", qty: 1 },
        { sku: "nhra01", qty: 2 },
      ],
      shopifyOrder: shopify,
      parentInvoice: null,
    });
    expect(p.lines).toHaveLength(1);
    expect(p.lines[0]!.qty).toBe(3);
  });
});

describe("buildSplitInvoicePayload", () => {
  it("copies the parent header and builds SKU-described lines", () => {
    const payload = buildSplitInvoicePayload({
      parent: parent([]),
      docNumber: "110386-1",
      txnDate: "2026-12-10",
      lines: [{ sku: "NHRA01", qty: 2, unitPrice: 24, itemId: "2436", itemName: "Napkin", taxCode: null }],
    });
    expect(payload).toMatchObject({
      DocNumber: "110386-1",
      TxnDate: "2026-12-10",
      CustomerRef: { value: "55" },
      SalesTermRef: { value: "3" },
      ShipAddr: { Line1: "1 Main St" },
      BillEmail: { Address: "ap@example.com" },
    });
    expect((payload.ShipAddr as Record<string, unknown>).Id).toBeUndefined();
    expect(payload).not.toHaveProperty("Id");
    expect(payload).not.toHaveProperty("DueDate");
    const line = (payload.Line as Array<Record<string, unknown>>)[0]!;
    expect(line).toMatchObject({
      Description: "NHRA01",
      Amount: 48,
      SalesItemLineDetail: { ItemRef: { value: "2436" }, Qty: 2, UnitPrice: 24, TaxCodeRef: { value: "NON" } },
    });
  });
});
