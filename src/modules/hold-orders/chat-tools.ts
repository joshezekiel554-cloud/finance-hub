// Feldart AI ↔ Hold Orders (operator 2026-12-01, idea #1): read the hold
// board and PROPOSE hold / release / pause-chasing / customer-rule changes from
// chat. Writes go through the same Confirm card + executor queue as the other
// finance chat writes, and call the SAME Hold Orders actions the app uses
// (claim-then-send, audit, inbox resolve hook) — nothing new about what a
// hold does, only a new way to ask for one.

import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/index.js";
import { orders } from "../../db/schema/catalog.js";
import { customers } from "../../db/schema/customers.js";
import { users } from "../../db/schema/auth.js";
import { HOLD_RULE_PRESETS, describeRule, resolveHoldRule } from "./presets.js";
import { termsLine } from "./terms.js";
import { loadHoldsConfig } from "./settings-store.js";
import { getRule, upsertRule, previewRule } from "./rules-store.js";
import { holdOrder, releaseOrder, pauseOrder, type ActionResult } from "./actions.js";
import { endOfDayNewYork } from "./dates.js";

export type PreviewRow = { field: string; value: string };

const ORDER_NO = z.string().trim().min(1).max(32).transform((s) => s.replace(/^#/, ""));
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");

export const HoldOrderArgs = z
  .object({
    orderNumber: ORDER_NO,
    reason: z.enum(["manual", "overdue_non_communicating"]).default("manual"),
    note: z.string().trim().max(500).optional(),
    emailWarehouse: z.boolean().default(true),
    startCustomerChase: z.boolean().default(false),
  })
  .strict();
export const ReleaseOrderArgs = z
  .object({
    orderNumber: ORDER_NO,
    emailWarehouse: z.boolean().default(true),
    note: z.string().trim().max(500).optional(),
    paidOutsideQbo: z
      .object({ method: z.enum(["cheque", "stripe", "bank", "other"]), note: z.string().trim().min(1).max(500) })
      .optional(),
  })
  .strict();
export const PauseChaseArgs = z
  .object({ orderNumber: ORDER_NO, until: DATE.nullable(), note: z.string().trim().max(300).optional() })
  .strict();
export const SetHoldRuleArgs = z
  .object({
    customerId: z.string().min(1).max(24),
    preset: z.enum(HOLD_RULE_PRESETS),
    graceDays: z.number().int().min(0).max(365).optional(),
    minOverdue: z.number().min(0).max(100000).optional(),
    emailWarehouse: z.boolean().default(true),
    chaseCustomer: z.boolean().default(false),
    autoReleaseOnPayment: z.boolean().default(true),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

async function orderByNumber(n: string) {
  const [o] = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      holdState: orders.holdState,
      holdReason: orders.holdReason,
      holdNote: orders.holdNote,
      total: orders.total,
      customer: customers.displayName,
      customerId: orders.customerId,
    })
    .from(orders)
    .leftJoin(customers, eq(customers.id, orders.customerId))
    .where(eq(orders.orderNumber, n))
    .limit(2);
  return o ?? null;
}

/** Refuses an ambiguous number (finance syncs one store today, but be safe). */
async function orderByNumberStrict(n: string) {
  const rows = await db.select({ id: orders.id }).from(orders).where(eq(orders.orderNumber, n)).limit(2);
  if (rows.length > 1) throw new Error(`Order number ${n} matches more than one order — say which store / customer.`);
  return orderByNumber(n);
}

const STATE_LABEL: Record<string, string> = { none: "not held", on_hold: "ON HOLD", released: "released", cancelled: "cancelled" };

/** Card rows; throws Error(message) for a refusal the model should read. */
export async function previewHoldChatTool(tool: string, raw: Record<string, unknown>): Promise<PreviewRow[]> {
  const rows: PreviewRow[] = [];
  const push = (field: string, value: string | null | undefined) => {
    if (value) rows.push({ field, value });
  };
  if (tool === "set_hold_rule") {
    const a = SetHoldRuleArgs.parse(raw);
    const config = await loadHoldsConfig();
    const resolved = resolveHoldRule(
      { preset: a.preset, graceDays: a.graceDays ?? null, minOverdue: a.minOverdue ?? null, autoStartLadder: a.chaseCustomer, autoReleaseOnPayment: a.autoReleaseOnPayment, notifyWarehouse: a.emailWarehouse, note: a.note ?? null },
      config.presets,
      config.defaultMinOverdue,
    );
    if (!resolved.ok) throw new Error(resolved.error);
    const [c] = await db.select({ name: customers.displayName, terms: customers.paymentTerms }).from(customers).where(eq(customers.id, a.customerId)).limit(1);
    if (!c) throw new Error(`customerId "${a.customerId}" does not exist — look it up with find_customer.`);
    const current = await getRule(a.customerId, config.presets);
    push("Customer", c.name);
    push("Rule now", current ? describeRule(current) : "none (standard checks)");
    push("Change to", describeRule(resolved.rule));
    push("Terms", termsLine(c.terms, resolved.rule).text);
    push("When it holds", [a.emailWarehouse ? "emails the warehouse" : "warehouse not emailed", a.chaseCustomer ? "chases the customer" : "no customer emails", a.autoReleaseOnPayment ? "releases itself once paid" : "manual release only"].join(" · "));
    const p = await previewRule(a.customerId, resolved.rule, new Date(), config.ruleOrderLookbackDays);
    push("Today", p.orders.length ? `would hold ${p.orders.length} order(s): ${p.orders.map((o) => o.orderNumber).join(", ")}` : "would hold no orders today");
    push("Note", a.note);
    return rows;
  }

  const n = (raw.orderNumber ? String(raw.orderNumber) : "").replace(/^#/, "");
  const o = await orderByNumberStrict(n);
  if (!o) throw new Error(`No order ${n} in finance — check the number (finance syncs Shopify orders every 15 min).`);
  push("Order", `${o.orderNumber} — ${o.customer ?? "?"} — $${o.total ?? "?"}`);
  push("Now", `${STATE_LABEL[o.holdState ?? "none"] ?? o.holdState}${o.holdReason ? ` (${o.holdReason.replace(/_/g, " ")})` : ""}`);
  if (tool === "hold_order") {
    const a = HoldOrderArgs.parse(raw);
    if (o.holdState === "on_hold") throw new Error(`Order ${o.orderNumber} is already on hold.`);
    if (o.holdState === "cancelled") throw new Error(`Order ${o.orderNumber} is cancelled.`);
    push("Change", `Put on hold — ${a.reason === "manual" ? "manual hold" : "overdue balance"}`);
    push("Emails", [a.emailWarehouse ? "⚠ HOLD alert to the warehouse" : "nobody (recorded only)", a.startCustomerChase ? "customer hold notice + chase emails" : null].filter(Boolean).join(" · "));
    push("Note", a.note);
  } else if (tool === "release_order") {
    const a = ReleaseOrderArgs.parse(raw);
    if (o.holdState !== "on_hold") throw new Error(`Order ${o.orderNumber} isn't on hold (it's ${STATE_LABEL[o.holdState ?? "none"]}).`);
    push("Change", "Release the hold");
    push("Paid outside QuickBooks", a.paidOutsideQbo ? `${a.paidOutsideQbo.method}: ${a.paidOutsideQbo.note}` : null);
    push("Emails", a.emailWarehouse ? "✅ good-to-send to the warehouse" : "nobody (recorded only)");
    push("Note", a.note);
  } else if (tool === "pause_hold_chase") {
    const a = PauseChaseArgs.parse(raw);
    if (o.holdState !== "on_hold") throw new Error(`Order ${o.orderNumber} isn't on hold — nothing to pause.`);
    if (a.until) {
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
      if (a.until <= today) throw new Error(`Pause date ${a.until} isn't in the future — give a date after today (${today}), or null to resume.`);
    }
    push("Change", a.until ? `Pause the customer chase emails until ${a.until} (the order stays held)` : "Resume the customer chase emails");
    push("Note", a.note);
  }
  return rows;
}

async function actorFor(userId: string) {
  const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
  return { userId, email: u?.email ?? null };
}

function result(r: ActionResult): { ok: true; note?: string } | { ok: false; error: string } {
  if (!r.ok) return { ok: false, error: r.reason.replace(/_/g, " ") };
  return r.emailed.length ? { ok: true, note: `emailed ${r.emailed.map((e) => e.to).join(", ")}` } : { ok: true };
}

export async function executeHoldChatTool(
  tool: string,
  raw: unknown,
  ctx: { userId: string },
): Promise<{ ok: true; note?: string } | { ok: false; error: string }> {
  const actor = await actorFor(ctx.userId);
  if (tool === "set_hold_rule") {
    const a = SetHoldRuleArgs.parse(raw);
    const config = await loadHoldsConfig();
    const resolved = resolveHoldRule(
      { preset: a.preset, graceDays: a.graceDays ?? null, minOverdue: a.minOverdue ?? null, autoStartLadder: a.chaseCustomer, autoReleaseOnPayment: a.autoReleaseOnPayment, notifyWarehouse: a.emailWarehouse, note: a.note ?? null },
      config.presets,
      config.defaultMinOverdue,
    );
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const r = await upsertRule({ customerId: a.customerId, rule: resolved.rule, userId: ctx.userId, actorEmail: actor.email, via: "feldart-ai" });
    return r.ok ? { ok: true, note: "applies on the next orders sync" } : { ok: false, error: r.reason };
  }
  const n = String((raw as { orderNumber?: unknown }).orderNumber ?? "").replace(/^#/, "");
  const o = await orderByNumber(n);
  if (!o) return { ok: false, error: `order ${n} not found` };
  if (tool === "hold_order") {
    const a = HoldOrderArgs.parse(raw);
    return result(
      await holdOrder(o.id, actor, {
        reason: a.reason,
        note: a.note ?? null,
        startLadder: a.startCustomerChase,
        mode: a.emailWarehouse ? "notify" : "record_only",
      }),
    );
  }
  if (tool === "release_order") {
    const a = ReleaseOrderArgs.parse(raw);
    return result(
      await releaseOrder(o.id, actor, {
        mode: a.emailWarehouse ? "notify" : "record_only",
        note: a.note ?? null,
        paidOutsideQbo: a.paidOutsideQbo ?? null,
      }),
    );
  }
  if (tool === "pause_hold_chase") {
    const a = PauseChaseArgs.parse(raw);
    const until = a.until ? endOfDayNewYork(a.until) : null;
    if (a.until && !until) return { ok: false, error: "invalid date" };
    return result(await pauseOrder(o.id, actor, { until, note: a.note ?? null }));
  }
  return { ok: false, error: `unknown tool ${tool}` };
}
