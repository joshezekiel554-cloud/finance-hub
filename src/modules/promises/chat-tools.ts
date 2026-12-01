// Feldart AI ↔ promise to pay (operator 2026-12-01, idea #2): "Gilda says
// she'll pay Friday" → a Confirm card → the same setPromise the hub panel's
// promise button uses (pauses chasing + held orders' chase emails until that
// day, timeline note, audit). Finance admins only, like the panel button.

import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/index.js";
import { customers } from "../../db/schema/customers.js";
import { orders } from "../../db/schema/catalog.js";
import { users } from "../../db/schema/auth.js";
import { promiseDateError } from "./promise-state.js";
import { PROMISE_NOTE_MAX, clearPromise, setPromise } from "./promises.js";

export type PreviewRow = { field: string; value: string };

export const SetPromiseArgs = z
  .object({
    customerId: z.string().min(1).max(24),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD"),
    note: z.string().trim().max(PROMISE_NOTE_MAX).optional(),
  })
  .strict();
export const ClearPromiseArgs = z.object({ customerId: z.string().min(1).max(24) }).strict();

function ymd(d: string | Date | null): string | null {
  if (!d) return null;
  return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
}

export async function previewPromiseChatTool(tool: string, raw: Record<string, unknown>): Promise<PreviewRow[]> {
  const customerId = String(raw.customerId ?? "");
  const [c] = await db
    .select({ name: customers.displayName, payBy: customers.promisedPayBy, note: customers.promiseNote, overdue: customers.overdueBalance })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  if (!c) throw new Error(`customerId "${customerId}" does not exist — look it up with find_customer.`);
  const held = await db
    .select({ n: orders.orderNumber })
    .from(orders)
    .where(and(eq(orders.customerId, customerId), eq(orders.holdState, "on_hold")));
  const rows: PreviewRow[] = [
    { field: "Customer", value: c.name },
    { field: "Overdue now", value: `$${Number(c.overdue ?? 0).toFixed(2)}` },
    { field: "Promise now", value: c.payBy ? `pay by ${ymd(c.payBy)}${c.note ? ` — ${c.note}` : ""}` : "(none)" },
  ];
  if (tool === "set_promise") {
    const a = SetPromiseArgs.parse(raw);
    const err = promiseDateError(a.date, new Date());
    if (err) throw new Error(err);
    rows.push({ field: "Set promise", value: `pay by ${a.date}${a.note ? ` — ${a.note}` : ""}` });
    rows.push({ field: "Also", value: `Chase emails to this customer pause until ${a.date}${held.length ? `, and the customer emails on held order(s) ${held.map((h) => h.n).join(", ")} pause too (the orders stay held)` : ""}. Noted on their timeline.` });
  } else {
    ClearPromiseArgs.parse(raw);
    if (!c.payBy) throw new Error(`${c.name} has no promise to clear.`);
    rows.push({ field: "Change", value: "Clear the promise — chasing resumes" });
  }
  return rows;
}

export async function executePromiseChatTool(
  tool: string,
  raw: unknown,
  ctx: { userId: string },
): Promise<{ ok: true; note?: string } | { ok: false; error: string }> {
  const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, ctx.userId)).limit(1);
  const actorEmail = u?.email ?? "feldart-ai";
  if (tool === "set_promise") {
    const a = SetPromiseArgs.parse(raw);
    const r = await setPromise({ customerId: a.customerId, date: a.date, note: a.note ?? null, actorEmail, source: "hub", userId: ctx.userId });
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  }
  const a = ClearPromiseArgs.parse(raw);
  const r = await clearPromise({ customerId: a.customerId, actorEmail, source: "hub", userId: ctx.userId });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}
