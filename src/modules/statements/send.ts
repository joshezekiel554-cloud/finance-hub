// Statement-of-account send orchestrator.
//
// Flow:
//   1. Load customer + open invoices from our own DB
//   2. Pull each invoice's QBO InvoiceLink (Pay-now URL, requires
//      `?include=invoiceLink` on the QBO query path) — populated when
//      QBO Payments is enabled for the invoice
//   3. Pull the customer's unapplied credit memos from QBO
//   4. Atomically allocate the next statement number from app_settings
//      (`statement_number_next`) inside a transaction
//   5. Resolve the `statement_open_items` email template (subject + body)
//      and load the AppSettingsMap for the PDF renderer
//   6. Render a single Statement.pdf via @react-pdf/renderer (replaces
//      the old per-invoice PDF attachments — pay-now links live inside
//      the PDF now)
//   7. Send via gmail/send.ts with To = customer.primary_email,
//      CC = billing emails minus primary, BCC = accounts@feldart.com
//      so the user gets a record copy, alias = accounts@feldart.com
//   8. Insert statement_sends row (with statementNumber), emit
//      qbo_statement_sent activity, audit-log
//
// What this module does NOT do:
//   - Modify the QBO client. The brief locks src/integrations/qb/client.ts.
//     Direct HTTP for the InvoiceLink + credit-memo queries reuses the
//     encrypted token store from integrations/qb/tokens.ts so OAuth
//     state never leaks into this module.
//   - Render HTML email tables. The Statement PDF is the deliverable;
//     the email body is short prose from the template and the
//     {{statement_table}} placeholder is intentionally rendered as
//     empty so legacy templates don't blow up.

import axios, { type AxiosError } from "axios";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "../../db/index.js";
import { auditLog } from "../../db/schema/audit.js";
import { appSettings } from "../../db/schema/app-settings.js";
import {
  emailTemplates,
} from "../../db/schema/email-templates.js";
import {
  statementSends,
} from "../../db/schema/crm.js";
import { users } from "../../db/schema/auth.js";
import { customers } from "../../db/schema/customers.js";
import { creditMemos as creditMemosTable } from "../../db/schema/credit-memos.js";
import { invoices, type Invoice } from "../../db/schema/invoices.js";
import { env } from "../../lib/env.js";
import { createLogger } from "../../lib/logger.js";
import { QboClient } from "../../integrations/qb/client.js";
import { loadQbTokens } from "../../integrations/qb/tokens.js";
import { sendEmail } from "../../integrations/gmail/send.js";
import { recordActivity } from "../crm/index.js";
import {
  buildTemplateVars,
  formatMoney,
  renderTemplate,
} from "../email-compose/index.js";
import { appendSignatures } from "../email-compose/signatures.js";
import {
  renderStatementPdf,
  type StatementBookInput,
  type StatementCreditMemoInput,
  type StatementInvoiceInput,
} from "./pdf.js";
import { loadAppSettings, type AppSettingsMap } from "./settings.js";
import { resolveRecipients } from "../customer-emails/recipients.js";

const log = createLogger({ module: "statements.send" });

const STATEMENT_TEMPLATE_SLUG = "statement_open_items";
const STATEMENT_ALIAS = "accounts@feldart.com";
const QBO_MINOR_VERSION = 65;
const QBO_PROD = "https://quickbooks.api.intuit.com";
// Hard cap on how many invoices a single statement renders. Above this
// the PDF would paginate uncomfortably and the send would balloon. Same
// cap as the legacy per-invoice attach flow.
const MAX_INVOICES_PER_SEND = 50;

// Statement scope. "feldart" / "tj" render the classic single-book
// statement; "both" renders one document with a Feldart box and a
// Torah Judaica box plus a combined overall totals block (operator
// request 2026-07-14 — supersedes the origin-split-2 W1 removal of the
// old blended statement, which mixed the books into one table; this
// version keeps them strictly separated on the page).
export type StatementOrigin = "feldart" | "tj" | "both";

// Section headings printed above each book's table on a combined
// statement (TJ wording per operator 2026-07-14), plus the short names
// suffixed onto each book's summary rows. Also used by the pdf-preview
// route.
export const BOOK_LABELS: Record<"feldart" | "tj", string> = {
  feldart: "Feldart",
  tj: "Torah Judaica (passed to Feldart for collection)",
};
export const BOOK_SUMMARY_LABELS: Record<"feldart" | "tj", string> = {
  feldart: "Feldart",
  tj: "Torah Judaica",
};

export type ManagerInput = {
  customerId: string;
  userId: string;
  // Required book scope — one book, or "both" for the two-box combined
  // statement.
  origin: StatementOrigin;
  // Optional operator overrides from the send dialog. When any of
  // these are set, they replace the template-rendered defaults
  // verbatim. Undefined fields fall through to the previous
  // behaviour (resolver for recipients, template for subject/body).
  overrides?: {
    subject?: string;
    body?: string;
    to?: string;
    cc?: string;
    bcc?: string;
  };
  // Signature picker selection from the send dialog:
  //   - string  → use that specific user_signatures.id
  //   - null    → operator chose "no user signature"
  //   - omitted → fall back to the operator's default signature
  // The statement send always uses STATEMENT_ALIAS for the alias
  // signature; that's the only alias this flow ever sends from.
  userSignatureId?: string | null;
};

