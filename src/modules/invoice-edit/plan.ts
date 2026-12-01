// Feldart AI: edit a QuickBooks invoice from chat (operator 2026-12-01).
// PURE planner: live QBO invoice + requested changes (+ items already
// resolved for added lines) → the QBO sparse-update payload and the
// before → after rows for the Confirm card. No I/O, so the proposal preview
// and the executor run the exact same plan.
//
// Rules (operator):
//   - edits: line qty / unit price / description, remove lines, add lines;
//     invoice date, due date, terms; customer memo; tracking / ship date /
//     ship via; existing custom fields (e.g. P.O.); billing To / Cc email.
//   - NEVER void. Paid or part-paid invoices are refused (changing the total
//     would break the payment). Already-emailed invoices get a warning.
//
// QBO sparse-update gotchas (see b2b-invoicing/sender.ts): an included Line
// array REPLACES all lines, so the full list is always sent; the
// SubTotalLineDetail row is dropped (QBO regenerates it); added lines carry
// an explicit ItemRef (never let QBO fall back to "Services") and default to
// TaxCodeRef NON like every Feldart invoice line; a terms change does not
// recompute DueDate, so a due date must be set explicitly.

import type { QboInvoice, QboInvoiceLine } from "../../integrations/qb/types.js";

export type LineEdit = {
  lineId: string;
  qty?: number;
  unitPrice?: number;
  description?: string;
  remove?: boolean;
};

export type AddLine = {
  sku: string;
  qty: number;
  unitPrice: number;
  description?: string;
};

export type InvoiceEditRequest = {
  lineEdits?: LineEdit[];
  addLines?: AddLine[];
  txnDate?: string;
  dueDate?: string;
  terms?: { id: string; name: string };
  customerMemo?: string;
  trackingNum?: string;
  shipDate?: string;
  shipVia?: string;
  customFields?: Array<{ name: string; value: string }>;
  billEmail?: string;
  billEmailCc?: string;
};

export type ResolvedItem = { itemId: string; name: string };

export type PlanRow = { field: string; value: string };

export type InvoiceEditPlan =
  | { ok: false; error: string }
  | {
      ok: true;
      payload: Record<string, unknown>;
      rows: PlanRow[];
      warnings: string[];
      subtotalBefore: number;
      subtotalAfter: number;
    };

const money = (n: number) => `$${n.toFixed(2)}`;
const round2 = (n: number) => Math.round(n * 100) / 100;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isGoodsLine(l: QboInvoiceLine): boolean {
  return l.DetailType === "SalesItemLineDetail";
}

function lineLabel(l: QboInvoiceLine): string {
  const d = l.SalesItemLineDetail;
  const name = (l.Description ?? d?.ItemRef?.name ?? "item").replace(/\s+/g, " ").trim().slice(0, 60);
  return `${name} — ${d?.Qty ?? 1} × ${money(d?.UnitPrice ?? l.Amount ?? 0)}`;
}

/** Paid / part-paid / void → refused (operator rule). */
export function editBlockReason(inv: Pick<QboInvoice, "TotalAmt" | "Balance" | "PrivateNote">, localStatus?: string | null): string | null {
  if (localStatus === "void") return "That invoice is void — it can't be edited.";
  const total = Number(inv.TotalAmt ?? 0);
  const balance = Number(inv.Balance ?? 0);
  if (total > 0 && balance <= 0) return "That invoice is fully paid — editing it would break the payment. Use a credit memo instead.";
  if (balance < total - 0.005) {
    return `That invoice is part-paid (${money(total - balance)} received of ${money(total)}) — editing it would break the payment. Use a credit memo instead.`;
  }
  return null;
}

