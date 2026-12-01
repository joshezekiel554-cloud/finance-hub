// Feldart AI ops tools, wave 2: finance CHANGES through the hub's Confirm
// card. A tool call never acts — it validates, builds a plain-words preview
// and stores an ai_proposals row (source chat, via "hub", 15-min TTL). The
// hub shows the card; Confirm arrives at POST /api/ext/proposals/:id/confirm
// (routes/ext-tools.ts), which claims the row and runs it through the SAME
// BullMQ executor + audit trail as the in-app agent's approve queue
// (ai-agent/tools.ts). Voiding in QuickBooks is never offered from chat.

import { and, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "../../db/index.js";
import { users } from "../../db/schema/auth.js";
import { customers } from "../../db/schema/customers.js";
import { invoices } from "../../db/schema/invoices.js";
import { extensivReceipts, rmas } from "../../db/schema/returns.js";
import { buildAgentWriteToolDeclarations } from "../agent/tools/write-tools.js";
import { createChatProposal, validateEntityRefs } from "../agent/chat-proposals.js";
import { getToolByName } from "../ai-agent/tools.js";
import { applyEmailListChanges, type EmailListChanges } from "../customer-emails/list-changes.js";
import { resolveRecipients } from "../customer-emails/recipients.js";
import { env } from "../../lib/env.js";
import { isEmailAllowed } from "../../server/lib/hub-handoff.js";
import { HOLD_LABEL, ToolInputError, type ToolContext, type ToolDef } from "./finance-tools.js";

export const HUB_PROPOSAL_TTL_MS = 15 * 60 * 1000;
const CONFIRM_NOTE = " Nothing happens until the user presses Confirm on the card the hub shows.";

/** Tools offered (in-app agent declarations + save_rma_tracking). create_task is the inbox's. */
export const HUB_WRITE_TOOLS = [
  "send_chase_email",
  "send_statement",
  "send_check_in_email",
  "send_bookkeeper_email",
  "nudge_warehouse_email",
  "set_hold_status",
  "set_payment_terms",
  "update_customer_context",
  "record_interaction",
  "dispute_transition",
  "create_admin_notification",
] as const;

const TITLES: Record<string, string> = {
  send_chase_email: "Send payment chase email",
  send_statement: "Send statement",
  send_check_in_email: "Send check-in email",
  send_bookkeeper_email: "Email the Torah Judaica bookkeeper",
  nudge_warehouse_email: "Email the warehouse about an RMA",
  set_hold_status: "Change account status",
  set_payment_terms: "Change payment terms",
  update_customer_context: "Add to customer's AI notes",
  record_interaction: "Log an interaction",
  dispute_transition: "Move a Torah Judaica dispute",
  create_admin_notification: "Raise a team notification",
  save_rma_tracking: "Save return tracking on RMA",
  send_invoice_qbo: "Email invoice from QuickBooks",
  dismiss_email_review: "Dismiss from Email review",
  update_customer_emails: "Change customer email addresses",
  rma_set_warehouse_number: "Record warehouse return number",
  rma_mark_received: "Mark return received at warehouse",
  rma_cancel: "Cancel RMA",
  receipt_confirm: "Confirm warehouse receipt → RMA",
  receipt_dismiss: "Dismiss warehouse receipt",
  edit_invoice_qbo: "Edit invoice in QuickBooks",
  hold_order: "Put order on hold",
  release_order: "Release held order",
  pause_hold_chase: "Pause / resume hold chase emails",
  set_hold_rule: "Set customer hold rule",
  set_promise: "Record promise to pay",
  clear_promise: "Clear promise to pay",
  create_credit_memo: "Create credit memo",
};

/** Tools only a finance admin (ADMIN_EMAILS — Josh, Shaya) may propose. */
export const ADMIN_ONLY_TOOLS = new Set(["edit_invoice_qbo", "set_hold_rule", "set_promise", "clear_promise", "create_credit_memo"]);

const CREDIT_MEMO_SCHEMA = {
  type: "object",
  properties: {
    customerId: { type: "string", description: "Finance customer id from find_customer." },
    type: { type: "string", enum: ["discount", "damage"], description: "discount = a discount given on items (CR#####); damage = damaged items (DC#####)." },
    lines: {
      type: "array",
      description: "One line per product credited. unitPrice = the CREDIT per unit (e.g. 10% off a $27 item = 2.70), qty = units it applies to. Use invoice_lines / find_invoice to get the products and prices.",
      items: {
        type: "object",
        properties: {
          sku: { type: "string" },
          qbItemId: { type: "string", description: "Only if the SKU matches several QuickBooks items." },
          qty: { type: "number" },
          unitPrice: { type: "number", description: "Credit per unit (> 0)." },
          invoiceDocNumber: { type: "string", description: "The invoice it relates to, if known." },
          description: { type: "string" },
        },
        required: ["sku", "qty", "unitPrice"],
        additionalProperties: false,
      },
    },
    reason: { type: "string", description: "Why (kept on the RMA), e.g. \"10% off Chanukah tables agreed by Josh\"." },
    emailCustomer: { type: "boolean", description: "true = QuickBooks emails the credit memo to their invoice addresses. Default false." },
  },
  required: ["customerId", "type", "lines", "reason"],
  additionalProperties: false,
};

const SET_PROMISE_SCHEMA = {
  type: "object",
  properties: {
    customerId: { type: "string", description: "Finance customer id from find_customer." },
    date: { type: "string", description: "The day they promised to pay by, YYYY-MM-DD (today up to 60 days ahead)." },
    note: { type: "string", description: "What they said, e.g. \"cheque in the post Friday\" (≤300 chars)." },
  },
  required: ["customerId", "date"],
  additionalProperties: false,
};
const CLEAR_PROMISE_SCHEMA = {
  type: "object",
  properties: { customerId: { type: "string", description: "Finance customer id from find_customer." } },
  required: ["customerId"],
  additionalProperties: false,
};

/** Hold Orders chat tools: previews live in modules/hold-orders/chat-tools.ts. */
const HOLD_CHAT_TOOLS = new Set(["hold_order", "release_order", "pause_hold_chase", "set_hold_rule"]);

const ORDER_NUMBER_PROP = { type: "string", description: "Shopify order number, e.g. 110883." };
const HOLD_ORDER_SCHEMA = {
  type: "object",
  properties: {
    orderNumber: ORDER_NUMBER_PROP,
    reason: { type: "string", enum: ["manual", "overdue_non_communicating"], description: "manual (default) or overdue_non_communicating (owes money and isn't replying)." },
    note: { type: "string", description: "Why — kept on the hold and shown in Hold Orders." },
    emailWarehouse: { type: "boolean", description: "true (default) = send the ⚠ HOLD alert to the warehouse; false = record only." },
    startCustomerChase: { type: "boolean", description: "true = also email the customer the hold notice and start the chase ladder. Default false." },
  },
  required: ["orderNumber"],
  additionalProperties: false,
};
const RELEASE_ORDER_SCHEMA = {
  type: "object",
  properties: {
    orderNumber: ORDER_NUMBER_PROP,
    emailWarehouse: { type: "boolean", description: "true (default) = tell the warehouse it's good to send; false = record only." },
    note: { type: "string" },
    paidOutsideQbo: {
      type: "object",
      description: "When the customer paid in a way QuickBooks doesn't show yet.",
      properties: { method: { type: "string", enum: ["cheque", "stripe", "bank", "other"] }, note: { type: "string", description: "e.g. cheque #1234 received today." } },
      required: ["method", "note"],
      additionalProperties: false,
    },
  },
  required: ["orderNumber"],
  additionalProperties: false,
};
const PAUSE_CHASE_SCHEMA = {
  type: "object",
  properties: {
    orderNumber: ORDER_NUMBER_PROP,
    until: { type: ["string", "null"], description: "YYYY-MM-DD to pause the customer chase emails until; null = resume now. The order stays held either way." },
    note: { type: "string" },
  },
  required: ["orderNumber", "until"],
  additionalProperties: false,
};
const SET_HOLD_RULE_SCHEMA = {
  type: "object",
  properties: {
    customerId: { type: "string", description: "Finance customer id from find_customer." },
    preset: { type: "string", enum: ["strict", "standard", "relaxed", "never", "custom"], description: "strict = hold as soon as an invoice is overdue; standard = 15 days overdue; relaxed = 30; never = never auto-hold; custom = give graceDays." },
    graceDays: { type: "integer", description: "custom only: hold once an invoice is more than this many days past due." },
    minOverdue: { type: "number", description: "custom only: minimum overdue $ before holding (default $50)." },
    emailWarehouse: { type: "boolean", description: "Email the warehouse when it holds (default true)." },
    chaseCustomer: { type: "boolean", description: "Also email the customer + chase (default false)." },
    autoReleaseOnPayment: { type: "boolean", description: "Release automatically once QuickBooks shows it paid (default true)." },
    note: { type: "string" },
  },
  required: ["customerId", "preset"],
  additionalProperties: false,
};

const NUM = { type: "number" };
const EDIT_INVOICE_SCHEMA = {
  type: "object",
  properties: {
    invoiceId: { type: "string", description: "Finance invoice id from find_invoice (not the QuickBooks number)." },
    lineEdits: {
      type: "array",
      description: "Changes to EXISTING lines, by the line id shown by find_invoice / qbo_query (Line.Id). Lines you don't mention stay as they are.",
      items: {
        type: "object",
        properties: {
          lineId: { type: "string" },
          qty: { ...NUM, description: "New quantity (> 0)." },
          unitPrice: { ...NUM, description: "New unit price." },
          description: { type: "string" },
          remove: { type: "boolean", description: "true = delete this line." },
        },
        required: ["lineId"],
        additionalProperties: false,
      },
    },
    addLines: {
      type: "array",
      description: "New lines. sku is matched to the single active QuickBooks item with that SKU; if several match, the card error lists them — pass qbItemId.",
      items: {
        type: "object",
        properties: {
          sku: { type: "string" },
          qbItemId: { type: "string" },
          qty: NUM,
          unitPrice: NUM,
          description: { type: "string" },
        },
        required: ["sku", "qty", "unitPrice"],
        additionalProperties: false,
      },
    },
    txnDate: { type: "string", description: "Invoice date YYYY-MM-DD." },
    dueDate: { type: "string", description: "Due date YYYY-MM-DD (changing terms does NOT move it — set it too)." },
    terms: { type: "string", description: "QuickBooks terms name, e.g. Net 60." },
    customerMemo: { type: "string", description: "Message shown on the invoice (empty string clears it)." },
    trackingNum: { type: "string" },
    shipDate: { type: "string", description: "YYYY-MM-DD." },
    shipVia: { type: "string", description: "Carrier, e.g. UPS." },
    customFields: {
      type: "array",
      description: "Existing invoice custom fields by name, e.g. P.O. Number.",
      items: { type: "object", properties: { name: { type: "string" }, value: { type: "string" } }, required: ["name", "value"], additionalProperties: false },
    },
    billEmail: { type: "string", "x-feldart-typed": true, description: "Invoice email To — must be an address the person typed in this chat." },
    billEmailCc: { type: "array", items: { type: "string" }, "x-feldart-typed": true, description: "Invoice email Cc addresses (the full new list; [] clears it) — each must be one the person typed in this chat." },
    resendAfterEdit: { type: "boolean", description: "true = re-send the updated invoice to the customer after saving." },
  },
  required: ["invoiceId"],
  additionalProperties: false,
};

const CUSTOMER_ID_PROP_W = { type: "string", description: "Finance customer id from find_customer." };

const SAVE_RMA_TRACKING_SCHEMA = {
  type: "object",
  properties: {
    rmaId: { type: "string", description: "Finance RMA id (from open_rmas / rma_tracking_status / get_rmas url)." },
    trackingNumber: { type: "string", description: "The customer's return tracking number." },
    trackingCarrier: { type: "string", description: "Carrier if known, e.g. UPS, FedEx, USPS." },
  },
  required: ["rmaId", "trackingNumber"],
  additionalProperties: false,
};

const SEND_INVOICE_SCHEMA = {
  type: "object",
  properties: {
    invoiceId: { type: "string", description: "Finance invoice id — the `id` from invoice_email_issues or find_invoice (not the QuickBooks number)." },
  },
  required: ["invoiceId"],
  additionalProperties: false,
};

const DISMISS_REVIEW_SCHEMA = {
  type: "object",
  properties: {
    invoiceId: { type: "string", description: "Finance invoice id from invoice_email_issues." },
    reason: { type: "string", enum: ["sent_elsewhere", "no_invoice_needed", "other"], description: "sent_elsewhere = the customer got it another way; no_invoice_needed = e.g. paid upfront / internal; other = explain in reasonNote." },
    reasonNote: { type: "string", description: "Short note; required when reason is other." },
  },
  required: ["invoiceId", "reason"],
  additionalProperties: false,
};

// "x-feldart-typed" on the ADD lists: the hub refuses the call unless every
// added address is a whole token of what the person typed in this chat (not
// something the model read in an email) — the invoice-redirect guard's front
// door. Removals aren't marked (removing can't redirect anything). The hub
// strips the key before the schema reaches the model.
const ADD_PROP = (what: string) => ({
  type: "array",
  items: { type: "string" },
  "x-feldart-typed": true,
  description: `Addresses to ADD to the ${what} list. Each must be one the person typed themselves in this chat.`,
});
const REMOVE_PROP = (what: string) => ({
  type: "array",
  items: { type: "string" },
  description: `Addresses to REMOVE from the ${what} list (e.g. one that bounced).`,
});
const UPDATE_EMAILS_SCHEMA = {
  type: "object",
  properties: {
    customerId: CUSTOMER_ID_PROP_W,
    invoiceToAdd: ADD_PROP("invoice To"),
    invoiceToRemove: REMOVE_PROP("invoice To"),
    invoiceCcAdd: ADD_PROP("invoice Cc"),
    invoiceCcRemove: REMOVE_PROP("invoice Cc"),
    invoiceBccAdd: ADD_PROP("invoice Bcc"),
    invoiceBccRemove: REMOVE_PROP("invoice Bcc"),
    statementToAdd: ADD_PROP("statement/chase To"),
    statementToRemove: REMOVE_PROP("statement/chase To"),
    statementCcAdd: ADD_PROP("statement/chase Cc"),
    statementCcRemove: REMOVE_PROP("statement/chase Cc"),
    statementBccAdd: ADD_PROP("statement/chase Bcc"),
    statementBccRemove: REMOVE_PROP("statement/chase Bcc"),
  },
  required: ["customerId"],
  additionalProperties: false,
};

const EMAIL_LIST_LABEL: Record<string, string> = {
  invoiceTo: "Invoice To",
  invoiceCc: "Invoice Cc",
  invoiceBcc: "Invoice Bcc",
  statementTo: "Statement To",
  statementCc: "Statement Cc",
  statementBcc: "Statement Bcc",
};

export const NEW_DOMAIN_ROW = "⚠ New domain";
export const NEW_DOMAIN_ADMIN_ONLY =
  "Sending this customer's invoices or statements to an email domain they've never used is a classic invoice-redirect fraud, so only a finance admin (Josh or Shaya) can make that change from chat. Fixing an address at the customer's existing domain is fine.";

/** Business-email-compromise guard: card rows that need a finance admin to confirm. */
export function needsAdmin(tool: string, preview: PreviewRow[]): boolean {
  return tool === "update_customer_emails" && preview.some((r) => r.field === NEW_DOMAIN_ROW);
}

export function isFinanceAdmin(email: string | undefined, adminCsv: string = env.ADMIN_EMAILS): boolean {
  return !!email && isEmailAllowed(email, adminCsv);
}

/** Domains in `next` that none of the customer's current addresses use. */
// Free-mail providers: sharing "@gmail.com" proves nothing, so for these
// the FULL address must already be on the customer to count as known.
const FREE_MAIL = /^(gmail\.com|googlemail\.com|yahoo\.[a-z.]+|ymail\.com|hotmail\.[a-z.]+|outlook\.[a-z.]+|live\.[a-z.]+|msn\.com|aol\.com|icloud\.com|me\.com|mac\.com|protonmail\.com|proton\.me|gmx\.[a-z.]+|zoho\.com|mail\.com)$/;

export function isFreeMailDomain(domain: string): boolean {
  return FREE_MAIL.test(domain.toLowerCase());
}

/**
 * Destinations in `next` the customer has never used: a new company domain,
 * or — on free-mail providers — any address not already on the customer.
 */
export function newDomains(current: string[], next: string[]): string[] {
  const norm = (e: string) => e.trim().toLowerCase();
  const dom = (e: string) => norm(e).split("@")[1] ?? "";
  const knownDomains = new Set(current.map(dom).filter(Boolean));
  const knownAddresses = new Set(current.map(norm));
  const out = new Set<string>();
  for (const e of next) {
    const d = dom(e);
    if (!d) continue;
    if (isFreeMailDomain(d)) {
      if (!knownAddresses.has(norm(e))) out.add(norm(e));
    } else if (!knownDomains.has(d)) {
      out.add(d);
    }
  }
  return [...out];
}

const RMA_ID_PROP = { type: "string", description: "Finance RMA id (rmaId from open_rmas / open_returns / rma_tracking_status)." };
const RECEIPT_ID_PROP = { type: "string", description: "receiptId from open_returns.warehouseReceiptsToReview." };
const RMA_WAREHOUSE_SCHEMA = {
  type: "object",
  properties: { rmaId: RMA_ID_PROP, txNumber: { type: "string", description: "The warehouse's (Extensiv) return/receiver number." } },
  required: ["rmaId", "txNumber"],
  additionalProperties: false,
};
const RMA_ONLY_SCHEMA = { type: "object", properties: { rmaId: RMA_ID_PROP }, required: ["rmaId"], additionalProperties: false };
const RMA_CANCEL_SCHEMA = {
  type: "object",
  properties: { rmaId: RMA_ID_PROP, reason: { type: "string", description: "Why it's being cancelled (kept on the RMA)." } },
  required: ["rmaId", "reason"],
  additionalProperties: false,
};
const RECEIPT_ONLY_SCHEMA = { type: "object", properties: { receiptId: RECEIPT_ID_PROP }, required: ["receiptId"], additionalProperties: false };
const RECEIPT_DISMISS_SCHEMA = {
  type: "object",
  properties: {
    receiptId: RECEIPT_ID_PROP,
    reason: { type: "string", enum: ["done", "not_return", "other"], description: "done = already dealt with; not_return = it isn't a customer return; other = explain in reasonText." },
    reasonText: { type: "string", description: "Up to 50 chars; required for other." },
  },
  required: ["receiptId", "reason"],
  additionalProperties: false,
};

export type PreviewRow = { field: string; value: string };

async function customerFor(id: string) {
  const [c] = await db.select().from(customers).where(eq(customers.id, id)).limit(1);
  return c ?? null;
}

async function recipientsLine(c: NonNullable<Awaited<ReturnType<typeof customerFor>>>): Promise<string> {
  const r = await resolveRecipients("statement", {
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
  const to = r.to.length ? r.to.join(", ") : c.primaryEmail ?? "(no address on file — the send will fail)";
  return r.cc.length ? `${to} (cc ${r.cc.join(", ")})` : to;
}

async function overdueLine(customerId: string): Promise<string> {
  const today = new Date().toISOString().slice(0, 10);
  const rows = await db
    .select({ origin: invoices.origin, balance: invoices.balance, dueDate: invoices.dueDate })
    .from(invoices)
    .where(and(eq(invoices.customerId, customerId), sql`${invoices.balance} > 0`, sql`${invoices.status} <> 'void'`));
  const sum = { feldart: 0, tj: 0 };
  for (const r of rows) {
    const due = r.dueDate ? new Date(r.dueDate).toISOString().slice(0, 10) : null;
    if (due && due < today) sum[r.origin] += Number(r.balance);
  }
  const fmt = (n: number) => `$${n.toFixed(2)}`;
  return `Feldart ${fmt(sum.feldart)} · Torah Judaica ${fmt(sum.tj)}`;
}

/** First field that differs between the card the user saw and the data now. */
export function previewDrift(shown: PreviewRow[], now: PreviewRow[]): string | null {
  const before = new Map(shown.map((r) => [r.field, r.value]));
  const after = new Map(now.map((r) => [r.field, r.value]));
  for (const field of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(field) !== after.get(field)) {
      return `${field}: "${before.get(field) ?? "—"}" → "${after.get(field) ?? "—"}"`;
    }
  }
  return null;
}

/** Plain-words What/Value rows for the card. Throws ToolInputError on bad refs. */
export async function buildPreview(tool: string, args: Record<string, unknown>): Promise<PreviewRow[]> {
  const rows: PreviewRow[] = [];
  const push = (field: string, value: unknown) => {
    if (value === undefined || value === null || value === "") return;
    rows.push({ field, value: Array.isArray(value) ? value.join(", ") : String(value) });
  };
  const cid = typeof args.customerId === "string" ? args.customerId : null;
  const c = cid ? await customerFor(cid) : null;
  if (cid && !c) throw new ToolInputError(`customerId "${cid}" does not exist — look it up with find_customer.`);
  if (c) push("Customer", c.displayName);

  switch (tool) {
    case "send_chase_email":
    case "send_check_in_email":
      push("To", await recipientsLine(c!));
      if (tool === "send_chase_email") {
        push("Tone", { MEDIUM: "1 — gentle", HIGH: "2 — firmer", CRITICAL: "3 — firm" }[String(args.tier)] ?? args.tier);
        push("Overdue now", await overdueLine(c!.id));
      }
      push("Book", args.origin === "tj" ? "Torah Judaica" : args.origin === "feldart" ? "Feldart" : undefined);
      push("Subject", args.subject);
      push("Message", args.body);
      push("Attach invoices", args.attachInvoiceDocNumbers);
      if (args.attachStatement) push("Attach statement", "Yes — open-items statement PDF");
      break;
    case "send_statement":
      push("To", await recipientsLine(c!));
      push("Book", args.origin === "tj" ? "Torah Judaica" : "Feldart");
      push("Cover note", args.coverNote);
      break;
    case "set_hold_status":
      push("Status now", HOLD_LABEL[c!.holdStatus] ?? c!.holdStatus);
      push("Change to", HOLD_LABEL[String(args.targetState)] ?? args.targetState);
      push("Also", "Updates the customer's Shopify tags (ordering is blocked while on hold)");
      break;
    case "set_payment_terms":
      push("Terms now", c!.paymentTerms ?? "(none)");
      push("Change to", args.terms);
      break;
    case "update_customer_context":
      push("Add note", args.append);
      break;
    case "record_interaction":
      push("Channel", args.channel);
      push("When", args.occurredAtIso ?? "now");
      push("Summary", args.summary);
      break;
    case "send_bookkeeper_email":
    case "dispute_transition": {
      const [inv] = await db
        .select({ docNumber: invoices.docNumber, customer: customers.displayName, balance: invoices.balance, origin: invoices.origin })
        .from(invoices)
        .innerJoin(customers, eq(customers.id, invoices.customerId))
        .where(eq(invoices.id, String(args.invoiceId)))
        .limit(1);
      if (!inv) throw new ToolInputError(`invoiceId "${String(args.invoiceId)}" does not exist — look it up first.`);
      push("Invoice", `${inv.docNumber ?? "?"} — ${inv.customer} — balance $${inv.balance}`);
      if (tool === "send_bookkeeper_email") {
        push("To", "Torah Judaica bookkeeper (from finance settings)");
        push("Subject", args.subject);
        push("Message", args.body);
      } else {
        push("Change", { claims_paid: "Customer says it's paid — park it while we verify", not_paid: "Confirmed NOT paid — resume chasing" }[String(args.action)] ?? args.action);
        push("Note", args.note);
      }
      break;
    }
    case "rma_set_warehouse_number":
    case "rma_mark_received":
    case "rma_cancel": {
      const [r] = await db
        .select({ rmaNumber: rmas.rmaNumber, status: rmas.status, customer: customers.displayName, value: rmas.totalValue, extensivTx: rmas.extensivTxNumber })
        .from(rmas)
        .innerJoin(customers, eq(customers.id, rmas.customerId))
        .where(eq(rmas.id, String(args.rmaId)))
        .limit(1);
      if (!r) throw new ToolInputError(`rmaId "${String(args.rmaId)}" does not exist — look it up with open_rmas or get_rmas.`);
      push("RMA", `${r.rmaNumber ?? "(unnumbered)"} — ${r.customer} — $${r.value}`);
      push("Status now", r.status.replace(/_/g, " "));
      if (tool === "rma_set_warehouse_number") {
        push("Warehouse number now", r.extensivTx ?? "(none)");
        push("Set to", args.txNumber);
        push("Also", `The RMA number becomes ${String(args.txNumber)} (was ${r.rmaNumber ?? "unnumbered"}), the RMA moves to "sent to warehouse", and its Drive folder and photo files are renamed to ${String(args.txNumber)}`);
      } else if (tool === "rma_mark_received") {
        push("Change", "Goods received at the warehouse — ready for credit / closing");
      } else {
        push("Change", "Cancel this RMA (it stays on record, marked cancelled)");
        push("Reason", args.reason);
      }
      break;
    }
    case "receipt_confirm":
    case "receipt_dismiss": {
      const [rc] = await db
        .select({ tx: extensivReceipts.txNumber, ref: extensivReceipts.refString, who: extensivReceipts.inferredCustomerName, rmaId: extensivReceipts.rmaId, rmaNumber: rmas.rmaNumber, dismissedAt: extensivReceipts.dismissedAt, confirmedAt: extensivReceipts.confirmedAt })
        .from(extensivReceipts)
        .leftJoin(rmas, eq(rmas.id, extensivReceipts.rmaId))
        .where(eq(extensivReceipts.id, String(args.receiptId)))
        .limit(1);
      if (!rc) throw new ToolInputError(`receiptId "${String(args.receiptId)}" does not exist — use open_returns.`);
      if (rc.dismissedAt || rc.confirmedAt) throw new ToolInputError("That receipt has already been confirmed or dismissed.");
      push("Warehouse receipt", `tx ${rc.tx ?? "?"}${rc.who ? ` — ${rc.who}` : ""}${rc.ref ? ` — ref ${rc.ref}` : ""}`);
      push("Matched RMA", rc.rmaId ? rc.rmaNumber ?? "(unnumbered)" : "none");
      if (tool === "receipt_confirm") {
        if (!rc.rmaId) throw new ToolInputError("That receipt isn't matched to an RMA yet — it can only be dismissed, or matched on the Returns page.");
        push("Change", "Confirm the match — the RMA moves to received at warehouse");
      } else {
        push("Reason", { done: "Already dealt with", not_return: "Not a customer return", other: `Other: ${String(args.reasonText ?? "")}` }[String(args.reason)] ?? args.reason);
      }
      break;
    }
    case "nudge_warehouse_email":
    case "save_rma_tracking": {
      const [r] = await db
        .select({ rmaNumber: rmas.rmaNumber, status: rmas.status, customer: customers.displayName, tracking: rmas.trackingNumber })
        .from(rmas)
        .innerJoin(customers, eq(customers.id, rmas.customerId))
        .where(eq(rmas.id, String(args.rmaId)))
        .limit(1);
      if (!r) throw new ToolInputError(`rmaId "${String(args.rmaId)}" does not exist — look it up with open_rmas or get_rmas.`);
      push("RMA", `${r.rmaNumber ?? "(unnumbered)"} — ${r.customer} — ${r.status.replace(/_/g, " ")}`);
      if (tool === "save_rma_tracking") {
        if (r.status !== "sent_to_warehouse" && r.status !== "awaiting_warehouse_number") {
          throw new ToolInputError(`RMA ${r.rmaNumber ?? ""} is "${r.status}" — tracking can only be saved while it's awaiting the return.`);
        }
        push("Tracking now", r.tracking ?? "(none)");
        push("Save", `${args.trackingCarrier ? `${String(args.trackingCarrier)} ` : ""}${String(args.trackingNumber)}`);
        push("Also", "Emails the warehouse team to expect the parcel");
      } else {
        push("To", "Warehouse team (from finance settings)");
        push("Subject", args.subject);
        push("Message", args.body);
      }
      break;
    }
    case "send_invoice_qbo":
    case "dismiss_email_review": {
      const [inv] = await db.select().from(invoices).where(eq(invoices.id, String(args.invoiceId))).limit(1);
      if (!inv) throw new ToolInputError(`invoiceId "${String(args.invoiceId)}" does not exist — use the id from invoice_email_issues or find_invoice.`);
      const ic = await customerFor(inv.customerId);
      push("Invoice", `${inv.docNumber ?? "?"} — ${ic?.displayName ?? "?"} — total $${inv.total}, balance $${inv.balance}`);
      push("QuickBooks email status", inv.deliveryError ? `bounced (${inv.deliveryError})` : inv.emailStatus ?? "not emailed");
      if (tool === "send_invoice_qbo") {
        if (inv.status === "void") throw new ToolInputError("That invoice is void — nothing to send.");
        if (ic) {
          const r = await resolveRecipients("invoice", {
            primaryEmail: ic.primaryEmail,
            billingEmails: ic.billingEmails as string[] | null,
            invoiceToEmails: ic.invoiceToEmails as string[] | null,
            invoiceCcEmails: ic.invoiceCcEmails as string[] | null,
            invoiceBccEmails: ic.invoiceBccEmails as string[] | null,
            statementToEmails: ic.statementToEmails as string[] | null,
            statementCcEmails: ic.statementCcEmails as string[] | null,
            statementBccEmails: ic.statementBccEmails as string[] | null,
            tags: ic.tags as string[] | null,
          });
          if (r.to.length === 0) throw new ToolInputError("This customer has no invoice email address on file — add one on their finance record first.");
          push("Sends to", r.cc.length ? `${r.to.join(", ")} (cc ${r.cc.join(", ")})` : r.to.join(", "));
        }
        push("Also", "QuickBooks emails it from its own system; this goes out as soon as you Confirm");
      } else {
        push("Reason", { sent_elsewhere: "Customer got it another way", no_invoice_needed: "No invoice email needed", other: "Other" }[String(args.reason)] ?? args.reason);
        push("Note", args.reasonNote);
      }
      break;
    }
    case "update_customer_emails": {
      const asList = (v: unknown) => (Array.isArray(v) ? (v as string[]) : []);
      const current = {
        invoiceTo: asList(c!.invoiceToEmails),
        invoiceCc: asList(c!.invoiceCcEmails),
        invoiceBcc: asList(c!.invoiceBccEmails),
        statementTo: asList(c!.statementToEmails),
        statementCc: asList(c!.statementCcEmails),
        statementBcc: asList(c!.statementBccEmails),
      };
      const changed = applyEmailListChanges(current, args as EmailListChanges);
      if (Object.keys(changed).length === 0) throw new ToolInputError("Nothing to change — give addresses to add or remove.");
      const allCurrent = [c!.primaryEmail ?? "", ...asList(c!.billingEmails), ...Object.values(current).flat()].filter(Boolean);
      const added: string[] = [];
      for (const [key, v] of Object.entries(changed)) {
        added.push(...v!.added);
        push(EMAIL_LIST_LABEL[key]!, `${v!.before.join(", ") || "(none)"}  →  ${v!.after.join(", ") || "(none — cleared)"}`);
      }
      for (const [key, label] of [["statementTo", "statements and chase emails"], ["invoiceTo", "invoices"]] as const) {
        const v = changed[key];
        if (v && v.after.length === 0) {
          rows.unshift({ field: `⚠ No ${key === "invoiceTo" ? "invoice" : "statement"} recipients left`, value: `${label[0]!.toUpperCase()}${label.slice(1)} to this customer won't be emailed${key === "invoiceTo" ? " (finance falls back to their main email only if one is set)" : ""}.` });
        }
      }
      const fresh = newDomains(allCurrent, added);
      if (fresh.length) rows.unshift({ field: NEW_DOMAIN_ROW, value: `${fresh.join(", ")} — this customer has never used it (free-mail addresses count one by one). Check it's really theirs before confirming.` });
      if (changed.invoiceTo) push("Also", "Updates the customer's email in QuickBooks (invoices QuickBooks sends on its own)");
      break;
    }
    case "hold_order":
    case "release_order":
    case "pause_hold_chase":
    case "set_hold_rule": {
      const { previewHoldChatTool } = await import("../hold-orders/chat-tools.js");
      try {
        // The customer row (if any) was already pushed above for set_hold_rule;
        // the hold module builds its own rows, so start clean.
        rows.length = 0;
        rows.push(...(await previewHoldChatTool(tool, args)));
      } catch (err) {
        const issue = (err as { issues?: Array<{ path: Array<string | number>; message: string }> }).issues?.[0];
        if (issue) throw new ToolInputError(`${issue.path.join(".") || "input"}: ${issue.message}`);
        throw new ToolInputError(err instanceof Error ? err.message : String(err));
      }
      break;
    }
    case "create_credit_memo": {
      const { previewChatCreditMemo } = await import("../returns/chat-credit-memo.js");
      try {
        rows.length = 0;
        rows.push(...(await previewChatCreditMemo(args)));
      } catch (err) {
        const issue = (err as { issues?: Array<{ path: Array<string | number>; message: string }> }).issues?.[0];
        if (issue) throw new ToolInputError(`${issue.path.join(".") || "input"}: ${issue.message}`);
        throw new ToolInputError(err instanceof Error ? err.message : String(err));
      }
      break;
    }
    case "set_promise":
    case "clear_promise": {
      const { previewPromiseChatTool } = await import("../promises/chat-tools.js");
      try {
        rows.length = 0;
        rows.push(...(await previewPromiseChatTool(tool, args)));
      } catch (err) {
        const issue = (err as { issues?: Array<{ path: Array<string | number>; message: string }> }).issues?.[0];
        if (issue) throw new ToolInputError(`${issue.path.join(".") || "input"}: ${issue.message}`);
        throw new ToolInputError(err instanceof Error ? err.message : String(err));
      }
      break;
    }
    case "edit_invoice_qbo": {
      const { EditInvoiceArgs, previewInvoiceEdit } = await import("../invoice-edit/service.js");
      const parsedEdit = EditInvoiceArgs.safeParse(args);
      if (!parsedEdit.success) throw new ToolInputError(parsedEdit.error.issues[0]?.message ?? "invalid input");
      const p = await previewInvoiceEdit(parsedEdit.data);
      if (!p.ok) throw new ToolInputError(p.error);
      rows.push(...p.rows);
      break;
    }
    case "create_admin_notification":
      push("Title", args.title);
      push("Message", args.message);
      push("Severity", args.severity ?? "info");
      break;
  }
  return rows;
}

/** Map the hub member to their finance user row (the executor needs a real actor). */
export async function financeUserIdFor(email: string): Promise<string | null> {
  const [u] = await db.select({ id: users.id }).from(users).where(eq(users.email, email.trim().toLowerCase())).limit(1);
  return u?.id ?? null;
}

function hubWriteTool(name: string, description: string, input_schema: Record<string, unknown>): ToolDef {
  return {
    name,
    ops: true,
    write: true,
    description: description + CONFIRM_NOTE,
    input_schema,
    async run(input, ctx: ToolContext) {
      if (!ctx.actorEmail) throw new ToolInputError("This change needs a signed-in member.");
      if (ADMIN_ONLY_TOOLS.has(name) && !isFinanceAdmin(ctx.actorEmail)) {
        throw new ToolInputError("Only a finance admin (Josh or Shaya) can make this change from chat.");
      }
      const args = (input ?? {}) as Record<string, unknown>;
      const exec = getToolByName(name);
      if (!exec) throw new ToolInputError(`"${name}" isn't available.`);
      const parsed = exec.argsSchema.safeParse(args);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new ToolInputError(issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "invalid input");
      }
      if (name === "dispute_transition" && args.action === "paid_void") {
        throw new ToolInputError("Voiding an invoice in QuickBooks can't be done from chat — do it on the invoice in finance.feldart.com (it needs a typed confirmation).");
      }
      const refs = await validateEntityRefs(args);
      if (!refs.ok) throw new ToolInputError(refs.error);
      const userId = await financeUserIdFor(ctx.actorEmail);
      if (!userId) throw new ToolInputError("You don't have a finance login yet, so finance can't record this change under your name. Sign in to finance.feldart.com once, then ask again.");

      const preview = await buildPreview(name, args);
      if (needsAdmin(name, preview) && !isFinanceAdmin(ctx.actorEmail)) {
        throw new ToolInputError(NEW_DOMAIN_ADMIN_ONLY);
      }
      const created = await createChatProposal({
        tool: name,
        args,
        userId,
        conversationId: nanoid(24),
        ttlMs: HUB_PROPOSAL_TTL_MS,
        // preview = what the card showed; confirm re-builds it and refuses
        // if anything moved (paid since, hold changed, recipients edited).
        extraSummary: { via: "hub", hubActor: ctx.actorEmail.toLowerCase(), preview },
      });
      return {
        proposal: {
          id: created.proposalId,
          title: TITLES[name] ?? name,
          summary: preview.map((r) => `${r.field}: ${r.value}`).join(" · ").slice(0, 300),
          preview: { columns: [{ key: "field", label: "What" }, { key: "value", label: "Value" }], rows: preview },
          expiresAt: created.expiresAt.toISOString(),
        },
      };
    },
  };
}

const declarations = new Map(buildAgentWriteToolDeclarations().map((d) => [d.name, d]));

export const OPS_FINANCE_WRITES: ToolDef[] = [
  ...HUB_WRITE_TOOLS.map((n) => {
    const d = declarations.get(n);
    if (!d) throw new Error(`missing write declaration ${n}`);
    const schema =
      n === "dispute_transition"
        ? {
            ...d.inputSchema,
            properties: {
              ...(d.inputSchema.properties as Record<string, unknown>),
              action: { type: "string", enum: ["claims_paid", "not_paid"], description: "claims_paid = customer says paid, park it; not_paid = confirmed unpaid, resume chasing. (Voids aren't possible from chat.)" },
            },
          }
        : d.inputSchema;
    const description = n === "dispute_transition" ? "Propose moving a Torah Judaica invoice through the dispute flow: claims_paid (park while we verify) or not_paid (resume chasing)." : d.description;
    return hubWriteTool(n, description, schema as Record<string, unknown>);
  }),
  hubWriteTool(
    "update_customer_emails",
    "Propose changing where a customer's invoices and statements/chase emails go: add and/or remove addresses on the invoice To/Cc/Bcc and statement To/Cc/Bcc lists (lists you don't mention stay as they are). Use get_customer first to see the current lists. Use to fix a bounced address before resending: remove the bad one, add the right one. An added address must be one the person typed themselves — if they haven't, ask them to type it (this includes MOVING an existing address to another list, e.g. Cc → To: that counts as adding it, so ask them to type it rather than retrying). The card warns if a new address uses a domain the customer has never used.",
    UPDATE_EMAILS_SCHEMA,
  ),
  hubWriteTool(
    "send_invoice_qbo",
    "Propose (re)sending one invoice to the customer from QuickBooks, to the customer's invoice email addresses on file. Use for invoices that bounced or were never emailed (invoice_email_issues) or when a customer says they didn't get it. If the address is wrong, fix the customer's email first.",
    SEND_INVOICE_SCHEMA,
  ),
  hubWriteTool(
    "edit_invoice_qbo",
    "Propose editing one QuickBooks invoice: change/remove/add lines (qty, unit price, description), invoice date, due date, terms, the message on the invoice, tracking / ship date / ship via, existing custom fields (e.g. P.O. Number), and the invoice's billing To/Cc email; optionally re-send it after. Use find_invoice first (and qbo_query for line ids if needed). Refused for paid or part-paid invoices (use a credit memo) and void invoices; it can never void. Finance admins only. The card shows every change before → after and the new subtotal.",
    EDIT_INVOICE_SCHEMA,
  ),
  hubWriteTool(
    "hold_order",
    "Propose putting one Shopify order on hold (Hold Orders): by default the warehouse gets the ⚠ HOLD alert; optionally also email the customer and start the chase. If the user says the warehouse already knows / was told / just record it, set emailWarehouse=false; if it's unclear whether to email the warehouse, ASK before proposing. Use hold_board to see what's held / at risk first.",
    HOLD_ORDER_SCHEMA,
  ),
  hubWriteTool(
    "release_order",
    "Propose releasing a held order: by default the warehouse is told it's good to send (and the inbox HOLD thread closes). If the user says the warehouse already knows / just record it, set emailWarehouse=false; if it's unclear whether to email the warehouse, ASK before proposing. If the customer paid in a way QuickBooks doesn't show yet (cheque, Stripe, bank), pass paidOutsideQbo with how.",
    RELEASE_ORDER_SCHEMA,
  ),
  hubWriteTool(
    "pause_hold_chase",
    "Propose pausing a held order's customer chase emails until a date (e.g. they promised to pay by then), or resuming them (until null). The order stays held.",
    PAUSE_CHASE_SCHEMA,
  ),
  hubWriteTool(
    "set_hold_rule",
    "Propose setting a customer's automatic hold rule in Hold Orders: strict / standard (15 days overdue) / relaxed (30) / never / custom days overdue. The card shows the customer's terms, the hold day and which orders it would hold today. Finance admins only.",
    SET_HOLD_RULE_SCHEMA,
  ),
  hubWriteTool(
    "set_promise",
    "Propose recording a customer's promise to pay by a date (e.g. from an email or call: \"she'll pay Friday\"). This pauses chase emails to them and the customer emails on their held orders until that day (the orders stay held), and notes it on their timeline. Work out the calendar date from what they said (\"Friday\" = the coming Friday, counted from today's date) and say the weekday with the date when you tell the user (e.g. \"Fri 5 Dec\"), so a wrong day is easy to spot; today up to 60 days ahead. Quote their words in note. Finance admins only.",
    SET_PROMISE_SCHEMA,
  ),
  hubWriteTool(
    "create_credit_memo",
    "Propose a discount (CR#####) or damage (DC#####) credit memo for a customer — the same flow as the Returns page (RMA → approve → credit memo in QuickBooks), optionally emailed to their invoice addresses. Work out each line's credit per unit from the invoice (invoice_lines / find_invoice) and show the user your sums. Credits post to the products like a damage credit. Finance admins only; over $25,000 must be done on the Returns page.",
    CREDIT_MEMO_SCHEMA,
  ),
  hubWriteTool("clear_promise", "Propose clearing a customer's promise to pay (e.g. they broke it) — chasing resumes. Finance admins only.", CLEAR_PROMISE_SCHEMA),
  hubWriteTool(
    "dismiss_email_review",
    "Propose hiding an invoice from finance's Email review lists (bounced / never emailed) when it doesn't need sending — e.g. the customer got it another way or no invoice email is needed.",
    DISMISS_REVIEW_SCHEMA,
  ),
  hubWriteTool(
    "rma_set_warehouse_number",
    "Propose recording the warehouse's return (receiver) number on an RMA that's waiting for one. This also renames the RMA to that number (and its Drive folder/files) and moves it to sent-to-warehouse.",
    RMA_WAREHOUSE_SCHEMA,
  ),
  hubWriteTool(
    "rma_mark_received",
    "Propose marking an RMA's goods as received at the warehouse (when the warehouse confirmed it some other way than a matched receipt). After this the RMA is ready for its credit.",
    RMA_ONLY_SCHEMA,
  ),
  hubWriteTool("rma_cancel", "Propose cancelling an in-flight RMA, with the reason.", RMA_CANCEL_SCHEMA),
  hubWriteTool(
    "receipt_confirm",
    "Propose confirming that a warehouse return receipt (open_returns.warehouseReceiptsToReview, already matched to an RMA) is that RMA's parcel — moves the RMA to received.",
    RECEIPT_ONLY_SCHEMA,
  ),
  hubWriteTool(
    "receipt_dismiss",
    "Propose dismissing a warehouse return receipt from the review queue (already dealt with / not a customer return / other).",
    RECEIPT_DISMISS_SCHEMA,
  ),
  hubWriteTool(
    "save_rma_tracking",
    "Propose saving the customer's return tracking number on an RMA that's awaiting the parcel (status sent to warehouse / awaiting warehouse number). Saving also emails the warehouse team so they expect it. Use rma_tracking_status to find RMAs missing tracking.",
    SAVE_RMA_TRACKING_SCHEMA,
  ),
];