export type SendStatementResult = {
  statementSendId: string;
  statementNumber: number;
  sent: {
    to: string;
    cc: string | null;
    bcc: string | null;
  };
  openInvoiceCount: number;
  totalOpenBalance: number;
  totalOverdueBalance: number;
  sentAt: string; // ISO
  messageId: string;
};

// Domain error class so the route layer can map specific failure modes
// to status codes without resorting to message-string matching. Code is
// the discriminator; message is for logs/UI display.
export class SendStatementError extends Error {
  readonly code:
    | "customer_not_found"
    | "no_primary_email"
    | "no_open_invoices"
    | "too_many_invoices"
    | "template_not_found"
    | "qbo_failed"
    | "send_failed"
    | "render_failed";
  constructor(code: SendStatementError["code"], message: string) {
    super(message);
    this.name = "SendStatementError";
    this.code = code;
  }
}

type QboInvoiceWithLink = {
  Id: string;
  InvoiceLink?: string;
};

type QboCreditMemoRow = {
  Id: string;
  DocNumber?: string;
  TxnDate?: string;
  Balance?: number;
  CustomerRef?: { value: string };
  PrivateNote?: string;
  CustomerMemo?: { value?: string };
};

// Single QBO query call with the supplied include params. Mirrors the
// shape of QboClient.query<T> but adds `include` support and stays
// inside this module so we don't have to alter the locked client file.
// Token resolution goes through loadQbTokens (the encrypted-at-rest
// store); refresh is delegated to QboClient on the rare 401 path so we
// keep the single-flight refresh contract of tokens.ts intact.
async function qboQuery<T extends object>(opts: {
  query: string;
  include?: string[];
}): Promise<T> {
  const realmId = env.QB_REALM_ID;
  const url = `${QBO_PROD}/v3/company/${realmId}/query`;

  const tokens = await loadQbTokens(realmId);
  if (!tokens) {
    throw new SendStatementError(
      "qbo_failed",
      `No QB tokens for realm ${realmId} — run the OAuth flow first.`,
    );
  }

  const params: Record<string, string | number> = {
    query: opts.query,
    minorversion: QBO_MINOR_VERSION,
  };
  if (opts.include && opts.include.length > 0) {
    params.include = opts.include.join(",");
  }

  const doRequest = async (token: string) => {
    return axios.get<T>(url, {
      params,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      timeout: 30_000,
    });
  };

  try {
    const res = await doRequest(tokens.accessToken);
    return res.data;
  } catch (err) {
    const ax = err as AxiosError;
    if (ax.response?.status === 401) {
      // Token went stale between load + use. The QboClient owns the
      // refresh path (with single-flight + CAS save semantics in
      // tokens.ts); the cheapest way to ride that path is to call any
      // small public method whose 401 retry refreshes the token as a
      // side effect, then re-load the (now-fresh) token from the
      // encrypted store. getTerms is a single small query that exists
      // on every QBO realm. We swallow its result — we only want the
      // refresh side effect.
      const qb = new QboClient();
      try {
        await qb.getTerms();
      } catch {
        // ignore — even if getTerms fails the refresh side effect
        // should already have run inside its 401 retry. Re-load below
        // and let the retry attempt either succeed or surface the
        // real error.
      }
      const fresh = await loadQbTokens(realmId);
      if (!fresh) {
        throw new SendStatementError(
          "qbo_failed",
          "QB tokens disappeared mid-refresh",
        );
      }
      const res = await doRequest(fresh.accessToken);
      return res.data;
    }
    log.error(
      { err: serializeAxiosError(ax), query: opts.query },
      "qbo query failed",
    );
    throw new SendStatementError(
      "qbo_failed",
      `QBO query failed: ${ax.message}`,
    );
  }
}

function serializeAxiosError(err: AxiosError): Record<string, unknown> {
  return {
    status: err.response?.status,
    statusText: err.response?.statusText,
    data: err.response?.data,
    message: err.message,
  };
}

