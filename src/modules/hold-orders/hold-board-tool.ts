// Feldart AI read tool: the Hold Orders board — what's held, being chased, at
// risk of a hold, shipped while held, or recently released — with the plain
// "why" for each order. Same data as holdorders.feldart.com.

import { z } from "zod";
import { ToolInputError, type ToolDef } from "../ai-tools/finance-tools.js";
import { loadHoldBoard } from "./board.js";

const TABS = ["held", "chasing", "at_risk", "shipped_while_held", "released"] as const;

export const HOLD_BOARD_TOOL: ToolDef = {
  name: "hold_board",
  ops: true,
  description:
    "Read the Hold Orders board: orders on hold, being chased, at risk of a hold, shipped while held, or recently released — each with why it's held, days held, chase stage, any promise to pay, and the customer's balance. Filter by tab, orderNumber or customer name. Use before hold_order / release_order, and to answer \"why is X held?\".",
  input_schema: {
    type: "object",
    properties: {
      tab: { type: "string", enum: [...TABS], description: "Default held." },
      orderNumber: { type: "string" },
      customer: { type: "string", description: "Part of the customer name." },
      limit: { type: "integer", minimum: 1, maximum: 50 },
    },
    additionalProperties: false,
  },
  async run(input) {
    const p = z
      .object({
        tab: z.enum(TABS).default("held"),
        orderNumber: z.string().trim().max(32).optional(),
        customer: z.string().trim().max(100).optional(),
        limit: z.number().int().min(1).max(50).default(20),
      })
      .safeParse(input ?? {});
    if (!p.success) throw new ToolInputError(p.error.issues[0]?.message ?? "invalid input");
    const board = await loadHoldBoard({ seeBalances: true, financeLinks: false });
    const wantNo = p.data.orderNumber?.replace(/^#/, "");
    const wantCust = p.data.customer?.toLowerCase();
    const rows = board.rows
      .filter((r) => (wantNo ? r.orderNumber.replace(/^#/, "") === wantNo : r.tabs.includes(p.data.tab)))
      .filter((r) => !wantCust || (r.customerName ?? "").toLowerCase().includes(wantCust))
      .slice(0, p.data.limit)
      .map((r) => ({
        orderNumber: r.orderNumber,
        customer: r.customerName,
        amount: r.amount,
        state: r.holdState,
        why: r.why,
        daysHeld: r.daysHeld,
        chaseStage: r.ladderStage,
        chasing: r.chasing,
        pausedUntil: r.pausedUntil,
        promise: r.promise ? `pay by ${r.promise.payBy}${r.promise.note ? ` — ${r.promise.note}` : ""}` : null,
        owes: r.balance ?? null,
        overdue: r.overdueBalance ?? null,
        terms: r.paymentTerms,
        rule: r.rule?.label ?? null,
        shipped: r.shipped ? "yes" : "no",
      }));
    return { counts: board.counts, tab: wantNo ? "search" : p.data.tab, orders: rows };
  },
};
