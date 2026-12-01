// Feldart AI ↔ credit memos (operator 2026-12-01, idea #3): "give Bais
// Hasforim 10% off the Chanukah tables on invoice 19902" → a Confirm card →
// the SAME Damage / Discount flow the Returns page runs: create the RMA, add
// the lines, approve (allocates DC##### / CR##### from the shared counter),
// issue the credit memo in QuickBooks, and optionally email it to the
// customer's invoice addresses. Money out → finance admins only.

import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { z } from "zod";
import { db } from "../../db/index.js";
import { customers } from "../../db/schema/customers.js";
import { activities } from "../../db/schema/crm.js";
import { users } from "../../db/schema/auth.js";
import { QboClient } from "../../integrations/qb/client.js";
import { resolveRecipients } from "../customer-emails/recipients.js";
import { resolveItem } from "../invoice-edit/service.js";
import { defaultCustomerMemo } from "./credit-memo-kind.js";
import { addRmaItem, approveRma, createRma, issueCreditMemo } from "./rma-service.js";
import { createLogger } from "../../lib/logger.js";

const log = createLogger({ component: "returns.chat-credit-memo" });

export type PreviewRow = { field: string; value: string };

export const CHAT_CM_MAX = 25_000;

export const CreditMemoArgs = z
  .object({
    customerId: z.string().min(1).max(24),
    type: z.enum(["discount", "damage"]),
    lines: z
      .array(
        z.object({
          sku: z.string().trim().min(1).max(100),
          qbItemId: z.string().max(32).optional(),
          qty: z.number().positive().max(100000),
          unitPrice: z.number().positive().max(100000),
          invoiceDocNumber: z.string().trim().max(32).optional(),
          description: z.string().trim().max(500).optional(),
        }),
      )
      .min(1)
      .max(50),
    reason: z.string().trim().min(1).max(500),
    emailCustomer: z.boolean().default(false),
  })
  .strict();
export type CreditMemoArgsT = z.infer<typeof CreditMemoArgs>;

const money = (n: number) => `$${n.toFixed(2)}`;
const round2 = (n: number) => Math.round(n * 100) / 100;

async function customerFor(id: string) {
  const [c] = await db.select().from(customers).where(eq(customers.id, id)).limit(1);
  return c ?? null;
}

async function invoiceRecipients(c: NonNullable<Awaited<ReturnType<typeof customerFor>>>) {
  return resolveRecipients("invoice", {
    primaryEmail: c.primaryEmail,
    billingEmails: c.billingEmails as string[] | null,
    invoiceToEmails: c.invoiceToEmails as string[] | null,
    invoiceCcEmails: c.invoiceCcEmails as string[] | null,
    invoiceBccEmails: c.invoiceBccEmails as string[] | null,
    statementToEmails: c.statementToEmails as string[] | null,
    statementCcEmails: c.statementCcEmails as string[] | null,
    statementBccEmails: c.statementBccEmails as string[] | null,
    tags: c.tags as string[] | null,
  });
}

type LineCheck = { invoicedUnit: number | null; currentPrice: number | null; taxedInvoice: boolean };

/**
 * Typo guard (review): per line, what was invoiced per unit (when the line
 * names its invoice) or the item's current price, and whether that invoice
 * was taxed. Throws when a credit per unit exceeds what was invoiced.
 */
