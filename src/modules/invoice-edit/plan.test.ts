import { describe, expect, it } from "vitest";
import type { QboInvoice } from "../../integrations/qb/types.js";
import { editBlockReason, planInvoiceEdit } from "./plan.js";

function inv(over: Partial<QboInvoice> = {}): QboInvoice {
  return {
    Id: "500",
    SyncToken: "3",
    DocNumber: "19902",
    TxnDate: "2026-11-01",
    DueDate: "2026-12-01",
    TotalAmt: 300,
    Balance: 300,
    CustomerRef: { value: "77" },
    EmailStatus: "NotSet",
    Line: [
      { Id: "1", DetailType: "SalesItemLineDetail", Description: "MUG-GOLD-01 Gold mug", Amount: 100, SalesItemLineDetail: { ItemRef: { value: "11", name: "Gold mug" }, Qty: 4, UnitPrice: 25, TaxCodeRef: { value: "NON" } } },
      { Id: "2", DetailType: "SalesItemLineDetail", Description: "PLATE-SILVER", Amount: 200, SalesItemLineDetail: { ItemRef: { value: "12", name: "Silver plate" }, Qty: 2, UnitPrice: 100, TaxCodeRef: { value: "NON" } } },
      { DetailType: "SubTotalLineDetail", Amount: 300 },
    ],
    CustomField: [{ DefinitionId: "1", Name: "P.O. Number", StringValue: "PO-1" }],
    ...over,
  };
}

describe("invoice edit planner", () => {
  it("refuses paid, part-paid and void invoices", () => {
    expect(editBlockReason({ TotalAmt: 300, Balance: 0 })).toMatch(/fully paid/);
    expect(editBlockReason({ TotalAmt: 300, Balance: 120 })).toMatch(/part-paid \(\$180\.00 received of \$300\.00\)/);
    expect(editBlockReason({ TotalAmt: 300, Balance: 300 }, "void")).toMatch(/void/);
    expect(editBlockReason({ TotalAmt: 300, Balance: 300 })).toBeNull();
    const p = planInvoiceEdit(inv({ Balance: 0 }), { customerMemo: "x" });
    expect(p.ok).toBe(false);
  });

  it("edits qty/price, removes and adds lines, sends the FULL line list without the subtotal row", () => {
    const p = planInvoiceEdit(
      inv(),
      {
        lineEdits: [{ lineId: "1", qty: 2 }, { lineId: "2", remove: true }],
        addLines: [{ sku: "CUP-01", qty: 3, unitPrice: 10 }],
      },
      [{ itemId: "99", name: "Cup" }],
    );
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    const lines = p.payload.Line as Array<Record<string, unknown>>;
    expect(lines).toHaveLength(2);
    expect(lines.some((l) => l.DetailType === "SubTotalLineDetail")).toBe(false);
    expect(lines[0]).toMatchObject({ Id: "1", Amount: 50, SalesItemLineDetail: { Qty: 2, UnitPrice: 25 } });
    expect(lines[1]).toMatchObject({ Amount: 30, SalesItemLineDetail: { ItemRef: { value: "99" }, Qty: 3, UnitPrice: 10, TaxCodeRef: { value: "NON" } } });
    expect(p.subtotalBefore).toBe(300);
    expect(p.subtotalAfter).toBe(80);
    expect(p.payload).toMatchObject({ Id: "500", SyncToken: "3", sparse: true });
    expect(p.rows.map((r) => r.field)).toEqual(["Line 1", "Remove line 2", "Add line", "Subtotal"]);
  });

  it("added lines copy the invoice's tax code (alice: no untaxed line on a taxable invoice)", () => {
    const taxed = inv();
    for (const l of taxed.Line!) if (l.SalesItemLineDetail) l.SalesItemLineDetail.TaxCodeRef = { value: "TAX" };
    const p = planInvoiceEdit(taxed, { addLines: [{ sku: "CUP-01", qty: 1, unitPrice: 5 }] }, [{ itemId: "99", name: "Cup" }]);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    const added = (p.payload.Line as Array<{ SalesItemLineDetail?: { TaxCodeRef?: { value: string } } }>).at(-1)!;
    expect(added.SalesItemLineDetail?.TaxCodeRef?.value).toBe("TAX");
  });

  it("header-only edits don't send lines", () => {
    const p = planInvoiceEdit(inv(), {
      dueDate: "2026-12-15",
      customerMemo: "Thanks!",
      trackingNum: "1Z999",
      shipVia: "UPS",
      customFields: [{ name: "p.o. number", value: "PO-77" }],
      billEmail: "ap@shop.com",
    });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.payload.Line).toBeUndefined();
    expect(p.payload).toMatchObject({
      DueDate: "2026-12-15",
      CustomerMemo: { value: "Thanks!" },
      TrackingNum: "1Z999",
      ShipMethodRef: { value: "UPS", name: "UPS" },
      BillEmail: { Address: "ap@shop.com" },
    });
    expect(p.payload.CustomField).toEqual([{ DefinitionId: "1", Name: "P.O. Number", Type: "StringType", StringValue: "PO-77" }]);
  });

  it("validates: unknown line, bad dates, due before invoice date, unknown custom field, nothing to do, no lines left", () => {
    expect(planInvoiceEdit(inv(), { lineEdits: [{ lineId: "9", qty: 1 }] })).toMatchObject({ ok: false, error: expect.stringMatching(/isn't on this invoice/) });
    expect(planInvoiceEdit(inv(), { dueDate: "15/12/2026" })).toMatchObject({ ok: false });
    expect(planInvoiceEdit(inv(), { dueDate: "2026-10-01" })).toMatchObject({ ok: false, error: expect.stringMatching(/before the invoice date/) });
    expect(planInvoiceEdit(inv(), { customFields: [{ name: "Job", value: "x" }] })).toMatchObject({ ok: false, error: expect.stringMatching(/P\.O\. Number/) });
    expect(planInvoiceEdit(inv(), {})).toMatchObject({ ok: false, error: expect.stringMatching(/Nothing to change/) });
    expect(planInvoiceEdit(inv(), { lineEdits: [{ lineId: "1", remove: true }, { lineId: "2", remove: true }] })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/no lines/),
    });
    expect(planInvoiceEdit(inv(), { lineEdits: [{ lineId: "1", qty: 0 }] })).toMatchObject({ ok: false });
  });

  it("warns when already emailed, and when terms change without a due date", () => {
    const p = planInvoiceEdit(inv({ EmailStatus: "EmailSent" }), { terms: { id: "3", name: "Net 60" } });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.warnings.join(" ")).toMatch(/already been emailed/);
    expect(p.warnings.join(" ")).toMatch(/doesn't move the due date/);
    expect(p.payload.SalesTermRef).toEqual({ value: "3", name: "Net 60" });
  });
});
