// Invoice status per split shipment, for the hub's "Split orders" home card
// (alice2, 2026-12-14). The hub joins this on `ref` with the engine's
// split-orders feed: open / held / about to ship / shipped-not-invoiced /
// invoiced / paid.
//
//   GET /split-shipments?refs=SHOP110386-1,SHOP110391-1   (≤ 100 refs)
//     → {byRef:{"SHOP110386-1":{invoice:null|{number,status,total,balance,link}}}}
//
// Hub service token for a finance staff email (ALLOWED_EMAILS); 403 otherwise.
// Refs that aren't numeric "-N" splits (e.g. Faire "SHOP#KUUPRPHC2J-1") come
// back with invoice:null. Plain read of the invoices mirror.

import type { FastifyPluginAsync } from "fastify";
import { inArray } from "drizzle-orm";
import { db } from "../../db/index.js";
import { invoices } from "../../db/schema/invoices.js";
import { env } from "../../lib/env.js";
import { isEmailAllowed } from "../lib/hub-handoff.js";
import { requireHubService } from "../lib/hub-service-auth.js";
import { parseSplitRef } from "../../modules/b2b-invoicing/split-shipment.js";

const MAX_REFS = 100;

export type SplitInvoiceStatus = "draft" | "sent" | "open" | "paid" | "overdue" | "void";

export const splitShipmentsRoute: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { refs?: string } }>("/split-shipments", async (req, reply) => {
    const claims = requireHubService(req, reply);
    if (!claims) return reply;
    reply.header("cache-control", "no-store");
    if (!isEmailAllowed(claims.email, env.ALLOWED_EMAILS)) {
      return reply.code(403).send({ error: "Finance staff only." });
    }
    const refs = [
      ...new Set(
        (req.query.refs ?? "")
          .split(",")
          .map((r) => r.trim())
          .filter((r) => r.length > 0 && r.length <= 64),
      ),
    ];
    if (refs.length > MAX_REFS) {
      return reply.code(400).send({ error: `at most ${MAX_REFS} refs` });
    }

    const docByRef = new Map<string, string>();
    for (const ref of refs) {
      const split = parseSplitRef(ref);
      if (split) docByRef.set(ref, split.docNumber);
    }
    const docs = [...new Set(docByRef.values())];
    const rows =
      docs.length > 0
        ? await db
            .select({
              id: invoices.id,
              docNumber: invoices.docNumber,
              status: invoices.status,
              total: invoices.total,
              balance: invoices.balance,
              customerId: invoices.customerId,
            })
            .from(invoices)
            .where(inArray(invoices.docNumber, docs))
        : [];
    // Prefer a live invoice over a voided one with the same number.
    const byDoc = new Map<string, (typeof rows)[number]>();
    for (const r of rows) {
      if (!r.docNumber) continue;
      const prev = byDoc.get(r.docNumber);
      if (!prev || prev.status === "void") byDoc.set(r.docNumber, r);
    }

    const base = env.PUBLIC_URL.replace(/\/$/, "");
    const byRef: Record<
      string,
      { invoice: null | { number: string; status: SplitInvoiceStatus; total: number; balance: number; link: string } }
    > = {};
    for (const ref of refs) {
      const doc = docByRef.get(ref);
      const row = doc ? byDoc.get(doc) : undefined;
      if (!row || !row.docNumber) {
        byRef[ref] = { invoice: null };
        continue;
      }
      const balance = Number(row.balance);
      // Mirror statuses: draft|sent|partial|paid|void|overdue → hub's set.
      const status: SplitInvoiceStatus =
        row.status === "partial" ? "open" : ((row.status ?? "open") as SplitInvoiceStatus);
      byRef[ref] = {
        invoice: {
          number: row.docNumber,
          status,
          total: Number(row.total),
          balance,
          link: row.customerId ? `${base}/customers/${row.customerId}?tab=invoices` : `${base}/invoicing`,
        },
      };
    }
    return reply.send({ byRef });
  });
};

export default splitShipmentsRoute;
