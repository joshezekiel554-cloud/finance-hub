// Facts for finance.split-uninvoiced: split pre-order shipments (PO
// "SHOP110386-1") whose own invoice "110386-1" isn't in the invoices mirror.
// Plain DB reads (email_log + invoices + customers), no QBO/Shopify calls.

import { and, gte, inArray, like, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { emailLog } from "../../db/schema/crm.js";
import { customers } from "../../db/schema/customers.js";
import { invoices } from "../../db/schema/invoices.js";
import { dismissedShipments } from "../../db/schema/dismissed-shipments.js";
import { parseShipmentHtml } from "../b2b-invoicing/parser.js";
import { parseSplitRef } from "../b2b-invoicing/split-shipment.js";
import type { SplitUninvoicedFacts } from "./finance-signals.js";
import { env } from "../../lib/env.js";
import { mintAppToHubToken } from "../../lib/hub-token.js";
import { createLogger } from "../../lib/logger.js";

const log = createLogger({ component: "hub-signals.split" });

/** Engine split-orders feed row (only the fields finance reads). */
export type EngineSplitOrder = {
  ref: string;
  state: string;
  units?: number;
  items?: Array<{ sku: string; qty: number }>;
  shipDate?: string | null;
};

export type SplitOrdersFetcher = () => Promise<EngineSplitOrder[] | null>;

/** Shipped splits from the engine feed (null when SPLIT_ORDERS_URL is unset). */
export const fetchEngineSplitOrders: SplitOrdersFetcher = async () => {
  if (!env.SPLIT_ORDERS_URL || !env.HUB_SECRET_FINANCE) return null;
  const res = await fetch(env.SPLIT_ORDERS_URL, {
    headers: {
      authorization: `Bearer ${mintAppToHubToken({ secret: env.HUB_SECRET_FINANCE, ttlSeconds: 120 })}`,
      accept: "application/json",
    },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`split-orders HTTP ${res.status}`);
  const body = (await res.json()) as { orders?: EngineSplitOrder[] };
  return Array.isArray(body.orders) ? body.orders : [];
};

const SENDER = "notifications@secure-wms.com";
const SUBJECT = "requested transaction notification";
const LOOKBACK_DAYS = 180;

export async function loadSplitUninvoicedFacts(
  now: Date,
  fetchEngine: SplitOrdersFetcher = fetchEngineSplitOrders,
): Promise<SplitUninvoicedFacts[]> {
  // Backup trigger: the engine's Extensiv feed, so a lost ship email can't
  // hide a split. A failure here only drops the backup, never the signal.
  const engine = await fetchEngine().catch((err: unknown) => {
    log.warn({ err }, "split-orders feed unavailable — using ship emails only");
    return null;
  });
  const since = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000);
  const emails = await db
    .select({
      gmailMessageId: emailLog.gmailMessageId,
      bodyHtml: emailLog.bodyHtml,
      body: emailLog.body,
      emailDate: emailLog.emailDate,
    })
    .from(emailLog)
    .where(
      and(
        like(emailLog.fromAddress, `%${SENDER}%`),
        like(emailLog.subject, `%${SUBJECT}%`),
        gte(emailLog.emailDate, since),
        sql`${emailLog.body} REGEXP 'PO Number:[[:space:]]*SHOP[0-9]+-[0-9]+[[:space:]]*<'`,
      ),
    );
  const dismissed = new Set(
    emails.length === 0
      ? []
      : (
          await db
            .select({ gmailId: dismissedShipments.gmailId })
            .from(dismissedShipments)
            .where(inArray(dismissedShipments.gmailId, emails.map((e) => e.gmailMessageId)))
        ).map((r) => r.gmailId),
  );

  // One entry per split invoice number; a re-sent notification keeps the
  // earliest ship time.
  const byDoc = new Map<
    string,
    { parent: string; shippedAt: Date; units: number; skus: string[] }
  >();
  for (const e of emails) {
    if (dismissed.has(e.gmailMessageId)) continue;
    const shipment = parseShipmentHtml(e.bodyHtml ?? e.body ?? "").shipment;
    const split = parseSplitRef(shipment.poNumber);
    if (!split) continue;
    const items = shipment.lineItems
      .map((l) => ({ sku: l.sku, qty: Number(l.quantity) }))
      .filter((l) => l.qty > 0);
    if (items.length === 0) continue;
    const prev = byDoc.get(split.docNumber);
    if (prev && prev.shippedAt <= e.emailDate) continue;
    byDoc.set(split.docNumber, {
      parent: split.parentOrderNumber,
      shippedAt: e.emailDate,
      units: items.reduce((n, l) => n + l.qty, 0),
      skus: items.map((l) => l.sku),
    });
  }
  // Engine-only shipments (no ship email in finance). A split whose email was
  // dismissed is already handled, so a dismissed docNumber is skipped too.
  const dismissedDocs = new Set<string>();
  for (const e of emails) {
    if (!dismissed.has(e.gmailMessageId)) continue;
    const s = parseSplitRef(parseShipmentHtml(e.bodyHtml ?? e.body ?? "").shipment.poNumber);
    if (s) dismissedDocs.add(s.docNumber);
  }
  for (const o of engine ?? []) {
    if (o.state !== "shipped") continue;
    const split = parseSplitRef(o.ref);
    if (!split || byDoc.has(split.docNumber) || dismissedDocs.has(split.docNumber)) continue;
    const items = (o.items ?? []).filter((i) => i.qty > 0);
    const shippedAt = o.shipDate ? new Date(o.shipDate) : null;
    if (items.length === 0 || !shippedAt || !Number.isFinite(shippedAt.getTime())) continue;
    byDoc.set(split.docNumber, {
      parent: split.parentOrderNumber,
      shippedAt,
      units: items.reduce((n, i) => n + i.qty, 0),
      skus: items.map((i) => i.sku),
    });
  }
  if (byDoc.size === 0) return [];

  const docs = [...byDoc.keys()];
  const parents = [...new Set([...byDoc.values()].map((v) => v.parent))];
  const invRows = await db
    .select({
      docNumber: invoices.docNumber,
      customerId: invoices.customerId,
      status: invoices.status,
    })
    .from(invoices)
    .where(inArray(invoices.docNumber, [...docs, ...parents]));
  const billed = new Set(
    invRows.filter((r) => r.status !== "void").map((r) => r.docNumber ?? ""),
  );
  const parentCustomer = new Map<string, string>();
  for (const r of invRows) {
    if (r.docNumber && r.customerId && parents.includes(r.docNumber)) {
      parentCustomer.set(r.docNumber, r.customerId);
    }
  }
  const custIds = [...new Set(parentCustomer.values())];
  const names = new Map<string, string>();
  if (custIds.length > 0) {
    for (const c of await db
      .select({ id: customers.id, displayName: customers.displayName })
      .from(customers)
      .where(inArray(customers.id, custIds))) {
      names.set(c.id, c.displayName);
    }
  }

  const out: SplitUninvoicedFacts[] = [];
  for (const [docNumber, v] of byDoc) {
    if (billed.has(docNumber)) continue;
    const customerId = parentCustomer.get(v.parent);
    // No parent invoice → no customer to hang the signal on (e.g. a parent
    // that was never invoiced); Invoicing Today still lists the row.
    if (!customerId) continue;
    out.push({
      docNumber,
      parentDocNumber: v.parent,
      shippedAt: v.shippedAt,
      units: v.units,
      skus: v.skus,
      customerId,
      customerName: names.get(customerId) ?? "Customer",
    });
  }
  return out;
}
