// Feldart AI invoice edits — the I/O around plan.ts. The proposal preview and
// the executor both call loadInvoiceEditPlan, so the card the user confirms is
// built from the same live QuickBooks invoice data as the change that's sent
// (and the hub's stale-check re-runs it at Confirm).

import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { z } from "zod";
import { db } from "../../db/index.js";
import { invoices } from "../../db/schema/invoices.js";
import { customers } from "../../db/schema/customers.js";
import { auditLog } from "../../db/schema/audit.js";
import { QboClient } from "../../integrations/qb/client.js";
import type { QboInvoice } from "../../integrations/qb/types.js";
import { createLogger } from "../../lib/logger.js";
import { planInvoiceEdit, type InvoiceEditRequest, type PlanRow, type ResolvedItem } from "./plan.js";

const log = createLogger({ component: "invoice-edit" });

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const EMAIL = z.string().trim().email().max(254);

export const EditInvoiceArgs = z
  .object({
    invoiceId: z.string().min(1).max(64),
    lineEdits: z
      .array(
        z.object({
          lineId: z.string().min(1).max(16),
          qty: z.number().positive().max(100000).optional(),
          unitPrice: z.number().min(0).max(1000000).optional(),
          description: z.string().max(4000).optional(),
          remove: z.boolean().optional(),
        }),
      )
      .max(100)
      .optional(),
    addLines: z
      .array(
        z.object({
          sku: z.string().trim().min(1).max(100),
          qbItemId: z.string().max(32).optional(),
          qty: z.number().positive().max(100000),
          unitPrice: z.number().min(0).max(1000000),
          description: z.string().max(4000).optional(),
        }),
      )
      .max(50)
      .optional(),
    txnDate: DATE.optional(),
    dueDate: DATE.optional(),
    terms: z.string().trim().min(1).max(100).optional(),
    customerMemo: z.string().max(1000).optional(),
    trackingNum: z.string().max(100).optional(),
    shipDate: DATE.optional(),
    shipVia: z.string().max(100).optional(),
    customFields: z.array(z.object({ name: z.string().min(1).max(60), value: z.string().max(200) })).max(5).optional(),
    billEmail: EMAIL.optional(),
    // Array so the hub's typed-guard checks each address on its own; [] clears Cc.
    billEmailCc: z.array(EMAIL).max(10).optional(),
    resendAfterEdit: z.boolean().optional(),
  })
  .strict();
export type EditInvoiceArgsT = z.infer<typeof EditInvoiceArgs>;

export type LoadedEdit =
  | { ok: false; error: string }
  | {
      ok: true;
      qbo: QboInvoice;
      localInvoiceId: string;
      customerId: string;
      docNumber: string | null;
      customerName: string | null;
      payload: Record<string, unknown>;
      rows: PlanRow[];
      warnings: string[];
    };

/** Resolve one added line's QBO item: an explicit qbItemId, else the single ACTIVE item with that SKU. */
export async function resolveItem(qb: QboClient, sku: string, qbItemId?: string): Promise<ResolvedItem | string> {
  if (qbItemId) {
    const item = await qb.getItemById(qbItemId);
    if (!item) return `QuickBooks item ${qbItemId} doesn't exist.`;
    return { itemId: item.Id, name: item.Name };
  }
  const items = (await qb.getItemsBySku(sku)).filter((i) => i.Active !== false);
  if (items.length === 1) return { itemId: items[0]!.Id, name: items[0]!.Name };
  if (items.length === 0) return `No active QuickBooks item has SKU "${sku}" — check the SKU.`;
  return `SKU "${sku}" matches ${items.length} QuickBooks items (${items.map((i) => `${i.Name} = id ${i.Id}`).join("; ")}) — pass qbItemId for the right one.`;
}

