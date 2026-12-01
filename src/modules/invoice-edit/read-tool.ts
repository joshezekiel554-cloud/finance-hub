// Feldart AI read tool: the LIVE QuickBooks lines of one invoice, with the
// line ids edit_invoice_qbo needs. Finance's mirror (invoice_lines) has no QBO
// line ids, and the live read also shows the exact current values the edit
// card will compare against.

import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/index.js";
import { invoices } from "../../db/schema/invoices.js";
import { customers } from "../../db/schema/customers.js";
import { QboClient } from "../../integrations/qb/client.js";
import { ToolInputError, type ToolDef } from "../ai-tools/finance-tools.js";
import { editBlockReason } from "./plan.js";

type QboInvoiceExtras = { ShipDate?: string; TrackingNum?: string; ShipMethodRef?: { name?: string }; SalesTermRef?: { name?: string } };

export const INVOICE_LINES_TOOL: ToolDef = {
  name: "invoice_lines",
  ops: true,
  description:
    "Read one invoice LIVE from QuickBooks: its lines with line ids (needed for edit_invoice_qbo lineEdits), quantities, unit prices, amounts, plus dates, terms, message, tracking/ship fields, custom fields (e.g. P.O. Number), billing email, and whether it can be edited (paid / part-paid / void can't). Pass the finance invoiceId from find_invoice.",
  input_schema: {
    type: "object",
    properties: { invoiceId: { type: "string", description: "Finance invoice id from find_invoice." } },
    required: ["invoiceId"],
    additionalProperties: false,
  },
  async run(input) {
    const p = z.object({ invoiceId: z.string().min(1).max(64) }).safeParse(input);
    if (!p.success) throw new ToolInputError("invoiceId is required");
    const [row] = await db
      .select({ qbInvoiceId: invoices.qbInvoiceId, status: invoices.status, docNumber: invoices.docNumber, customer: customers.displayName })
      .from(invoices)
      .leftJoin(customers, eq(customers.id, invoices.customerId))
      .where(eq(invoices.id, p.data.invoiceId))
      .limit(1);
    if (!row) throw new ToolInputError(`invoiceId "${p.data.invoiceId}" does not exist — use find_invoice.`);
    const inv = await new QboClient().getInvoiceById(row.qbInvoiceId);
    if (!inv) throw new ToolInputError("QuickBooks no longer has that invoice.");
    const x = inv as typeof inv & QboInvoiceExtras;
    const blocked = editBlockReason(inv, row.status);
    return {
      invoice: row.docNumber,
      customer: row.customer,
      canEdit: blocked === null,
      cannotEditBecause: blocked,
      invoiceDate: inv.TxnDate ?? null,
      dueDate: inv.DueDate ?? null,
      terms: x.SalesTermRef?.name ?? null,
      total: inv.TotalAmt ?? null,
      balance: inv.Balance ?? null,
      emailed: inv.EmailStatus === "EmailSent",
      message: inv.CustomerMemo?.value ?? null,
      trackingNum: x.TrackingNum ?? null,
      shipDate: x.ShipDate ?? null,
      shipVia: x.ShipMethodRef?.name ?? null,
      customFields: (inv.CustomField ?? []).map((f) => ({ name: f.Name ?? null, value: f.StringValue ?? null })),
      billEmail: inv.BillEmail?.Address ?? null,
      billEmailCc: inv.BillEmailCc?.Address ?? null,
      lines: (inv.Line ?? [])
        .filter((l) => l.DetailType === "SalesItemLineDetail")
        .map((l) => ({
          lineId: l.Id ?? null,
          description: l.Description ?? null,
          item: l.SalesItemLineDetail?.ItemRef?.name ?? null,
          qty: l.SalesItemLineDetail?.Qty ?? null,
          unitPrice: l.SalesItemLineDetail?.UnitPrice ?? null,
          amount: l.Amount ?? null,
        })),
    };
  },
};