async function checkLines(
  a: CreditMemoArgsT,
  items: Array<{ itemId: string; name: string }>,
  qb: QboClient,
): Promise<LineCheck[]> {
  const { invoices } = await import("../../db/schema/invoices.js");
  const cache = new Map<string, Awaited<ReturnType<QboClient["getInvoiceById"]>>>();
  const out: LineCheck[] = [];
  for (const [i, l] of a.lines.entries()) {
    const item = items[i]!;
    let invoicedUnit: number | null = null;
    let taxedInvoice = false;
    let currentPrice: number | null = null;
    if (l.invoiceDocNumber) {
      const doc = l.invoiceDocNumber.replace(/^#/, "");
      if (!cache.has(doc)) {
        const [row] = await db.select({ qbId: invoices.qbInvoiceId, customerId: invoices.customerId }).from(invoices).where(eq(invoices.docNumber, doc)).limit(1);
        if (!row) throw new Error(`Invoice ${doc} isn't in finance — check the number.`);
        if (row.customerId !== a.customerId) throw new Error(`Invoice ${doc} belongs to a different customer.`);
        cache.set(doc, await qb.getInvoiceById(row.qbId));
      }
      const inv = cache.get(doc);
      if (!inv) throw new Error(`QuickBooks no longer has invoice ${doc}.`);
      taxedInvoice = Number(inv.TxnTaxDetail?.TotalTax ?? 0) > 0;
      const line = (inv.Line ?? []).find((x) => x.SalesItemLineDetail?.ItemRef?.value === item.itemId);
      if (!line) throw new Error(`${item.name} (${l.sku}) isn't on invoice ${doc}.`);
      invoicedUnit = Number(line.SalesItemLineDetail?.UnitPrice ?? line.Amount ?? 0);
      if (l.unitPrice > invoicedUnit + 0.005) {
        throw new Error(`Line ${i + 1}: a credit of ${money(l.unitPrice)} per unit is more than the ${money(invoicedUnit)} invoiced per unit on ${doc} — check the amount.`);
      }
    } else {
      const it = await qb.getItemById(item.itemId);
      currentPrice = it?.UnitPrice != null ? Number(it.UnitPrice) : null;
    }
    out.push({ invoicedUnit, currentPrice, taxedInvoice });
  }
  return out;
}

/** Resolve every line's QBO item (single active item per SKU, else qbItemId). */
async function resolveLines(a: CreditMemoArgsT, qb: QboClient) {
  const out: Array<{ itemId: string; name: string }> = [];
  for (const l of a.lines) {
    const r = await resolveItem(qb, l.sku, l.qbItemId);
    if (typeof r === "string") throw new Error(r);
    out.push(r);
  }
  return out;
}

export async function previewChatCreditMemo(raw: Record<string, unknown>): Promise<PreviewRow[]> {
  const a = CreditMemoArgs.parse(raw);
  const c = await customerFor(a.customerId);
  if (!c) throw new Error(`customerId "${a.customerId}" does not exist — look it up with find_customer.`);
  if (!c.qbCustomerId) throw new Error(`${c.displayName} isn't linked to QuickBooks, so a credit memo can't be made.`);
  const qb = new QboClient();
  const items = await resolveLines(a, qb);
  const checks = await checkLines(a, items, qb);
  const total = round2(a.lines.reduce((s, l) => s + l.qty * l.unitPrice, 0));
  if (total > CHAT_CM_MAX) throw new Error(`That's a ${money(total)} credit — over the ${money(CHAT_CM_MAX)} chat limit. Do it on the Returns page.`);
  const rows: PreviewRow[] = [
    { field: "Customer", value: c.displayName },
    { field: "Type", value: a.type === "discount" ? "Discount credit memo (numbered CR#####)" : "Damage credit memo (numbered DC#####)" },
  ];
  a.lines.forEach((l, i) => {
    const ck = checks[i]!;
    const basis =
      ck.invoicedUnit !== null
        ? ` (of ${money(ck.invoicedUnit)} invoiced per unit on ${l.invoiceDocNumber})`
        : ck.currentPrice !== null
          ? ` (current price ${money(ck.currentPrice)})`
          : "";
    rows.push({
      field: `Line ${i + 1}`,
      value: `${items[i]!.name} (${l.sku}) — ${l.qty} × ${money(l.unitPrice)}${basis} = ${money(round2(l.qty * l.unitPrice))}`,
    });
    if (ck.invoicedUnit === null && ck.currentPrice !== null && l.unitPrice > ck.currentPrice + 0.005) {
      rows.push({ field: "⚠ Check", value: `Line ${i + 1}: ${money(l.unitPrice)} credit per unit is MORE than the item's current price ${money(ck.currentPrice)} — is that a typo?` });
    }
  });
  if (checks.some((c) => c.taxedInvoice)) {
    rows.push({ field: "⚠ Tax", value: "The original invoice was taxed — this credit excludes tax. Do it on the Returns page if the tax should be credited too." });
  }
  rows.push({ field: "Credit total", value: `${money(total)} (before any tax)` });
  rows.push({ field: "Memo on credit", value: defaultCustomerMemo(a.type) });
  rows.push({ field: "Reason (internal)", value: a.reason });
  if (a.emailCustomer) {
    const r = await invoiceRecipients(c);
    if (r.to.length === 0) throw new Error(`${c.displayName} has no invoice email on file — add one, or create it without emailing.`);
    rows.push({ field: "Email", value: `QuickBooks emails it to ${r.to.join(", ")}${r.cc.length ? ` (cc ${r.cc.join(", ")})` : ""}` });
  } else {
    rows.push({ field: "Email", value: "Not emailed — send it later from finance" });
  }
  rows.push({ field: "Also", value: "Creates the credit in QuickBooks straight away on Confirm (it reduces what they owe)" });
  return rows;
}

export async function executeChatCreditMemo(
  raw: unknown,
  ctx: { userId: string },
): Promise<{ ok: true; note?: string } | { ok: false; error: string }> {
  const a = CreditMemoArgs.parse(raw);
  const c = await customerFor(a.customerId);
  if (!c?.qbCustomerId) return { ok: false, error: "customer missing or not linked to QuickBooks" };
  const qb = new QboClient();
  const items = await resolveLines(a, qb);
  // Same guard as the card, re-run at execution (a typo can't slip through).
  await checkLines(a, items, qb);

  const rma = await createRma({
    customerId: c.id,
    qbCustomerId: c.qbCustomerId,
    returnType: a.type,
    createdByUserId: ctx.userId,
    notes: `Via Feldart AI: ${a.reason}`,
  });
  for (const [i, l] of a.lines.entries()) {
    await addRmaItem(rma.id, {
      qbItemId: items[i]!.itemId,
      sku: l.sku,
      name: l.description ?? items[i]!.name,
      quantity: String(l.qty),
      unitPrice: l.unitPrice.toFixed(4),
      classification: a.type,
      reason: a.reason,
      originalInvoiceDocNumber: l.invoiceDocNumber ?? null,
    });
  }
  const approved = await approveRma(rma.id, { userId: ctx.userId });
  if (!approved || !approved.ok) {
    return { ok: false, error: `created RMA but couldn't approve it (${approved && !approved.ok ? approved.reason : "not found"}) — finish it on the Returns page` };
  }
  const issued = await issueCreditMemo(rma.id, { userId: ctx.userId, applyTax: false });
  if (!issued || !issued.ok) {
    return { ok: false, error: `${approved.rma.rmaNumber ?? "RMA"} is approved but the credit memo failed (${issued && !issued.ok ? issued.reason : "not found"}) — finish it on the Returns page` };
  }
  const doc = issued.rma.creditMemoDocNumber ?? issued.rma.rmaNumber ?? "";
  if (!a.emailCustomer) return { ok: true, note: `credit memo ${doc} created (not emailed)` };

  // Email: same as the customer page's "Send credit memo" — set the CM's
  // BillEmail lists, then QuickBooks sends it. Failure here is partial
  // success (the credit exists); never turn it into a failure.
  try {
    const r = await invoiceRecipients(c);
    const cm = issued.rma.qboCreditMemoId ? await qb.getCreditMemoById(issued.rma.qboCreditMemoId) : null;
    if (!cm || r.to.length === 0) throw new Error(cm ? "no invoice email on file" : "credit memo not found in QuickBooks");
    await qb.updateCreditMemo({
      Id: cm.Id,
      SyncToken: cm.SyncToken,
      sparse: true,
      BillEmail: { Address: r.to.join(", ") },
      BillEmailCc: r.cc.length ? { Address: r.cc.join(", ") } : null,
      BillEmailBcc: r.bcc.length ? { Address: r.bcc.join(", ") } : null,
    });
    await qb.sendCreditMemoEmail(cm.Id);
    const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, ctx.userId)).limit(1);
    await db.insert(activities).values({
      id: nanoid(),
      customerId: c.id,
      userId: ctx.userId,
      kind: "qbo_credit_memo",
      source: "user_action",
      occurredAt: new Date(),
      subject: `Credit memo ${doc} sent`,
      body: [`TO: ${r.to.join(", ")}`, r.cc.length ? `CC: ${r.cc.join(", ")}` : null, `via Feldart AI (${u?.email ?? "?"})`].filter(Boolean).join("\n"),
    });
    return { ok: true, note: `credit memo ${doc} created and emailed to ${r.to.join(", ")}` };
  } catch (err) {
    log.error({ err, rmaId: rma.id }, "chat credit memo: created but email failed");
    return { ok: true, note: `credit memo ${doc} created, but the email failed (${err instanceof Error ? err.message : String(err)}) — send it from the customer page` };
  }
}