export async function loadInvoiceEditPlan(args: EditInvoiceArgsT, qb: QboClient = new QboClient()): Promise<LoadedEdit> {
  const [row] = await db
    .select({ id: invoices.id, qbInvoiceId: invoices.qbInvoiceId, status: invoices.status, docNumber: invoices.docNumber, customerId: invoices.customerId, customerName: customers.displayName })
    .from(invoices)
    .leftJoin(customers, eq(customers.id, invoices.customerId))
    .where(eq(invoices.id, args.invoiceId))
    .limit(1);
  if (!row) return { ok: false, error: `invoiceId "${args.invoiceId}" does not exist — use the id from find_invoice.` };
  const live = await qb.getInvoiceById(row.qbInvoiceId);
  if (!live) return { ok: false, error: "QuickBooks no longer has that invoice (deleted?)." };

  const req: InvoiceEditRequest = {
    lineEdits: args.lineEdits,
    addLines: args.addLines?.map(({ qbItemId: _ignored, ...a }) => a),
    txnDate: args.txnDate,
    dueDate: args.dueDate,
    customerMemo: args.customerMemo,
    trackingNum: args.trackingNum,
    shipDate: args.shipDate,
    shipVia: args.shipVia,
    customFields: args.customFields,
    billEmail: args.billEmail,
    billEmailCc: args.billEmailCc?.join(", "),
  };
  if (args.terms) {
    const terms = (await qb.getTerms()).filter((t) => t.Active !== false);
    const t = terms.find((x) => x.Name.trim().toLowerCase() === args.terms!.trim().toLowerCase());
    if (!t) return { ok: false, error: `No QuickBooks terms called "${args.terms}" (have: ${terms.map((x) => x.Name).join(", ")}).` };
    req.terms = { id: t.Id, name: t.Name };
  }
  const resolved: ResolvedItem[] = [];
  for (const a of args.addLines ?? []) {
    const r = await resolveItem(qb, a.sku, a.qbItemId);
    if (typeof r === "string") return { ok: false, error: r };
    resolved.push(r);
  }

  const plan = planInvoiceEdit(live, req, resolved, row.status);
  if (!plan.ok) return plan;
  return {
    ok: true,
    qbo: live,
    localInvoiceId: row.id,
    customerId: row.customerId,
    docNumber: row.docNumber,
    customerName: row.customerName,
    payload: plan.payload,
    rows: plan.rows,
    warnings: plan.warnings,
  };
}

/** Card rows: invoice line, then the changes, then warnings and the resend note. */
export async function previewInvoiceEdit(args: EditInvoiceArgsT): Promise<{ ok: true; rows: PlanRow[] } | { ok: false; error: string }> {
  const l = await loadInvoiceEditPlan(args);
  if (!l.ok) return l;
  const rows: PlanRow[] = [
    { field: "Invoice", value: `${l.docNumber ?? "?"} — ${l.customerName ?? "?"} — total $${Number(l.qbo.TotalAmt ?? 0).toFixed(2)}` },
    ...l.rows,
    ...l.warnings.map((w) => ({ field: "⚠ Note", value: w })),
  ];
  if (args.resendAfterEdit) rows.push({ field: "Then", value: "Re-send the updated invoice to the customer from QuickBooks" });
  return { ok: true, rows };
}

export type ApplyResult = { ok: true; note?: string } | { ok: false; error: string };

export async function applyInvoiceEdit(
  args: EditInvoiceArgsT,
  ctx: { userId: string; proposalId?: string | null },
  qb: QboClient = new QboClient(),
): Promise<ApplyResult> {
  const l = await loadInvoiceEditPlan(args, qb);
  if (!l.ok) return l;
  const updated = await qb.updateInvoice(l.payload);
  log.info({ invoiceId: l.localInvoiceId, qbInvoiceId: l.qbo.Id, proposalId: ctx.proposalId }, "invoice edited from Feldart AI");

  // Best-effort follow-ups — the QBO change has landed; none of these may
  // turn it into a "failure" (a retry would re-apply line edits).
  const notes: string[] = [];
  try {
    await db.insert(auditLog).values({
      id: nanoid(24),
      userId: ctx.userId,
      action: "invoice.edited_in_qbo",
      entityType: "invoice",
      entityId: l.localInvoiceId,
      before: { totalAmt: l.qbo.TotalAmt ?? null, syncToken: l.qbo.SyncToken ?? null },
      after: { changes: l.rows, totalAmt: updated.TotalAmt ?? null, aiProposalId: ctx.proposalId ?? null },
    });
  } catch (err) {
    log.error({ err, invoiceId: l.localInvoiceId }, "invoice edit: QBO updated but audit insert failed");
    notes.push("audit row failed to write");
  }
  try {
    const { syncOneCustomer } = await import("../../integrations/qb/sync.js");
    await syncOneCustomer(l.qbo.CustomerRef.value, qb);
  } catch (err) {
    log.warn({ err, invoiceId: l.localInvoiceId }, "invoice edit: refresh from QBO failed — next sync picks it up");
    notes.push("finance will show the change after the next QuickBooks sync");
  }
  if (args.resendAfterEdit) {
    try {
      const [invoice] = await db.select().from(invoices).where(eq(invoices.id, l.localInvoiceId)).limit(1);
      const [customer] = await db.select().from(customers).where(eq(customers.id, l.customerId)).limit(1);
      if (!invoice || !customer) throw new Error("invoice or customer missing after edit");
      const { sendInvoiceViaQbo } = await import("../invoice-send/send-via-qbo.js");
      await sendInvoiceViaQbo({ customer, invoice, userId: ctx.userId });
    } catch (err) {
      log.error({ err, invoiceId: l.localInvoiceId }, "invoice edit: saved but resend failed");
      notes.push(`saved, but the resend failed (${err instanceof Error ? err.message : String(err)}) — resend it with send_invoice_qbo`);
    }
  }
  return notes.length ? { ok: true, note: notes.join("; ") } : { ok: true };
}
