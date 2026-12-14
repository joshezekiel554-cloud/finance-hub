// Split-shipment ("-N") invoicing.
//
// When pre-order items aren't in stock, the warehouse splits the Shopify order
// by hand: the parent ships as PO "SHOP110386", and the held items later ship
// as a separate Extensiv order with PO "SHOP110386-1" (then -2, …). The parent
// QBO invoice 110386 only billed what went out first (the pre-order lines were
// zeroed by the reconciler), so each split shipment needs its OWN invoice,
// numbered after the shipment ("110386-1") — the convention the books already
// use for hand-made split invoices (14078-1, 15468-1, …).
//
// Everything here is pure: the route resolves QBO / Shopify data and hands it
// in, so the pricing + payload rules are unit-testable without network.

import type { QboInvoice } from "../../integrations/qb/types.js";
import type { ShopifyOrder } from "../../integrations/shopify/types.js";

export type SplitRef = {
  // "110386" — the parent Shopify order number / parent QBO DocNumber.
  parentOrderNumber: string;
  // 1 for "-1", 2 for "-2", …
  suffix: number;
  // "110386-1" — the QBO DocNumber the split invoice gets.
  docNumber: string;
};

// "SHOP110386-1" → { parentOrderNumber: "110386", suffix: 1, docNumber: "110386-1" }.
// Null for a plain PO ("SHOP110386") and for non-numeric refs such as the
// Faire-style "SHOP#3QPDNK9XH4-1" (no QBO invoice exists for those parents).
export function parseSplitRef(poNumber: string | null | undefined): SplitRef | null {
  if (!poNumber) return null;
  const m = /^SHOP(\d+)-(\d{1,2})$/i.exec(poNumber.trim());
  if (!m) return null;
  const suffix = Number(m[2]);
  if (!Number.isInteger(suffix) || suffix < 1) return null;
  return {
    parentOrderNumber: m[1]!,
    suffix,
    docNumber: `${m[1]}-${suffix}`,
  };
}

// The QBO DocNumber a shipment row should be matched against: the split
// invoice's number for a "-N" shipment, the Shopify order number otherwise.
export function qbDocKeyForPo(
  poNumber: string | null | undefined,
  shopifyOrderNumber: string | null,
): string | null {
  return parseSplitRef(poNumber)?.docNumber ?? shopifyOrderNumber;
}

export type SplitLinePriceSource = "shopify_order" | "parent_invoice" | "missing";

export type SplitInvoiceLine = {
  sku: string;
  qty: number;
  // Per-unit price the customer pays. Null only when priceSource = "missing".
  unitPrice: number | null;
  priceSource: SplitLinePriceSource;
  // QBO Item to bill, when it could be read off the parent invoice's line for
  // the same SKU. Null → the route resolves it by SKU at create time.
  itemId: string | null;
  itemName: string | null;
  // Parent line's TaxCodeRef, so the split invoice is taxed like the parent.
  taxCode: string | null;
};

export type SplitInvoicePreview = {
  parentDocNumber: string;
  docNumber: string;
  lines: SplitInvoiceLine[];
  // Sum of priced lines only; meaningful when missingPrice is empty.
  total: number;
  missingPrice: string[];
};