export function planInvoiceEdit(
  inv: QboInvoice,
  req: InvoiceEditRequest,
  resolvedAdds: ResolvedItem[] = [],
  localStatus?: string | null,
): InvoiceEditPlan {
  const blocked = editBlockReason(inv, localStatus);
  if (blocked) return { ok: false, error: blocked };
  if (!inv.SyncToken) return { ok: false, error: "QuickBooks didn't return a version for this invoice — try again." };

  const rows: PlanRow[] = [];
  const warnings: string[] = [];
  const lines = inv.Line ?? [];
  const goods = lines.filter(isGoodsLine);
  const byId = new Map(goods.map((l) => [String(l.Id), l]));

  // ---- lines ---------------------------------------------------------------
  const edits = req.lineEdits ?? [];
  for (const e of edits) {
    if (!byId.has(String(e.lineId))) {
      return { ok: false, error: `Line ${e.lineId} isn't on this invoice — use the line ids from the invoice's lines.` };
    }
    if (e.qty !== undefined && (!Number.isFinite(e.qty) || e.qty <= 0)) return { ok: false, error: "Quantity must be more than 0 (remove the line instead)." };
    if (e.unitPrice !== undefined && (!Number.isFinite(e.unitPrice) || e.unitPrice < 0)) return { ok: false, error: "Unit price can't be negative." };
  }
  const adds = req.addLines ?? [];
  if (adds.length !== resolvedAdds.length) return { ok: false, error: "Every added line needs its QuickBooks item." };
  for (const a of adds) {
    if (!Number.isFinite(a.qty) || a.qty <= 0) return { ok: false, error: `Added line ${a.sku}: quantity must be more than 0.` };
    if (!Number.isFinite(a.unitPrice) || a.unitPrice < 0) return { ok: false, error: `Added line ${a.sku}: unit price can't be negative.` };
  }
  const editById = new Map(edits.map((e) => [String(e.lineId), e]));

  const newLines: QboInvoiceLine[] = [];
  for (const l of lines) {
    if (l.DetailType === "SubTotalLineDetail") continue; // QBO regenerates it
    if (!isGoodsLine(l)) {
      newLines.push(l); // discount lines etc. — kept as-is
      continue;
    }
    const e = editById.get(String(l.Id));
    if (!e) {
      newLines.push(l);
      continue;
    }
    if (e.remove) {
      rows.push({ field: `Remove line ${l.Id}`, value: lineLabel(l) });
      continue;
    }
    const d = l.SalesItemLineDetail ?? {};
    const qty = e.qty ?? d.Qty ?? 1;
    const price = e.unitPrice ?? d.UnitPrice ?? l.Amount ?? 0;
    const next: QboInvoiceLine = {
      ...l,
      Description: e.description ?? l.Description,
      Amount: round2(qty * price),
      SalesItemLineDetail: { ...d, Qty: qty, UnitPrice: price },
    };
    if (lineLabel(next) !== lineLabel(l)) rows.push({ field: `Line ${l.Id}`, value: `${lineLabel(l)}  →  ${lineLabel(next)}` });
    newLines.push(next);
  }
  // Added lines take the invoice's own tax treatment (its first goods line's
  // TaxCodeRef), so a taxable invoice doesn't get an untaxed line; NON only
  // when there's nothing to copy (Feldart's B2B default).
  const taxCode = goods.find((l) => l.SalesItemLineDetail?.TaxCodeRef?.value)?.SalesItemLineDetail?.TaxCodeRef?.value ?? "NON";
  adds.forEach((a, i) => {
    const item = resolvedAdds[i]!;
    const line: QboInvoiceLine = {
      DetailType: "SalesItemLineDetail",
      Amount: round2(a.qty * a.unitPrice),
      Description: a.description?.trim() || a.sku,
      SalesItemLineDetail: { ItemRef: { value: item.itemId, name: item.name }, Qty: a.qty, UnitPrice: a.unitPrice, TaxCodeRef: { value: taxCode } },
    };
    rows.push({ field: "Add line", value: `${lineLabel(line)} (QuickBooks item: ${item.name})` });
    newLines.push(line);
  });
  const linesChanged = edits.length > 0 || adds.length > 0;
  if (linesChanged && newLines.filter(isGoodsLine).length === 0) {
    return { ok: false, error: "That would leave the invoice with no lines — void it on the invoice page instead (voids can't be done from chat)." };
  }

  const sum = (ls: QboInvoiceLine[]) => round2(ls.filter(isGoodsLine).reduce((s, l) => s + Number(l.Amount ?? 0), 0));
  const subtotalBefore = sum(lines);
  const subtotalAfter = sum(newLines);

  // ---- header fields -------------------------------------------------------
  const payload: Record<string, unknown> = { Id: inv.Id, SyncToken: inv.SyncToken, sparse: true };
  if (linesChanged) payload.Line = newLines;

  const setDate = (key: "TxnDate" | "DueDate" | "ShipDate", label: string, v: string | undefined, before: string | undefined) => {
    if (v === undefined) return null;
    if (!DATE_RE.test(v)) return `${label} must be YYYY-MM-DD.`;
    payload[key] = v;
    rows.push({ field: label, value: `${before ?? "(none)"}  →  ${v}` });
    return null;
  };
  const invAny = inv as QboInvoice & { ShipDate?: string; TrackingNum?: string; ShipMethodRef?: { value?: string; name?: string }; SalesTermRef?: { value?: string; name?: string } };
  for (const err of [
    setDate("TxnDate", "Invoice date", req.txnDate, inv.TxnDate),
    setDate("DueDate", "Due date", req.dueDate, inv.DueDate),
    setDate("ShipDate", "Ship date", req.shipDate, invAny.ShipDate),
  ]) {
    if (err) return { ok: false, error: err };
  }
  const due = req.dueDate ?? inv.DueDate;
  const txn = req.txnDate ?? inv.TxnDate;
  if (due && txn && due < txn) return { ok: false, error: "The due date can't be before the invoice date." };

  if (req.terms) {
    payload.SalesTermRef = { value: req.terms.id, name: req.terms.name };
    rows.push({ field: "Terms", value: `${invAny.SalesTermRef?.name ?? "(none)"}  →  ${req.terms.name}` });
    if (req.dueDate === undefined) warnings.push("Changing terms doesn't move the due date in QuickBooks — give a new due date too if it should change.");
  }
  if (req.customerMemo !== undefined) {
    payload.CustomerMemo = { value: req.customerMemo };
    rows.push({ field: "Message on invoice", value: `${inv.CustomerMemo?.value || "(none)"}  →  ${req.customerMemo || "(cleared)"}` });
  }
  if (req.trackingNum !== undefined) {
    payload.TrackingNum = req.trackingNum;
    rows.push({ field: "Tracking", value: `${invAny.TrackingNum || "(none)"}  →  ${req.trackingNum || "(cleared)"}` });
  }
  if (req.shipVia !== undefined) {
    // ShipMethod entity isn't enabled on Feldart's realm: free text in both.
    payload.ShipMethodRef = { value: req.shipVia, name: req.shipVia };
    rows.push({ field: "Ship via", value: `${invAny.ShipMethodRef?.name || "(none)"}  →  ${req.shipVia}` });
  }
  if (req.customFields?.length) {
    const existing = inv.CustomField ?? [];
    const out = existing.map((f) => ({ ...f }));
    for (const cf of req.customFields) {
      const f = out.find((x) => (x.Name ?? "").trim().toLowerCase() === cf.name.trim().toLowerCase());
      if (!f) {
        const names = existing.map((x) => x.Name).filter(Boolean).join(", ") || "none";
        return { ok: false, error: `This invoice has no "${cf.name}" field (it has: ${names}).` };
      }
      rows.push({ field: f.Name ?? cf.name, value: `${f.StringValue || "(none)"}  →  ${cf.value || "(cleared)"}` });
      f.StringValue = cf.value;
    }
    payload.CustomField = out.map((f) => ({ DefinitionId: f.DefinitionId, Name: f.Name, Type: "StringType", StringValue: f.StringValue ?? "" }));
  }
  if (req.billEmail !== undefined) {
    payload.BillEmail = { Address: req.billEmail };
    rows.push({ field: "Invoice email To", value: `${inv.BillEmail?.Address || "(none)"}  →  ${req.billEmail || "(cleared)"}` });
  }
  if (req.billEmailCc !== undefined) {
    payload.BillEmailCc = { Address: req.billEmailCc };
    rows.push({ field: "Invoice email Cc", value: `${inv.BillEmailCc?.Address || "(none)"}  →  ${req.billEmailCc || "(cleared)"}` });
  }

  if (rows.length === 0) return { ok: false, error: "Nothing to change — say what to edit on the invoice." };

  if (linesChanged) {
    rows.push({ field: "Subtotal", value: `${money(subtotalBefore)}  →  ${money(subtotalAfter)} (QuickBooks recalculates any tax)` });
  }
  if ((inv.EmailStatus ?? "") === "EmailSent") {
    warnings.push("The customer has already been emailed this invoice — they'll still have the old version unless you resend it.");
  }
  return { ok: true, payload, rows, warnings, subtotalBefore, subtotalAfter };
}
