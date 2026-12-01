// Feldart AI read tool: the morning money brief (operator 2026-12-01, idea
// #5). One answer to "what happened with money since yesterday, and what
// needs me?" — payments in, newly overdue invoices, orders held / released,
// promises due today, and finance's open decision signals. Read-only.

import { and, desc, eq, gte, gt, isNotNull, lte, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/index.js";
import { payments } from "../../db/schema/payments.js";
import { invoices } from "../../db/schema/invoices.js";
import { customers } from "../../db/schema/customers.js";
import { orders } from "../../db/schema/catalog.js";
import { ToolInputError, type ToolDef } from "./finance-tools.js";
import { isFinanceAdmin } from "./ops-finance-writes.js";

const TZ = "America/New_York";

function ymdIn(d: Date): string {
  return d.toLocaleDateString("en-CA", { timeZone: TZ });
}

/**
 * Start of the brief's window as YYYY-MM-DD (New York): the previous business
 * day, so Monday covers Fri–Sun and a normal morning covers yesterday.
 * PURE (exported for tests).
 */
export function briefWindowStart(now: Date): string {
  const today = ymdIn(now);
  const d = new Date(`${today}T12:00:00Z`);
  const dow = d.getUTCDay(); // 0 Sun … 6 Sat (of the New York date)
  const back = dow === 1 ? 3 : dow === 0 ? 2 : 1;
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
}

const money = (n: number) => Math.round(n * 100) / 100;

/** The UTC instant of 00:00 New York on a YYYY-MM-DD date (EST or EDT). PURE. */
export function newYorkMidnight(ymd: string): Date {
  const noonUtc = new Date(`${ymd}T12:00:00Z`);
  // New York's offset that day: format noon UTC in NY and read the hour.
  const nyHour = Number(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(noonUtc));
  const offsetHours = 12 - nyHour; // 5 in EST, 4 in EDT
  return new Date(`${ymd}T${String(offsetHours).padStart(2, "0")}:00:00Z`);
}

export const MONEY_BRIEF_TOOL: ToolDef = {
  name: "money_brief",
  ops: true,
  description:
    "The morning money brief: since the last business day (Monday covers the weekend) — payments received (who, how much, method), invoices that newly went overdue, orders put on hold or released, promises to pay due today, and finance's open decisions (chase-no-reply, missed promises, slipping payers, big overdue orders…). Use for \"what happened overnight / this morning?\", \"morning brief\", \"anything I need to deal with?\". Combine with the inbox's waiting_on_me for a full start-of-day brief.",
  input_schema: {
    type: "object",
    properties: { since: { type: "string", description: "Optional start date YYYY-MM-DD (default: the last business day)." } },
    additionalProperties: false,
  },
  async run(input, ctx) {
    const p = z.object({ since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).safeParse(input ?? {});
    if (!p.success) throw new ToolInputError("since must be YYYY-MM-DD");
    // Everyone's payments + overdue: the same audience as the Home money
    // panel — finance admins only (review).
    if (!isFinanceAdmin(ctx.actorEmail)) throw new ToolInputError("The money brief is for finance admins (Josh and Shaya).");
    const now = ctx.now ?? new Date();
    const since = p.data.since ?? briefWindowStart(now);
    const today = ymdIn(now);
    const sinceDate = new Date(`${since}T00:00:00Z`);
    const sinceInstant = newYorkMidnight(since);

    const [paid, newlyOverdue, held, released, promisesToday] = await Promise.all([
      db
        .select({ customer: customers.displayName, total: payments.total, date: payments.txnDate, method: payments.paymentMethod })
        .from(payments)
        .innerJoin(customers, eq(customers.id, payments.customerId))
        // Dated in the window OR entered in QuickBooks since then (a cheque
        // recorded today but dated last week still counts).
        .where(or(gte(payments.txnDate, sinceDate), gte(payments.createdAt, sinceInstant)))
        .orderBy(desc(payments.total))
        .limit(100),
      db
        .select({ customer: customers.displayName, doc: invoices.docNumber, balance: invoices.balance, due: invoices.dueDate, book: invoices.origin })
        .from(invoices)
        .innerJoin(customers, eq(customers.id, invoices.customerId))
        .where(
          and(
            gt(invoices.balance, "0"),
            ne(invoices.status, "void"),
            gte(invoices.dueDate, sinceDate),
            sql`${invoices.dueDate} < ${today}`,
          ),
        )
        .orderBy(desc(invoices.balance))
        .limit(50),
      db
        .select({ n: orders.orderNumber, customer: customers.displayName, reason: orders.holdReason, note: orders.holdNote })
        .from(orders)
        .leftJoin(customers, eq(customers.id, orders.customerId))
        .where(and(eq(orders.holdState, "on_hold"), gte(orders.holdStartedAt, sinceInstant)))
        .limit(50),
      db
        .select({ n: orders.orderNumber, customer: customers.displayName })
        .from(orders)
        .leftJoin(customers, eq(customers.id, orders.customerId))
        .where(and(eq(orders.holdState, "released"), isNotNull(orders.holdReleasedAt), gte(orders.holdReleasedAt, sinceInstant)))
        .limit(50),
      db
        .select({ customer: customers.displayName, payBy: customers.promisedPayBy, note: customers.promiseNote, overdue: customers.overdueBalance })
        .from(customers)
        .where(and(isNotNull(customers.promisedPayBy), lte(customers.promisedPayBy, today), gte(customers.promisedPayBy, since)))
        .limit(50),
    ]);

    let decisions: Array<{ kind: string; severity: string; title: string }> = [];
    let decisionsError: string | null = null;
    try {
      const { loadFinanceSignals } = await import("../hub-signals/finance-signals.js");
      const s = await loadFinanceSignals({ now, baseUrl: ctx.baseUrl });
      decisions = s.signals
        .sort((a, b) => (a.severity === b.severity ? b.amount.value - a.amount.value : a.severity === "high" ? -1 : b.severity === "high" ? 1 : 0))
        .slice(0, 12)
        .map((x) => ({ kind: x.kind, severity: x.severity, title: x.title }));
    } catch (err) {
      decisionsError = err instanceof Error ? err.message : "signals unavailable";
    }

    const paidTotal = money(paid.reduce((s, r) => s + Number(r.total), 0));
    const overdueTotal = money(newlyOverdue.reduce((s, r) => s + Number(r.balance), 0));
    return {
      window: { since, today, note: "Dates are New York; payments are by QuickBooks payment date (synced every 30 min)." },
      paymentsIn: { count: paid.length, total: paidTotal, top: paid.slice(0, 10).map((r) => ({ customer: r.customer, amount: Number(r.total), method: r.method, date: r.date })) },
      newlyOverdue: {
        count: newlyOverdue.length,
        total: overdueTotal,
        top: newlyOverdue.slice(0, 10).map((r) => ({ customer: r.customer, invoice: r.doc, balance: Number(r.balance), due: r.due, book: r.book === "tj" ? "Torah Judaica" : "Feldart" })),
      },
      ordersHeld: held.map((r) => ({ order: r.n, customer: r.customer, reason: r.reason, note: r.note })),
      ordersReleased: released.map((r) => ({ order: r.n, customer: r.customer })),
      promisesDue: promisesToday.map((r) => ({ customer: r.customer, payBy: r.payBy, note: r.note, stillOverdue: Number(r.overdue ?? 0) })),
      decisions,
      ...(decisionsError ? { decisionsError } : {}),
    };
  },
};