// Look up InvoiceLink for a batch of QBO invoice IDs. QBO IQL rejects
// `SELECT Id, InvoiceLink` with "QueryValidationError: Property
// InvoiceLink not found for Entity Invoice" — InvoiceLink is a system-
// generated field exposed only via `?include=invoiceLink` and only on
// full-row selects (SELECT *). Verified empirically against the prod
// realm; the per-row payload overhead vs. SELECT Id is negligible at our
// statement sizes. We chunk into groups of 200 to stay under the QBO
// query length cap (same chunk size used by getInvoicesByDocNumbers).
async function fetchInvoiceLinks(
  qbInvoiceIds: string[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (qbInvoiceIds.length === 0) return map;
  const CHUNK = 200;
  for (let i = 0; i < qbInvoiceIds.length; i += CHUNK) {
    const chunk = qbInvoiceIds.slice(i, i + CHUNK);
    const inClause = chunk
      .map((id) => `'${id.replace(/'/g, "''")}'`)
      .join(",");
    const data = await qboQuery<{
      QueryResponse: { Invoice?: QboInvoiceWithLink[] };
    }>({
      query: `SELECT * FROM Invoice WHERE Id IN (${inClause})`,
      include: ["invoiceLink"],
    });
    for (const inv of data.QueryResponse.Invoice ?? []) {
      if (inv.Id && inv.InvoiceLink) {
        map.set(inv.Id, inv.InvoiceLink);
      }
    }
  }
  return map;
}

type QboPaymentRow = {
  Id: string;
  PaymentRefNum?: string;
  TxnDate?: string;
  TotalAmt?: number;
  UnappliedAmt?: number;
};

// Payments whose money isn't (fully) applied to an invoice — QBO keeps the
// remainder as customer credit (Payment.UnappliedAmt). The statement lists
// them alongside credit memos so the net amount due matches QBO (operator
// 2026-12-16). UnappliedAmt isn't a filterable query field, so filter here.
// qbId is namespaced "payment:<Id>" so it can never collide with a credit
// memo Id in the book lookup (payments have no book → Feldart).
async function fetchUnappliedPayments(
  qbCustomerId: string,
): Promise<StatementCreditMemoInput[]> {
  const safeId = qbCustomerId.replace(/'/g, "''");
  const data = await qboQuery<{
    QueryResponse: { Payment?: QboPaymentRow[] };
  }>({
    query: `SELECT * FROM Payment WHERE CustomerRef = '${safeId}' ORDERBY TxnDate DESC MAXRESULTS 1000`,
  });
  const rows: StatementCreditMemoInput[] = [];
  for (const p of data.QueryResponse.Payment ?? []) {
    const unapplied = Math.round((p.UnappliedAmt ?? 0) * 100) / 100;
    if (unapplied <= 0) continue;
    rows.push({
      kind: "payment",
      qbId: `payment:${p.Id}`,
      docNumber: p.PaymentRefNum ?? null,
      txnDate: p.TxnDate ?? null,
      balance: unapplied,
      description:
        p.TotalAmt !== undefined && Math.abs(p.TotalAmt - unapplied) > 0.005
          ? `${formatMoney(unapplied)} of ${formatMoney(p.TotalAmt)} not yet applied`
          : null,
    });
  }
  return rows;
}

/**
 * Everything that counts as available credit on a statement: open credit
 * memos + unapplied payments. Shared by send, attach, and both preview
 * routes so every surface shows the same net amount.
 */
export async function fetchStatementCredits(
  qbCustomerId: string,
): Promise<StatementCreditMemoInput[]> {
  const [memos, payments] = await Promise.all([
    fetchUnappliedCreditMemos(qbCustomerId),
    fetchUnappliedPayments(qbCustomerId),
  ]);
  return [...memos, ...payments];
}

// Customer-scoped unapplied-credit-memo query. Pulls everything with a
// non-zero remaining balance for the given QB customer id; QBO filters
// the rest server-side so this is a single round-trip. Returns the
// shape consumed by the PDF renderer.
async function fetchUnappliedCreditMemos(
  qbCustomerId: string,
): Promise<StatementCreditMemoInput[]> {
  const safeId = qbCustomerId.replace(/'/g, "''");
  const data = await qboQuery<{
    QueryResponse: { CreditMemo?: QboCreditMemoRow[] };
  }>({
    query: `SELECT * FROM CreditMemo WHERE CustomerRef = '${safeId}' AND Balance > '0'`,
  });
  const rows: StatementCreditMemoInput[] = [];
  for (const cm of data.QueryResponse.CreditMemo ?? []) {
    rows.push({
      qbId: cm.Id,
      docNumber: cm.DocNumber ?? null,
      txnDate: cm.TxnDate ?? null,
      balance: cm.Balance ?? 0,
      description: cm.CustomerMemo?.value ?? cm.PrivateNote ?? null,
    });
  }
  return rows;
}

// CSV-join helper for To/CC/BCC fields. Filters out null/empty/dupes
// (case-insensitive). Returns null when the result is empty so the
// gmail/send layer can omit the header rather than rendering "Cc: ".
function joinAddresses(addrs: (string | null | undefined)[]): string | null {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const a of addrs) {
    if (!a) continue;
    const trimmed = a.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(trimmed);
  }
  return out.length ? out.join(", ") : null;
}

function parseAmount(v: string | number | null | undefined): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function calcOverdue(opens: Invoice[], now: Date): number {
  const today = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
  let total = 0;
  for (const inv of opens) {
    if (!inv.dueDate) continue;
    // Drizzle returns `date` columns as Date | null. Normalize to a
    // YYYY-MM-DD string locally rather than reaching for a shared
    // helper; the calc is small enough.
    let dueIso: string | null = null;
    if (inv.dueDate instanceof Date) {
      if (!Number.isNaN(inv.dueDate.getTime())) {
        dueIso = inv.dueDate.toISOString().slice(0, 10);
      }
    } else {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(inv.dueDate);
      dueIso = m ? `${m[1]}-${m[2]}-${m[3]}` : inv.dueDate;
    }
    if (!dueIso) continue;
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dueIso);
    if (!m) continue;
    const due = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z`);
    if (due.getTime() < today.getTime()) {
      total += parseAmount(inv.balance);
    }
  }
  return Math.round(total * 100) / 100;
}

// The statement email must quote the SAME total as the PDF it carries: the
// sum of the in-scope open invoices. buildTemplateVars' open_balance is the
// QBO customer-level balance, which nets off unapplied credits (and spans
// both books), so it can disagree with the attached statement — the credit
// story already lives in overdue_balance/overdue_credit_note, which stay
// untouched. Shared by the send path and the dialog-prefill preview.
export function withStatementOpenBalance<
  V extends { open_balance: string },
>(vars: V, openInvoices: Array<{ balance: string | null }>): V {
  const total = openInvoices.reduce(
    (acc, r) => acc + parseAmount(r.balance),
    0,
  );
  return { ...vars, open_balance: formatMoney(Math.round(total * 100) / 100) };
}

// Build the WHERE conditions that select a customer's open invoices for
// a statement: customer match + positive balance + origin book. Origin is
// required — there is no blended (all-books) statement query. Shared by
// the send path and both preview routes so the preview always shows
// exactly what the send would include. Extracted as a pure helper so the
// origin filter is unit-testable without a live DB (see send.test.ts).
export function buildOpenInvoiceConditions(
  customerId: string,
  origin: "feldart" | "tj",
) {
  return and(
    eq(invoices.customerId, customerId),
    gt(invoices.balance, "0"),
    eq(invoices.origin, origin),
  );
}

// Invoice scope for a statement of ANY origin, including "both" (no
// origin filter — the per-book split happens downstream). Preview
// routes use this so their counts/totals agree with the send.
export function buildStatementScopeConditions(
  customerId: string,
  origin: StatementOrigin,
) {
  if (origin === "both") {
    return and(
      eq(invoices.customerId, customerId),
      gt(invoices.balance, "0"),
    );
  }
  return buildOpenInvoiceConditions(customerId, origin);
}

// Auto-upgrade rule (operator 2026-07-14): a FELDART-scoped statement
// for a customer who also holds an open TJ balance upgrades to the
// combined "both" statement, so the customer always sees their whole
// position on one document. Explicit TJ sends stay TJ-only; "both"
// passes through. Callers that already know the answer (the dialog
// passes the upgraded origin so its preview matches) still go through
// this on send as the enforcement chokepoint.
export async function resolveEffectiveOrigin(
  customerId: string,
  requested: StatementOrigin,
): Promise<StatementOrigin> {
  if (requested !== "feldart") return requested;
  const tjRows = await db
    .select({ id: invoices.id })
    .from(invoices)
    .where(buildOpenInvoiceConditions(customerId, "tj"))
    .limit(1);
  return tjRows.length > 0 ? "both" : "feldart";
}

// The individual books a statement scope covers, in render order —
// Feldart box first, TJ box second on a combined statement.
export function booksForOrigin(
  origin: StatementOrigin,
): ("feldart" | "tj")[] {
  return origin === "both" ? ["feldart", "tj"] : [origin];
}

// Load a customer's open invoices for each book in scope, issue-date
// ordered within the book. Shared by send + attach + the pdf-preview
// route so every surface slices the books identically.
export async function loadOpenInvoicesByBook(
  customerId: string,
  origin: StatementOrigin,
): Promise<Map<"feldart" | "tj", Invoice[]>> {
  const out = new Map<"feldart" | "tj", Invoice[]>();
  for (const book of booksForOrigin(origin)) {
    const rows = await db
      .select()
      .from(invoices)
      .where(buildOpenInvoiceConditions(customerId, book))
      .orderBy(asc(invoices.issueDate));
    out.set(book, rows);
  }
  return out;
}

// Split unapplied QBO credit memos by book via the synced
// credit_memos.origin column (qb_credit_memo_id ↔ QBO Id). Memos the
// sync hasn't classified yet fall back to feldart — same default the
// sync applies. NOTE: this also means single-book statements now only
// show THAT book's credits; previously a TJ statement would list
// Feldart credits too (latent origin-split gap, flagged to operator
// 2026-07-14).
// Unapplied payments carry no book: they go to `paymentBook` (the
// statement's own book for a single-book TJ statement, else Feldart).
export async function scopeCreditMemosByBook(
  rows: StatementCreditMemoInput[],
  paymentBook: "feldart" | "tj" = "feldart",
): Promise<Map<"feldart" | "tj", StatementCreditMemoInput[]>> {
  const out = new Map<"feldart" | "tj", StatementCreditMemoInput[]>([
    ["feldart", []],
    ["tj", []],
  ]);
  if (rows.length === 0) return out;
  const originByQbId = new Map<string, "feldart" | "tj">();
  const memoIds = rows.filter((r) => r.kind !== "payment").map((r) => r.qbId);
  const dbRows = memoIds.length === 0 ? [] : await db
    .select({
      qbCreditMemoId: creditMemosTable.qbCreditMemoId,
      origin: creditMemosTable.origin,
    })
    .from(creditMemosTable)
    .where(
      inArray(
        creditMemosTable.qbCreditMemoId,
        memoIds,
      ),
    );
  for (const r of dbRows) originByQbId.set(r.qbCreditMemoId, r.origin);
  for (const row of rows) {
    const book = row.kind === "payment" ? paymentBook : (originByQbId.get(row.qbId) ?? "feldart");
    out.get(book)!.push(row);
  }
  return out;
}

// Assemble the per-book PDF sections for a "both" statement. Returns
// undefined for single-book scopes (the renderer then produces the
// classic layout). Books with nothing to show are dropped — a customer
// picked as "both" whose TJ book cleared since renders a clean
// single-box statement rather than an empty TJ table.
export function buildBookSections(
  origin: StatementOrigin,
  invoicesByBook: Map<"feldart" | "tj", Invoice[]>,
  creditsByBook: Map<"feldart" | "tj", StatementCreditMemoInput[]>,
  hydrate: (inv: Invoice) => StatementInvoiceInput,
): StatementBookInput[] | undefined {
  if (origin !== "both") return undefined;
  return booksForOrigin(origin)
    .map((book) => ({
      label: BOOK_LABELS[book],
      summaryLabel: BOOK_SUMMARY_LABELS[book],
      openInvoices: (invoicesByBook.get(book) ?? []).map(hydrate),
      creditMemos: creditsByBook.get(book) ?? [],
    }))
    .filter((b) => b.openInvoices.length > 0 || b.creditMemos.length > 0);
}

// Public entry point. Loads everything, fires QBO + Gmail, persists the
// statement_sends row + activity + audit log, returns the result. All
// failure modes throw a SendStatementError; the route layer catches
// and maps to HTTP statuses.
// Build the statement PDF WITHOUT sending it — for attaching to another
// email (the agent's chase/check-in sends with attachStatement). Reuses
// the same module-private assembly steps as sendStatement (invoice
// scoping, QBO links, credit memos, settings, atomic statement number)
// so the attached document is identical to a sent one. Throws
// SendStatementError with the same codes on failure.
export async function buildStatementPdfAttachment(
  customerId: string,
  requestedOrigin: StatementOrigin = "feldart",
): Promise<{ buffer: Buffer; filename: string; statementNumber: number }> {
  const now = new Date();
  const customerRows = await db
    .select()
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  const customer = customerRows[0];
  if (!customer) {
    throw new SendStatementError(
      "customer_not_found",
      `customer ${customerId} not found`,
    );
  }
  if (!customer.qbCustomerId) {
    throw new SendStatementError(
      "qbo_failed",
      `customer ${customerId} is not linked to a QBO customer; sync first`,
    );
  }

  // Same auto-upgrade rule as sendStatement — an agent-attached feldart
  // statement for a customer with an open TJ balance goes out combined.
  const origin = await resolveEffectiveOrigin(customerId, requestedOrigin);

  const invoicesByBook = await loadOpenInvoicesByBook(customerId, origin);
  const openInvoices = booksForOrigin(origin).flatMap(
    (b) => invoicesByBook.get(b) ?? [],
  );
  if (openInvoices.length === 0) {
    throw new SendStatementError("no_open_invoices", "no open invoices to attach");
  }
  if (openInvoices.length > MAX_INVOICES_PER_SEND) {
    throw new SendStatementError(
      "too_many_invoices",
      `too many open invoices (${openInvoices.length}); cap is ${MAX_INVOICES_PER_SEND}`,
    );
  }

  const qbInvoiceIds = openInvoices.map((i) => i.qbInvoiceId);
  let invoiceLinks: Map<string, string>;
  let creditMemos: StatementCreditMemoInput[];
  let settings: AppSettingsMap;
  try {
    [invoiceLinks, creditMemos, settings] = await Promise.all([
      fetchInvoiceLinks(qbInvoiceIds),
      fetchStatementCredits(customer.qbCustomerId),
      loadAppSettings(),
    ]);
  } catch (err) {
    if (err instanceof SendStatementError) throw err;
    throw new SendStatementError(
      "qbo_failed",
      err instanceof Error ? err.message : "QBO lookup failed",
    );
  }
  const creditsByBook = await scopeCreditMemosByBook(creditMemos, origin === "tj" ? "tj" : "feldart");
  const scopedCreditMemos = booksForOrigin(origin).flatMap(
    (b) => creditsByBook.get(b) ?? [],
  );

  const statementNumber = await allocateNextStatementNumber();
  const hydrate = (inv: Invoice): StatementInvoiceInput => ({
    ...inv,
    invoiceLink: invoiceLinks.get(inv.qbInvoiceId) ?? null,
  });
  const statementInvoices = openInvoices.map(hydrate);
  const books = buildBookSections(origin, invoicesByBook, creditsByBook, hydrate);
  const buffer = await renderStatementPdf({
    customer,
    openInvoices: statementInvoices,
    creditMemos: scopedCreditMemos,
    settings,
    statementNumber,
    generatedAt: now,
    books,
  });
  // Same filename shape as a directly-sent statement.
  const safeName = customer.displayName.replace(/[^a-z0-9 _-]/gi, "").trim();
  return {
    buffer,
    filename: `Statement_${safeName}_${statementNumber}.pdf`,
    statementNumber,
  };
}

// Bookkeeping for a statement that went out ATTACHED to another email
// (agent chase/check-in). Called by the executor AFTER the carrying
// email actually sent — never at build time, so a failed send can't
// mint a phantom history row. The statement_sends row makes the
// statement visible on the history page; the audit row records the
// carrier. The allocated number stays consumed either way (gaps on
// failed sends are acceptable; duplicate numbers are not).
export async function recordAttachedStatement(input: {
  customerId: string;
  statementNumber: number;
  userId: string;
  sentToEmail: string;
  origin: "feldart" | "tj";
  pdfBytes: number;
  messageId: string;
  threadId: string | null;
}): Promise<void> {
  const statementSendId = nanoid(24);
  await db.insert(statementSends).values({
    id: statementSendId,
    customerId: input.customerId,
    sentAt: new Date(),
    sentByUserId: input.userId,
    sentToEmail: input.sentToEmail,
    statementNumber: input.statementNumber,
    qboResponse: {
      pdfBytes: input.pdfBytes,
      messageId: input.messageId,
      threadId: input.threadId,
      attachedTo: "agent_email",
    },
    statementType: "open_items",
  });
  await db.insert(auditLog).values({
    id: nanoid(24),
    userId: input.userId,
    action: "statement.send",
    entityType: "statement_send",
    entityId: statementSendId,
    before: null,
    after: {
      customerId: input.customerId,
      origin: input.origin,
      to: input.sentToEmail,
      statementNumber: input.statementNumber,
      messageId: input.messageId,
      attachedTo: "agent_email",
    },
  });
}

export async function sendStatement(
  input: ManagerInput,
): Promise<SendStatementResult> {
  const { customerId, userId } = input;
  const now = new Date();

  const customerRows = await db
    .select()
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  const customer = customerRows[0];
  if (!customer) {
    throw new SendStatementError(
      "customer_not_found",
      `customer ${customerId} not found`,
    );
  }
  if (!customer.primaryEmail) {
    throw new SendStatementError(
      "no_primary_email",
      `customer ${customerId} has no primary_email; cannot address the statement`,
    );
  }
  if (!customer.qbCustomerId) {
    throw new SendStatementError(
      "qbo_failed",
      `customer ${customerId} is not linked to a QBO customer; sync first`,
    );
  }

  // Effective scope — a feldart request auto-upgrades to "both" when
  // the customer holds an open TJ balance (operator rule 2026-07-14).
  const origin = await resolveEffectiveOrigin(customerId, input.origin);

  const invoicesByBook = await loadOpenInvoicesByBook(customerId, origin);
  const openInvoices = booksForOrigin(origin).flatMap(
    (b) => invoicesByBook.get(b) ?? [],
  );

  if (openInvoices.length === 0) {
    throw new SendStatementError(
      "no_open_invoices",
      "no open invoices to send",
    );
  }
  if (openInvoices.length > MAX_INVOICES_PER_SEND) {
    throw new SendStatementError(
      "too_many_invoices",
      `too many open invoices (${openInvoices.length}); cap is ${MAX_INVOICES_PER_SEND}`,
    );
  }

  // Fail fast before any QBO/Gmail work if the seed slug is missing.
  const templateRows = await db
    .select()
    .from(emailTemplates)
    .where(eq(emailTemplates.slug, STATEMENT_TEMPLATE_SLUG))
    .limit(1);
  const template = templateRows[0];
  if (!template) {
    throw new SendStatementError(
      "template_not_found",
      `email template '${STATEMENT_TEMPLATE_SLUG}' not found — run scripts/seed-email-templates.ts`,
    );
  }

  // InvoiceLinks + credit memos are independent QBO calls; user-name +
  // app-settings are local DB reads. Run them all in parallel — the
  // slowest path is whichever QBO call takes longest.
  const qbInvoiceIds = openInvoices.map((i) => i.qbInvoiceId);
  let invoiceLinks: Map<string, string>;
  let creditMemos: StatementCreditMemoInput[];
  let userName: string | null;
  let settings: AppSettingsMap;
  try {
    [invoiceLinks, creditMemos, userName, settings] = await Promise.all([
      fetchInvoiceLinks(qbInvoiceIds),
      fetchStatementCredits(customer.qbCustomerId),
      loadUserName(userId),
      loadAppSettings(),
    ]);
  } catch (err) {
    if (err instanceof SendStatementError) throw err;
    throw new SendStatementError(
      "qbo_failed",
      err instanceof Error ? err.message : "QBO lookup failed",
    );
  }

  // Atomically allocate the next statement number. MySQL has no
  // RETURNING; we wrap a SELECT...FOR UPDATE + UPDATE in a transaction
  // so concurrent sends never collide on the same number. If the row
  // doesn't exist yet (fresh install) we seed it at 1 and use that.
  let statementNumber: number;
  try {
    statementNumber = await allocateNextStatementNumber();
  } catch (err) {
    log.error({ err, customerId }, "statement number allocation failed");
    throw new SendStatementError(
      "send_failed",
      err instanceof Error
        ? `statement number allocation failed: ${err.message}`
        : "statement number allocation failed",
    );
  }

  // Scope the QBO credit memos to the requested book(s) via the synced
  // origin classification, then hydrate the open invoices with their
  // QBO Pay-now URLs (where available) for the PDF renderer.
  const creditsByBook = await scopeCreditMemosByBook(creditMemos, origin === "tj" ? "tj" : "feldart");
  const scopedCreditMemos = booksForOrigin(origin).flatMap(
    (b) => creditsByBook.get(b) ?? [],
  );
  const hydrate = (inv: Invoice): StatementInvoiceInput => ({
    ...inv,
    invoiceLink: invoiceLinks.get(inv.qbInvoiceId) ?? null,
  });
  const statementInvoices = openInvoices.map(hydrate);
  const books = buildBookSections(
    origin,
    invoicesByBook,
    creditsByBook,
    hydrate,
  );

  // Build the email subject + body. The template's {{statement_table}}
  // placeholder is now resolved to an empty string — the table lives
  // inside the attached PDF, the email body is short prose only.
  const baseVars = withStatementOpenBalance(
    buildTemplateVars({
      customer: {
        displayName: customer.displayName,
        primaryEmail: customer.primaryEmail,
        balance: customer.balance,
        overdueBalance: customer.overdueBalance,
        unappliedCreditBalance: customer.unappliedCreditBalance,
      },
      openInvoices,
      user: { name: userName },
      now,
    }),
    openInvoices,
  );
  // Defaults from the template; operator overrides win when provided.
  const renderedSubject =
    input.overrides?.subject ??
    renderTemplate(template.subject, baseVars);
  const rawBody =
    input.overrides?.body ??
    renderTemplate(template.body, {
      ...baseVars,
      statement_table: "",
    });
  // If the operator's edit ended up as plain text (no HTML tags),
  // wrap newlines into <p> blocks so the email renders as
  // paragraphs in the recipient's mail client. Already-HTML bodies
  // are left alone — the template seed uses <p> tags.
  // HTML bodies pass through as-is; bare-newline line breaks (e.g. an
  // operator-pasted invoice list) are preserved at the send chokepoint
  // (sendEmail -> bridgeContentNewlines), so they're handled for every send
  // path, not just statements. Plain-text bodies are wrapped to paragraphs.
  const renderedBody = looksLikeHtml(rawBody)
    ? rawBody
    : plainTextToHtml(rawBody);

  // Render the single Statement.pdf — replaces the per-invoice PDF
  // attach loop in the previous flow. The renderer reads the logo from
  // disk; if it's missing we silently skip rather than crashing the
  // send.
  let pdfBuffer: Buffer;
  try {
    pdfBuffer = await renderStatementPdf({
      customer,
      openInvoices: statementInvoices,
      creditMemos: scopedCreditMemos,
      settings,
      statementNumber,
      generatedAt: now,
      books,
    });
  } catch (err) {
    log.error(
      { err, customerId, statementNumber },
      "statement PDF render failed",
    );
    throw new SendStatementError(
      "render_failed",
      err instanceof Error
        ? `statement PDF render failed: ${err.message}`
        : "statement PDF render failed",
    );
  }

  // Recipients resolved through the per-channel helper. The
  // statement_to_emails / cc / bcc arrays on the customer record are
  // the source of truth; tag rules + the global statement_bcc_email
  // setting layer on top.
  const resolved = await resolveRecipients("statement", {
    primaryEmail: customer.primaryEmail,
    billingEmails: customer.billingEmails,
    invoiceToEmails: customer.invoiceToEmails,
    invoiceCcEmails: customer.invoiceCcEmails,
    invoiceBccEmails: customer.invoiceBccEmails,
    statementToEmails: customer.statementToEmails,
    statementCcEmails: customer.statementCcEmails,
    statementBccEmails: customer.statementBccEmails,
    tags: customer.tags,
  });
  // Statement send historically takes a single TO string. Join the
  // array — sendEmail forwards it to Gmail which understands
  // comma-separated TO. Fall back to primary_email so a customer
  // with no statement_to_emails still gets a delivery (legacy path).
  // Operator overrides win when provided (the dialog passes the
  // current chip values as comma-joined strings).
  const to =
    input.overrides?.to ??
    (resolved.to.length > 0
      ? resolved.to.join(", ")
      : customer.primaryEmail);
  const cc =
    input.overrides?.cc ??
    (resolved.cc.length > 0 ? resolved.cc.join(", ") : null);
  let bcc: string | null;
  if (input.overrides?.bcc !== undefined) {
    bcc = input.overrides.bcc.length > 0 ? input.overrides.bcc : null;
  } else {
    const configuredBcc = settings.statement_bcc_email?.trim() ?? "";
    const tagBcc = resolved.bcc;
    const allBcc = [
      ...(configuredBcc ? [configuredBcc] : []),
      ...tagBcc,
    ];
    bcc = allBcc.length > 0 ? allBcc.join(", ") : null;
  }

  const filename = `Statement_${sanitizeFilenameSegment(customer.displayName)}_${statementNumber}.pdf`;
  const attachments = [
    {
      filename,
      mimeType: "application/pdf",
      data: pdfBuffer,
    },
  ];

  // Append the operator's user signature + the STATEMENT_ALIAS alias
  // signature to the body. Spec §9 says "never inside modules" — this
  // codebase's statements module IS the orchestrator (no upstream
  // route does the send), so we put the append here, closest to the
  // sendEmail call. userSignatureId === null is the explicit
  // "skip user signature" sentinel from the dialog.
  const finalHtml = await appendSignatures(db, {
    bodyHtml: renderedBody,
    userId,
    aliasEmail: STATEMENT_ALIAS,
    userSignatureId: input.userSignatureId ?? undefined,
    skipUserSignature: input.userSignatureId === null,
  });

  let sendResult: Awaited<ReturnType<typeof sendEmail>>;
  try {
    sendResult = await sendEmail({
      to,
      cc: cc ?? undefined,
      bcc: bcc ?? undefined,
      subject: renderedSubject,
      html: finalHtml,
      text: "(plain text fallback — see HTML)",
      alias: STATEMENT_ALIAS,
      attachments,
      financeSendType: "statement",
    });
  } catch (err) {
    log.error(
      {
        err,
        customerId,
        to,
        cc: cc ?? null,
        invoiceCount: openInvoices.length,
        statementNumber,
      },
      "gmail send failed for statement",
    );
    throw new SendStatementError(
      "send_failed",
      err instanceof Error ? err.message : "send failed",
    );
  }

  const sentAt = new Date();
  const statementSendId = nanoid(24);
  const totalOpenBalance = openInvoices.reduce(
    (acc, r) => acc + parseAmount(r.balance),
    0,
  );
  const totalOverdueBalance = calcOverdue(openInvoices, now);

  await db.insert(statementSends).values({
    id: statementSendId,
    customerId,
    sentAt,
    sentByUserId: userId,
    sentToEmail: to,
    statementNumber,
    qboResponse: {
      invoiceLinkCount: invoiceLinks.size,
      creditMemoCount: scopedCreditMemos.length,
      pdfBytes: pdfBuffer.byteLength,
      messageId: sendResult.messageId,
      threadId: sendResult.threadId,
    },
    statementType: "open_items",
  });

  await db.insert(auditLog).values({
    id: nanoid(24),
    userId,
    action: "statement.send",
    entityType: "statement_send",
    entityId: statementSendId,
    before: null,
    after: {
      customerId,
      origin,
      requestedOrigin: input.origin,
      to,
      cc: cc ?? null,
      bcc,
      subject: renderedSubject,
      alias: STATEMENT_ALIAS,
      messageId: sendResult.messageId,
      threadId: sendResult.threadId,
      statementNumber,
      openInvoiceCount: openInvoices.length,
      totalOpenBalance: formatMoney(totalOpenBalance),
      totalOverdueBalance: formatMoney(totalOverdueBalance),
      creditMemoCount: scopedCreditMemos.length,
      attachmentName: filename,
      attachmentBytes: pdfBuffer.byteLength,
    },
  });

  await recordActivity({
    customerId,
    kind: "qbo_statement_sent",
    source: "user_action",
    userId,
    occurredAt: sentAt,
    subject: renderedSubject,
    refType: "statement_send",
    refId: statementSendId,
    meta: {
      origin,
      requestedOrigin: input.origin,
      to,
      cc: cc ?? null,
      bcc,
      alias: STATEMENT_ALIAS,
      messageId: sendResult.messageId,
      threadId: sendResult.threadId,
      statementNumber,
      openInvoiceCount: openInvoices.length,
      totalOpenBalance,
      totalOverdueBalance,
      creditMemoCount: scopedCreditMemos.length,
      attachmentName: filename,
    },
  });

  log.info(
    {
      statementSendId,
      statementNumber,
      customerId,
      origin,
      requestedOrigin: input.origin,
      userId,
      to,
      cc: cc ?? null,
      bcc,
      messageId: sendResult.messageId,
      openInvoiceCount: openInvoices.length,
      totalOpenBalance,
      totalOverdueBalance,
      attachmentBytes: pdfBuffer.byteLength,
    },
    "statement sent",
  );

  return {
    statementSendId,
    statementNumber,
    sent: { to, cc, bcc },
    openInvoiceCount: openInvoices.length,
    totalOpenBalance: Math.round(totalOpenBalance * 100) / 100,
    totalOverdueBalance,
    sentAt: sentAt.toISOString(),
    messageId: sendResult.messageId,
  };
}

// Sanitize a string for use inside a filename. Keeps alphanumerics,
// underscores, dashes; collapses everything else to "_". Trims leading/
// trailing underscores and clips to 80 chars so the resulting filename
// stays under most email-client display widths.
function sanitizeFilenameSegment(s: string): string {
  const cleaned = s
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned.slice(0, 80) || "customer";
}

// Loose detection — true when the string contains at least one
// HTML-ish tag. Cheap heuristic, not a parse, because we only need
// to decide between "wrap-as-paragraphs" vs "pass-through". An
// operator who pastes a single tag into otherwise-plain text gets
// the pass-through branch; that's deliberate.
function looksLikeHtml(s: string): boolean {
  return /<[a-z][\s\S]*>/i.test(s);
}

// Wrap plain text into paragraph-broken HTML. Blank-line-separated
// chunks become <p>; line breaks within a chunk become <br/>. Mirrors
// the email-send route's body wrapper so operator-edited statement
// bodies render the same way as compose-modal sends.
function plainTextToHtml(s: string): string {
  const escaped = s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const paragraphs = escaped.split(/\n{2,}/);
  return paragraphs
    .map((p) => `<p>${p.replace(/\n/g, "<br/>")}</p>`)
    .join("\n");
}

// Allocate the next statement number atomically. MySQL doesn't have
// RETURNING for UPDATE; we use a transaction with SELECT...FOR UPDATE
// to lock the row, then UPDATE to bump the counter, then return the
// pre-bump value. Auto-seeds the row at 1 if not present.
async function allocateNextStatementNumber(): Promise<number> {
  return db.transaction(async (tx) => {
    // Lock the row.
    const rows = await tx
      .select({ value: appSettings.value })
      .from(appSettings)
      .where(eq(appSettings.key, "statement_number_next"))
      .for("update");
    let current: number;
    if (rows.length === 0) {
      // Seed if missing — first statement on this install. Insert with
      // value=2 so the next allocator returns 2 (we use 1 for this send).
      await tx.insert(appSettings).values({
        key: "statement_number_next",
        value: "2",
      });
      return 1;
    }
    const raw = rows[0]!.value;
    const parsed = parseInt(raw ?? "", 10);
    current = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
    const next = current + 1;
    await tx
      .update(appSettings)
      .set({
        value: String(next),
        updatedAt: sql`CURRENT_TIMESTAMP`,
      })
      .where(eq(appSettings.key, "statement_number_next"));
    return current;
  });
}

// Pull `name` from the auth user so the email signature reflects the
// operator who hit Send. Returns null when missing — buildTemplateVars
// substitutes a neutral team sign-off for {{user_name}}.
async function loadUserName(userId: string): Promise<string | null> {
  const rows = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return rows[0]?.name ?? null;
}