function normSku(s: string | null | undefined): string | null {
  const t = (s ?? "").trim().toUpperCase();
  return t.length > 0 ? t : null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// Per-unit price the customer actually pays on a Shopify line:
// (list × qty − allocated line discount) ÷ qty. For B2B orders this is the
// wholesale price, and it matches what the Shopify→QBO sync bills.
export function shopifyNetUnitPrice(line: {
  price: string;
  quantity: number;
  total_discount?: string;
}): number | null {
  const list = Number(line.price);
  if (!Number.isFinite(list)) return null;
  const qty = line.quantity;
  const discount = Number(line.total_discount ?? "0");
  const net = qty > 0 ? (list * qty - (Number.isFinite(discount) ? discount : 0)) / qty : list;
  return round2(net);
}

type ParentLineInfo = {
  itemId: string | null;
  itemName: string | null;
  unitPrice: number;
  taxCode: string | null;
};

// The Shopify→QBO sync puts the SKU in Line.Description.
function indexParentLines(parent: QboInvoice | null): Map<string, ParentLineInfo> {
  const out = new Map<string, ParentLineInfo>();
  for (const line of parent?.Line ?? []) {
    if (line.DetailType !== "SalesItemLineDetail") continue;
    const key = normSku(line.Description);
    if (!key || out.has(key)) continue;
    const d = line.SalesItemLineDetail;
    out.set(key, {
      itemId: d?.ItemRef?.value ?? null,
      itemName: d?.ItemRef?.name ?? null,
      unitPrice: d?.UnitPrice ?? 0,
      taxCode: (d as { TaxCodeRef?: { value?: string } } | undefined)?.TaxCodeRef?.value ?? null,
    });
  }
  return out;
}

// Price every shipped SKU. Shopify parent order first (the authoritative
// per-customer wholesale price); the parent invoice's unit price is the
// fallback (it's 0 on the zeroed pre-order lines, so it only helps for SKUs
// that were partly billed on the first shipment). Zero-qty rows are dropped.
export function buildSplitInvoicePreview(input: {
  split: SplitRef;
  shipped: Array<{ sku: string; qty: number }>;
  shopifyOrder: Pick<ShopifyOrder, "line_items"> | null;
  parentInvoice: QboInvoice | null;
}): SplitInvoicePreview {
  const shopifyBySku = new Map<string, number>();
  for (const li of input.shopifyOrder?.line_items ?? []) {
    const key = normSku(li.sku);
    if (!key || shopifyBySku.has(key)) continue;
    const p = shopifyNetUnitPrice(li);
    if (p !== null && p > 0) shopifyBySku.set(key, p);
  }
  const parentBySku = indexParentLines(input.parentInvoice);

  // Collapse duplicate SKU rows (sum qty), keep first-seen order.
  const order: string[] = [];
  const qtyBySku = new Map<string, { sku: string; qty: number }>();
  for (const s of input.shipped) {
    const key = normSku(s.sku);
    if (!key || !(s.qty > 0)) continue;
    const prev = qtyBySku.get(key);
    if (prev) prev.qty += s.qty;
    else {
      qtyBySku.set(key, { sku: s.sku.trim(), qty: s.qty });
      order.push(key);
    }
  }

  const lines: SplitInvoiceLine[] = [];
  const missingPrice: string[] = [];
  let total = 0;
  for (const key of order) {
    const { sku, qty } = qtyBySku.get(key)!;
    const parent = parentBySku.get(key);
    let unitPrice: number | null = shopifyBySku.get(key) ?? null;
    let priceSource: SplitLinePriceSource = "shopify_order";
    if (unitPrice === null && parent && parent.unitPrice > 0) {
      unitPrice = round2(parent.unitPrice);
      priceSource = "parent_invoice";
    }
    if (unitPrice === null) {
      priceSource = "missing";
      missingPrice.push(sku);
    } else {
      total += unitPrice * qty;
    }
    lines.push({
      sku,
      qty,
      unitPrice,
      priceSource,
      itemId: parent?.itemId ?? null,
      itemName: parent?.itemName ?? null,
      taxCode: parent?.taxCode ?? null,
    });
  }
  return {
    parentDocNumber: input.split.parentOrderNumber,
    docNumber: input.split.docNumber,
    lines,
    total: round2(total),
    missingPrice,
  };
}

// Header fields carried from the parent invoice onto the split invoice.
// Read loosely: QboInvoice's TS type doesn't model all of them.
type ParentHeader = {
  CustomerRef: { value: string; name?: string };
  SalesTermRef?: { value: string; name?: string };
  CurrencyRef?: { value: string; name?: string };
  DepartmentRef?: { value: string; name?: string };
  ClassRef?: { value: string; name?: string };
  BillAddr?: Record<string, unknown>;
  ShipAddr?: Record<string, unknown>;
  BillEmail?: { Address?: string };
  BillEmailCc?: { Address?: string };
  BillEmailBcc?: { Address?: string };
  GlobalTaxCalculation?: string;
};

export type SplitCreateLine = {
  sku: string;
  qty: number;
  unitPrice: number;
  itemId: string;
  itemName: string | null;
  taxCode: string | null;
};

// QBO create payload for the split invoice. TxnDate = the split's ship date;
// DueDate is left to QBO, which derives it from SalesTermRef on create. The
// normal Invoicing Today send flow then stamps tracking/ship-via and emails it.
export function buildSplitInvoicePayload(input: {
  parent: QboInvoice;
  docNumber: string;
  txnDate: string | null;
  lines: SplitCreateLine[];
}): Record<string, unknown> {
  const p = input.parent as unknown as ParentHeader;
  const payload: Record<string, unknown> = {
    DocNumber: input.docNumber,
    CustomerRef: { value: p.CustomerRef.value, ...(p.CustomerRef.name ? { name: p.CustomerRef.name } : {}) },
    PrivateNote: `Split shipment of invoice ${input.parent.DocNumber ?? ""} — created by Finance Hub.`,
    Line: input.lines.map((l, i) => {
      const unit = round2(l.unitPrice);
      return {
        LineNum: i + 1,
        DetailType: "SalesItemLineDetail",
        // Sync convention: SKU lives in Description (the reconciler reads it).
        Description: l.sku,
        Amount: round2(unit * l.qty),
        SalesItemLineDetail: {
          ItemRef: { value: l.itemId, ...(l.itemName ? { name: l.itemName } : {}) },
          Qty: l.qty,
          UnitPrice: unit,
          TaxCodeRef: { value: l.taxCode ?? "NON" },
        },
      };
    }),
  };
  if (input.txnDate) payload.TxnDate = input.txnDate;
  if (p.SalesTermRef?.value) payload.SalesTermRef = { value: p.SalesTermRef.value };
  if (p.CurrencyRef?.value) payload.CurrencyRef = { value: p.CurrencyRef.value };
  if (p.DepartmentRef?.value) payload.DepartmentRef = { value: p.DepartmentRef.value };
  if (p.ClassRef?.value) payload.ClassRef = { value: p.ClassRef.value };
  if (p.BillAddr) payload.BillAddr = stripId(p.BillAddr);
  if (p.ShipAddr) payload.ShipAddr = stripId(p.ShipAddr);
  if (p.BillEmail?.Address) payload.BillEmail = { Address: p.BillEmail.Address };
  if (p.BillEmailCc?.Address) payload.BillEmailCc = { Address: p.BillEmailCc.Address };
  if (p.BillEmailBcc?.Address) payload.BillEmailBcc = { Address: p.BillEmailBcc.Address };
  if (p.GlobalTaxCalculation) payload.GlobalTaxCalculation = p.GlobalTaxCalculation;
  return payload;
}

// QBO address objects carry an Id tied to the parent record; a create must
// not reuse it.
function stripId(addr: Record<string, unknown>): Record<string, unknown> {
  const { Id: _id, ...rest } = addr;
  return rest;
}

