// QuickBooks Online API client.
//
// Ported from `dashboard/sync-engine.js` (1.0). Differences in 2.0:
//   - Tokens read from `oauth_tokens` (encrypted) instead of qb-tokens.json
//   - Class wraps axios + intuit-oauth, no EventEmitter
//   - 401 → forced-refresh → single retry preserved
//   - getRecentTransactions still batches Payments + Invoices + CreditMemos
//   - All Monday.com calls (getMondayBoardData, updateMondayItem) DROPPED
//   - All Cyc-aware fuzzy matching DROPPED (sync.ts owns customer matching now)

import axios, { type AxiosError, type AxiosInstance } from "axios";
import OAuthClient from "intuit-oauth";
import { env } from "../../lib/env.js";
import {
  forceRefresh as forceTokenRefresh,
  refreshIfNeeded,
  type QbTokens,
} from "./tokens.js";
import type {
  CustomerTransactions,
  OpenInvoice,
  QboCreditMemo,
  QboCustomer,
  QboInvoice,
  QboItem,
  QboPayment,
  QboQueryResponse,
  QboSalesReceipt,
  QboTerm,
} from "./types.js";

const QBO_PROD = "https://quickbooks.api.intuit.com";
const QBO_SANDBOX = "https://sandbox-quickbooks.api.intuit.com";
const QBO_MINOR_VERSION = 65;
const PAGE_SIZE = 1000;

// Window for the suffix-fallback lookup in getInvoicesByDocNumbers. Any
// renamed invoice (e.g., "18303" → "18303-SP") created within this many
// days is findable; older renames fall through silently. 90 days covers
// the longest plausible billing cycle without inflating the response.
const SUFFIX_LOOKBACK_DAYS = 90;

type QboEnvironment = "sandbox" | "production";

export type QboClientConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  realmId: string;
  environment?: QboEnvironment;
};

export function configFromEnv(): QboClientConfig {
  return {
    clientId: env.QB_CLIENT_ID,
    clientSecret: env.QB_CLIENT_SECRET,
    redirectUri: env.QB_REDIRECT_URI,
    realmId: env.QB_REALM_ID,
    environment: "production",
  };
}

export class QboClient {
  private readonly oauth: OAuthClient;
  private readonly http: AxiosInstance;
  private readonly baseUrl: string;
  private readonly config: Required<QboClientConfig>;

  constructor(config: QboClientConfig = configFromEnv()) {
    this.config = {
      environment: "production",
      ...config,
    };
    this.oauth = new OAuthClient({
      clientId: this.config.clientId,
      clientSecret: this.config.clientSecret,
      environment: this.config.environment,
      redirectUri: this.config.redirectUri,
    });
    this.baseUrl =
      this.config.environment === "sandbox" ? QBO_SANDBOX : QBO_PROD;
    this.http = axios.create({ timeout: 30_000 });
  }

  // Loads tokens from DB, refreshes if expiring soon, returns the live
  // access token. Idempotent: safe to call before every request.
  private async getAccessToken(): Promise<string> {
    const tokens = await refreshIfNeeded(this.config.realmId, (current) =>
      this.performRefresh(current),
    );
    return tokens.accessToken;
  }

  // Calls intuit-oauth's refresh endpoint and returns a fresh QbTokens.
  // Wrapped so tokens.ts doesn't need to know about intuit-oauth.
  //
  // The x_refresh_token_expires_in field is CRITICAL. intuit-oauth's
  // setToken() defaults x_refresh_token_expires_in to 0 when not supplied,
  // which causes validateToken() to throw "The Refresh token is invalid"
  // before any HTTP call to Intuit ever happens — a client-side false
  // negative that masquerades as a server rejection. We don't persist
  // refresh-token expiry in our DB, so we pass Intuit's maximum (100
  // days) as a hardcoded value: every successful refresh resets the
  // 100-day window anyway, and we OAuth more often than that. If the
  // chain is genuinely dead, Intuit returns the real error from the
  // HTTP call.
  private async performRefresh(current: QbTokens): Promise<QbTokens> {
    this.oauth.setToken({
      access_token: current.accessToken,
      refresh_token: current.refreshToken,
      realmId: current.realmId,
      token_type: "bearer",
      expires_in: 3600,
      x_refresh_token_expires_in: 100 * 24 * 3600,
    } as Parameters<typeof this.oauth.setToken>[0]);
    const result = await this.oauth.refresh();
    // result.token is typed as `Token | string`. After a successful refresh
    // it is always a Token instance — getJson() returns the raw response
    // body which is the canonical TokenData shape.
    const tokenData = result.getJson() as {
      access_token: string;
      refresh_token: string;
      expires_in?: number;
    };
    const expiresInSec = tokenData.expires_in ?? 3600;
    return {
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token,
      realmId: current.realmId,
      expiresAt: new Date(Date.now() + expiresInSec * 1000),
      scope: current.scope,
    };
  }

  // Forces a refresh ignoring the buffer (used after a 401). Delegates to
  // the single-flight forceRefresh in tokens.ts so concurrent 401s share
  // one refresh attempt — without that, parallel 401s would each fire
  // their own refresh with the same refresh token and Intuit would
  // invalidate the chain.
  private async forceRefresh(): Promise<string> {
    const next = await forceTokenRefresh(this.config.realmId, (current) =>
      this.performRefresh(current),
    );
    return next.accessToken;
  }

  // Fetch a PDF for an invoice or credit memo. QBO returns
  // `application/pdf` directly from /v3/company/{realm}/{kind}/{id}/pdf.
  // We stream the raw bytes back as a Buffer so the caller (route layer)
  // can pipe it into the HTTP response without re-encoding. Same 401 →
  // forceRefresh retry as the query path.
  async getPdf(
    kind: "invoice" | "creditmemo" | "salesreceipt",
    qbId: string,
  ): Promise<Buffer> {
    const url = `${this.baseUrl}/v3/company/${this.config.realmId}/${kind}/${encodeURIComponent(qbId)}/pdf`;
    const accessToken = await this.getAccessToken();
    const doRequest = async (token: string) => {
      return this.http.get<ArrayBuffer>(url, {
        params: { minorversion: QBO_MINOR_VERSION },
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/pdf",
        },
        responseType: "arraybuffer",
      });
    };
    try {
      const response = await doRequest(accessToken);
      return Buffer.from(response.data);
    } catch (err) {
      const axiosErr = err as AxiosError;
      if (axiosErr.response?.status === 401) {
        const fresh = await this.forceRefresh();
        const response = await doRequest(fresh);
        return Buffer.from(response.data);
      }
      throw err;
    }
  }

  // Single QBO query call. Auto-retries:
  //   - 401 → force a token refresh (mid-flight rotation race)
  //   - 429 → backoff up to 3 attempts (per-second rate limit burst)
  private async query<T>(query: string): Promise<QboQueryResponse<T>> {
    const url = `${this.baseUrl}/v3/company/${this.config.realmId}/query`;
    let accessToken = await this.getAccessToken();

    const doRequest = async (token: string) => {
      return this.http.get<QboQueryResponse<T>>(url, {
        params: { query, minorversion: QBO_MINOR_VERSION },
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      });
    };

    const MAX_429_RETRIES = 3;
    for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt++) {
      try {
        const response = await doRequest(accessToken);
        return response.data;
      } catch (err) {
        const axiosErr = err as AxiosError;
        const status = axiosErr.response?.status;
        if (status === 401) {
          accessToken = await this.forceRefresh();
          continue;
        }
        if (status === 429 && attempt < MAX_429_RETRIES) {
          // Exponential backoff: 1s, 2s, 4s.
          const waitMs = 1000 * Math.pow(2, attempt);
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          continue;
        }
        throw err;
      }
    }
    // Unreachable — loop either returns or throws.
    throw new Error("QBO query exhausted retries");
  }

  // Feldart AI qbo_query: one caller-supplied SELECT, already validated by
  // modules/ai-tools/qbo-tools.ts. The query endpoint is GET-only, so it
  // can't change anything in QuickBooks.
  async runReadQuery(query: string): Promise<Record<string, unknown>> {
    const data = await this.query<unknown>(query);
    return (data.QueryResponse ?? {}) as Record<string, unknown>;
  }

  // Feldart AI qbo_report: a named QBO report (ProfitAndLoss, AgedReceivables…)
  // with its query params. Read-only GET, same 401/429 handling as query().
  async getReport(name: string, params: Record<string, string>): Promise<unknown> {
    const url = `${this.baseUrl}/v3/company/${this.config.realmId}/reports/${encodeURIComponent(name)}`;
    let accessToken = await this.getAccessToken();
    for (let attempt = 0; attempt <= 3; attempt++) {
      try {
        const res = await this.http.get<unknown>(url, {
          params: { ...params, minorversion: QBO_MINOR_VERSION },
          headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
        });
        return res.data;
      } catch (err) {
        const status = (err as AxiosError).response?.status;
        if (status === 401) {
          accessToken = await this.forceRefresh();
          continue;
        }
        if (status === 429 && attempt < 3) {
          await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
          continue;
        }
        throw err;
      }
    }
    throw new Error("QBO report exhausted retries");
  }

  // Generic paginated query — STARTPOSITION + MAXRESULTS pattern from 1.0.
  private async queryAll<T>(
    selectFromWhere: string,
    extractor: (r: QboQueryResponse<T>) => T[] | undefined,
  ): Promise<T[]> {
    const all: T[] = [];
    let offset = 1;
    while (true) {
      const q = `${selectFromWhere} STARTPOSITION ${offset} MAXRESULTS ${PAGE_SIZE}`;
      const data = await this.query<T>(q);
      const page = extractor(data) ?? [];
      all.push(...page);
      if (page.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }
    return all;
  }

  // -------- Public API methods (port of 1.0 sync-engine.js) --------

  async getCustomers(): Promise<QboCustomer[]> {
    return this.queryAll<QboCustomer>(
      "SELECT * FROM Customer",
      (r) => r.QueryResponse.Customer,
    );
  }

  async getCustomerById(qbCustomerId: string): Promise<QboCustomer | null> {
    const data = await this.query<QboCustomer>(
      `SELECT * FROM Customer WHERE Id = '${escapeQboLiteral(qbCustomerId)}'`,
    );
    return data.QueryResponse.Customer?.[0] ?? null;
  }

  async getInvoices(): Promise<QboInvoice[]> {
    return this.queryAll<QboInvoice>(
      "SELECT * FROM Invoice",
      (r) => r.QueryResponse.Invoice,
    );
  }

  async getPayments(): Promise<QboPayment[]> {
    return this.queryAll<QboPayment>(
      "SELECT * FROM Payment",
      (r) => r.QueryResponse.Payment,
    );
  }

  async getPaymentsForCustomer(qbCustomerId: string): Promise<QboPayment[]> {
    return this.queryAll<QboPayment>(
      `SELECT * FROM Payment WHERE CustomerRef = '${escapeQboLiteral(qbCustomerId)}'`,
      (r) => r.QueryResponse.Payment,
    );
  }

  async getCreditMemos(): Promise<QboCreditMemo[]> {
    return this.queryAll<QboCreditMemo>(
      "SELECT * FROM CreditMemo",
      (r) => r.QueryResponse.CreditMemo,
    );
  }

  // Open invoices = Balance > 0. Used by overdue calculation + chase logic.
  // 1.0's `getOpenInvoices(customerId?)` — keep the optional customer scope.
  async getOpenInvoices(customerId?: string): Promise<Record<string, OpenInvoice[]>> {
    const where = customerId
      ? `Balance > '0' AND CustomerRef = '${escapeQboLiteral(customerId)}'`
      : `Balance > '0'`;
    const invoices = await this.queryAll<QboInvoice>(
      `SELECT * FROM Invoice WHERE ${where}`,
      (r) => r.QueryResponse.Invoice,
    );

    const byCustomer: Record<string, OpenInvoice[]> = {};
    for (const inv of invoices) {
      const custId = inv.CustomerRef?.value;
      if (!custId) continue;
      if (!byCustomer[custId]) byCustomer[custId] = [];
      byCustomer[custId].push({
        date: inv.TxnDate ?? null,
        amount: inv.TotalAmt ?? 0,
        balance: inv.Balance ?? 0,
        docNumber: inv.DocNumber ?? null,
        dueDate: inv.DueDate ?? null,
        qbInvoiceId: inv.Id,
      });
    }

    // Sort ascending — oldest unpaid first (matches 1.0 contract).
    for (const custId of Object.keys(byCustomer)) {
      byCustomer[custId]!.sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
    }
    return byCustomer;
  }

  // Recent transactions in bulk (3 calls instead of 2 per customer).
  // Returns map keyed by QBO customer Id, sorted descending by date.
  async getRecentTransactions(
    lookbackDays = 90,
  ): Promise<Record<string, CustomerTransactions>> {
    const cutoff = isoDate(daysAgo(lookbackDays));

    const [payments, invoices, creditMemos] = await Promise.all([
      this.queryAll<QboPayment>(
        `SELECT * FROM Payment WHERE TxnDate >= '${cutoff}'`,
        (r) => r.QueryResponse.Payment,
      ),
      this.queryAll<QboInvoice>(
        `SELECT * FROM Invoice WHERE TxnDate >= '${cutoff}'`,
        (r) => r.QueryResponse.Invoice,
      ),
      this.queryAll<QboCreditMemo>(
        `SELECT * FROM CreditMemo WHERE TxnDate >= '${cutoff}'`,
        (r) => r.QueryResponse.CreditMemo,
      ),
    ]);

    const byCustomer: Record<string, CustomerTransactions> = {};
    const ensure = (custId: string): CustomerTransactions => {
      if (!byCustomer[custId]) {
        byCustomer[custId] = { payments: [], invoices: [], creditMemos: [] };
      }
      return byCustomer[custId];
    };

    for (const p of payments) {
      const custId = p.CustomerRef?.value;
      if (!custId) continue;
      ensure(custId).payments.push({
        date: p.TxnDate ?? null,
        amount: p.TotalAmt ?? 0,
        docNumber: p.DocNumber ?? null,
      });
    }
    for (const inv of invoices) {
      const custId = inv.CustomerRef?.value;
      if (!custId) continue;
      ensure(custId).invoices.push({
        date: inv.TxnDate ?? null,
        amount: inv.TotalAmt ?? 0,
        balance: inv.Balance ?? 0,
        docNumber: inv.DocNumber ?? null,
        dueDate: inv.DueDate ?? null,
      });
    }
    for (const cm of creditMemos) {
      const custId = cm.CustomerRef?.value;
      if (!custId) continue;
      ensure(custId).creditMemos.push({
        date: cm.TxnDate ?? null,
        amount: cm.TotalAmt ?? 0,
        docNumber: cm.DocNumber ?? null,
      });
    }

    const cmpDesc = (a: { date: string | null }, b: { date: string | null }) =>
      (b.date ?? "").localeCompare(a.date ?? "");
    for (const bucket of Object.values(byCustomer)) {
      bucket.payments.sort(cmpDesc);
      bucket.invoices.sort(cmpDesc);
      bucket.creditMemos.sort(cmpDesc);
    }
    return byCustomer;
  }

  async getTerms(): Promise<QboTerm[]> {
    return this.queryAll<QboTerm>(
      "SELECT * FROM Term",
      (r) => r.QueryResponse.Term,
    );
  }

  async getInvoiceByDocNumber(docNumber: string): Promise<QboInvoice | null> {
    const data = await this.query<QboInvoice>(
      `SELECT * FROM Invoice WHERE DocNumber = '${escapeQboLiteral(docNumber)}'`,
    );
    return data.QueryResponse.Invoice?.[0] ?? null;
  }

  // Batch lookup of invoices by DocNumber. One QBO query instead of N. Returns
  // a Map keyed by the *requested* DocNumber for O(1) per-row access. Two
  // passes: first an exact-match IN(), then for any docs that didn't match,
  // a LIKE-based fallback to catch suffixed variants ("18303" → "18303-SP")
  // so renamed invoices stay findable.
  async getInvoicesByDocNumbers(
    docNumbers: string[],
  ): Promise<Map<string, QboInvoice>> {
    const result = new Map<string, QboInvoice>();
    const unique = Array.from(new Set(docNumbers.filter((d) => d && d.length > 0)));
    if (unique.length === 0) return result;

    // Pass 1: exact match. Conservative chunk size (each entry ~10 chars +
    // quoting/comma, 200 fits comfortably under QBO's query length cap).
    const CHUNK = 200;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const inClause = chunk
        .map((d) => `'${escapeQboLiteral(d)}'`)
        .join(",");
      // MAXRESULTS is REQUIRED, not decorative: QBO caps a query at 100
      // rows when it is omitted, so a full 200-entry chunk would silently
      // return only its first half and the rest would render as "No QB
      // invoice". Chunk is 200, so 1000 is a safe ceiling.
      const data = await this.query<QboInvoice>(
        `SELECT * FROM Invoice WHERE DocNumber IN (${inClause}) MAXRESULTS 1000`,
      );
      for (const inv of data.QueryResponse.Invoice ?? []) {
        if (inv.DocNumber) result.set(inv.DocNumber, inv);
      }
    }

    // Pass 2: for any base DocNumbers that didn't exact-match, look for
    // suffixed variants. Example: caller asked for "18303" but the QBO
    // invoice was renamed to "18303-SP" after a prior special-offer send.
    // QBO's query language doesn't support OR between LIKE clauses (and
    // there's no IN-with-LIKE), so the only options would be N individual
    // LIKE queries (one per unmatched docNumber) or one bulk fetch +
    // client-side filter. The bulk fetch wins by a wide margin: a single
    // ~90-day window typically pulls fewer than 1000 invoices, which is
    // cheap to iterate, vs. firing 30+ LIKE queries on every /today.
    const unmatched = unique.filter((d) => !result.has(d));
    if (unmatched.length > 0) {
      const since = new Date();
      since.setDate(since.getDate() - SUFFIX_LOOKBACK_DAYS);
      const sinceISO = since.toISOString().slice(0, 10);
      const data = await this.query<QboInvoice>(
        `SELECT * FROM Invoice WHERE TxnDate >= '${sinceISO}' MAXRESULTS 1000`,
      );
      for (const inv of data.QueryResponse.Invoice ?? []) {
        if (!inv.DocNumber) continue;
        const base = unmatched.find((d) =>
          inv.DocNumber!.startsWith(d + "-"),
        );
        if (base && !result.has(base)) result.set(base, inv);
      }
    }
    return result;
  }

  async getInvoiceById(invoiceId: string): Promise<QboInvoice | null> {
    const data = await this.query<QboInvoice>(
      `SELECT * FROM Invoice WHERE Id = '${escapeQboLiteral(invoiceId)}'`,
    );
    return data.QueryResponse.Invoice?.[0] ?? null;
  }

  // Fetches all invoices for a given customer, sorted descending by date
  // (most recent first). Used by the returns module to find the most recent
  // invoice containing a specific item. We query by customer only and filter
  // client-side by item — the QBO query DSL does not reliably support
  // Line.SalesItemLineDetail.ItemRef across all minor versions, so a
  // client-side filter on the per-customer invoice set is more portable.
  //
  // The per-customer invoice count for a typical account is on the order of
  // tens to low hundreds, well within the PAGE_SIZE = 1000 ceiling, so this
  // is one QBO call in the common case.
  async findInvoicesForCustomer(customerId: string): Promise<QboInvoice[]> {
    return this.queryAll<QboInvoice>(
      `SELECT * FROM Invoice WHERE CustomerRef = '${escapeQboLiteral(customerId)}' ORDERBY TxnDate DESC`,
      (r) => r.QueryResponse.Invoice,
    );
  }

  // POST to /invoice/{id}/send — QBO emails the invoice to the customer's
  // BillEmail (or PrimaryEmailAddr fallback). Optional sendToEmail overrides.
  // Returns the updated invoice with EmailStatus="EmailSent". 401 → forced
  // refresh → single retry.
  async sendInvoiceEmail(
    invoiceId: string,
    sendToEmail?: string,
  ): Promise<QboInvoice> {
    const url = `${this.baseUrl}/v3/company/${this.config.realmId}/invoice/${encodeURIComponent(invoiceId)}/send`;
    const accessToken = await this.getAccessToken();

    const doRequest = async (token: string) => {
      return this.http.post<{ Invoice: QboInvoice }>(url, "", {
        params: {
          minorversion: QBO_MINOR_VERSION,
          ...(sendToEmail ? { sendTo: sendToEmail } : {}),
        },
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          // Intuit's /send endpoint requires this exact content-type even
          // though the body is empty. Skipping it produces a 415.
          "Content-Type": "application/octet-stream",
        },
      });
    };

    try {
      const response = await doRequest(accessToken);
      return response.data.Invoice;
    } catch (err) {
      const axiosErr = err as AxiosError;
      if (axiosErr.response?.status === 401) {
        const fresh = await this.forceRefresh();
        const response = await doRequest(fresh);
        return response.data.Invoice;
      }
      throw err;
    }
  }

  // Sparse Invoice update. Caller passes a body with Id + SyncToken + sparse:true
  // and the fields to mutate. QBO replies with the updated Invoice (new
  // SyncToken). 401 → forced refresh → single retry, same as query().
  async updateInvoice(payload: object): Promise<QboInvoice> {
    const url = `${this.baseUrl}/v3/company/${this.config.realmId}/invoice`;
    const accessToken = await this.getAccessToken();

    const doRequest = async (token: string) => {
      return this.http.post<{ Invoice: QboInvoice }>(url, payload, {
        params: { minorversion: QBO_MINOR_VERSION },
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
      });
    };

    try {
      const response = await doRequest(accessToken);
      return response.data.Invoice;
    } catch (err) {
      const axiosErr = err as AxiosError;
      if (axiosErr.response?.status === 401) {
        const fresh = await this.forceRefresh();
        const response = await doRequest(fresh);
        return response.data.Invoice;
      }
      throw err;
    }
  }

  // Create a new Invoice. Same POST /invoice endpoint as updateInvoice — QBO
  // treats a body without Id/SyncToken as a create. Kept as its own method so
  // call sites read as what they are.
  async createInvoice(payload: object): Promise<QboInvoice> {
    if ("Id" in payload || "SyncToken" in payload) {
      throw new Error("createInvoice payload must not carry Id/SyncToken");
    }
    return this.updateInvoice(payload);
  }

  // Void an Invoice in QBO. POST /invoice?operation=void with { Id, SyncToken }.
  // QBO zeroes the balance and stamps the doc Voided (it stays in the ledger,
  // unlike a delete). Returns the voided Invoice (new SyncToken). 401 → forced
  // refresh → single retry, same as updateInvoice.
  async voidInvoice(id: string, syncToken: string): Promise<QboInvoice> {
    const url = `${this.baseUrl}/v3/company/${this.config.realmId}/invoice`;
    const accessToken = await this.getAccessToken();
    const body = { Id: id, SyncToken: syncToken };

    const doRequest = async (token: string) => {
      return this.http.post<{ Invoice: QboInvoice }>(url, body, {
        params: { minorversion: QBO_MINOR_VERSION, operation: "void" },
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
      });
    };

    try {
      const response = await doRequest(accessToken);
      return response.data.Invoice;
    } catch (err) {
      const axiosErr = err as AxiosError;
      if (axiosErr.response?.status === 401) {
        const fresh = await this.forceRefresh();
        const response = await doRequest(fresh);
        return response.data.Invoice;
      }
      throw err;
    }
  }

  // -------- SalesReceipt API ---------------------------------------------
  // Shopify-pipeline orders that are paid upfront create a SalesReceipt
  // (not Invoice) in QBO. Same /send endpoint shape and same per-document
  // BillEmail/Cc/Bcc fields as Invoice — the API surface is symmetric.

  async getSalesReceiptsByDocNumbers(
    docNumbers: string[],
  ): Promise<Map<string, QboSalesReceipt>> {
    const result = new Map<string, QboSalesReceipt>();
    const unique = Array.from(
      new Set(docNumbers.filter((d) => d && d.length > 0)),
    );
    if (unique.length === 0) return result;
    const CHUNK = 200;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const inClause = chunk
        .map((d) => `'${escapeQboLiteral(d)}'`)
        .join(",");
      // See getInvoicesByDocNumbers: without MAXRESULTS, QBO returns at
      // most 100 rows. Chunk is 200, so 1000 is a safe ceiling.
      const data = await this.query<QboSalesReceipt>(
        `SELECT * FROM SalesReceipt WHERE DocNumber IN (${inClause}) MAXRESULTS 1000`,
      );
      for (const sr of data.QueryResponse.SalesReceipt ?? []) {
        if (sr.DocNumber) result.set(sr.DocNumber, sr);
      }
    }
    return result;
  }

  // Every SalesReceipt for a customer, newest first — the paid-upfront
  // counterpart of findInvoicesForCustomer (returns lookups need both).
  async findSalesReceiptsForCustomer(customerId: string): Promise<QboSalesReceipt[]> {
    return this.queryAll<QboSalesReceipt>(
      `SELECT * FROM SalesReceipt WHERE CustomerRef = '${escapeQboLiteral(customerId)}' ORDERBY TxnDate DESC`,
      (r) => r.QueryResponse.SalesReceipt,
    );
  }

  async getSalesReceiptById(
    salesReceiptId: string,
  ): Promise<QboSalesReceipt | null> {
    const data = await this.query<QboSalesReceipt>(
      `SELECT * FROM SalesReceipt WHERE Id = '${escapeQboLiteral(salesReceiptId)}'`,
    );
    return data.QueryResponse.SalesReceipt?.[0] ?? null;
  }

  // Sparse update on a SalesReceipt — same shape as updateInvoice. We
  // use this to set BillEmail/Cc/Bcc before /send so the recipient
  // resolution from finance-hub flows through. The Line array on a
  // SalesReceipt should NOT be mutated (customer already paid; the
  // doc is a settled record), so callers only pass header fields.
  async updateSalesReceipt(payload: object): Promise<QboSalesReceipt> {
    const url = `${this.baseUrl}/v3/company/${this.config.realmId}/salesreceipt`;
    const accessToken = await this.getAccessToken();

    const doRequest = async (token: string) => {
      return this.http.post<{ SalesReceipt: QboSalesReceipt }>(url, payload, {
        params: { minorversion: QBO_MINOR_VERSION },
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
      });
    };

    try {
      const response = await doRequest(accessToken);
      return response.data.SalesReceipt;
    } catch (err) {
      const axiosErr = err as AxiosError;
      if (axiosErr.response?.status === 401) {
        const fresh = await this.forceRefresh();
        const response = await doRequest(fresh);
        return response.data.SalesReceipt;
      }
      throw err;
    }
  }

  async sendSalesReceiptEmail(
    salesReceiptId: string,
    sendToEmail?: string,
  ): Promise<QboSalesReceipt> {
    const url = `${this.baseUrl}/v3/company/${this.config.realmId}/salesreceipt/${encodeURIComponent(salesReceiptId)}/send`;
    const accessToken = await this.getAccessToken();

    const doRequest = async (token: string) => {
      return this.http.post<{ SalesReceipt: QboSalesReceipt }>(url, "", {
        params: {
          minorversion: QBO_MINOR_VERSION,
          ...(sendToEmail ? { sendTo: sendToEmail } : {}),
        },
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/octet-stream",
        },
      });
    };

    try {
      const response = await doRequest(accessToken);
      return response.data.SalesReceipt;
    } catch (err) {
      const axiosErr = err as AxiosError;
      if (axiosErr.response?.status === 401) {
        const fresh = await this.forceRefresh();
        const response = await doRequest(fresh);
        return response.data.SalesReceipt;
      }
      throw err;
    }
  }

  // -------- CreditMemo API ----------------------------------------------
  // Symmetric with Invoice: per-customer query, by-id fetch, sparse
  // update on the header (BillEmail/Cc/Bcc) and /send. Credit memos are
  // settled docs once issued — line edits aren't part of any flow we
  // expose, so updateCreditMemo is for header fields only.

  async getCreditMemosForCustomer(
    qbCustomerId: string,
  ): Promise<QboCreditMemo[]> {
    return this.queryAll<QboCreditMemo>(
      `SELECT * FROM CreditMemo WHERE CustomerRef = '${escapeQboLiteral(qbCustomerId)}'`,
      (r) => r.QueryResponse.CreditMemo,
    );
  }

  async getCreditMemoById(qbId: string): Promise<QboCreditMemo | null> {
    const data = await this.query<QboCreditMemo>(
      `SELECT * FROM CreditMemo WHERE Id = '${escapeQboLiteral(qbId)}'`,
    );
    return data.QueryResponse.CreditMemo?.[0] ?? null;
  }

  // Lookup by the human-facing CM number ("18329CR"). Used by the
  // "already credited" workflow on imported RMAs where the operator types
  // the doc# they see in QBO and we resolve it back to the internal id +
  // verify it really exists.
  async getCreditMemoByDocNumber(
    docNumber: string,
  ): Promise<QboCreditMemo | null> {
    const data = await this.query<QboCreditMemo>(
      `SELECT * FROM CreditMemo WHERE DocNumber = '${escapeQboLiteral(docNumber)}'`,
    );
    return data.QueryResponse.CreditMemo?.[0] ?? null;
  }

  // Create a new CreditMemo in QBO. POST to /v3/company/.../creditmemo with the
  // full payload (no sparse flag — this is a create, not an update). Returns the
  // saved CreditMemo including the QBO-assigned Id and DocNumber.
  // 401 → forced refresh → single retry, same as all other write paths.
  async createCreditMemo(payload: object): Promise<QboCreditMemo> {
    const url = `${this.baseUrl}/v3/company/${this.config.realmId}/creditmemo`;
    const accessToken = await this.getAccessToken();
    const doRequest = async (token: string) => {
      return this.http.post<{ CreditMemo: QboCreditMemo }>(url, payload, {
        params: { minorversion: QBO_MINOR_VERSION },
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
      });
    };
    try {
      const response = await doRequest(accessToken);
      return response.data.CreditMemo;
    } catch (err) {
      const axiosErr = err as AxiosError;
      if (axiosErr.response?.status === 401) {
        const fresh = await this.forceRefresh();
        const response = await doRequest(fresh);
        return response.data.CreditMemo;
      }
      throw err;
    }
  }

  async updateCreditMemo(payload: object): Promise<QboCreditMemo> {
    const url = `${this.baseUrl}/v3/company/${this.config.realmId}/creditmemo`;
    const accessToken = await this.getAccessToken();
    const doRequest = async (token: string) => {
      return this.http.post<{ CreditMemo: QboCreditMemo }>(url, payload, {
        params: { minorversion: QBO_MINOR_VERSION },
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
      });
    };
    try {
      const response = await doRequest(accessToken);
      return response.data.CreditMemo;
    } catch (err) {
      const axiosErr = err as AxiosError;
      if (axiosErr.response?.status === 401) {
        const fresh = await this.forceRefresh();
        const response = await doRequest(fresh);
        return response.data.CreditMemo;
      }
      throw err;
    }
  }

  async sendCreditMemoEmail(
    qbId: string,
    sendToEmail?: string,
  ): Promise<QboCreditMemo> {
    const url = `${this.baseUrl}/v3/company/${this.config.realmId}/creditmemo/${encodeURIComponent(qbId)}/send`;
    const accessToken = await this.getAccessToken();
    const doRequest = async (token: string) => {
      return this.http.post<{ CreditMemo: QboCreditMemo }>(url, "", {
        params: {
          minorversion: QBO_MINOR_VERSION,
          ...(sendToEmail ? { sendTo: sendToEmail } : {}),
        },
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/octet-stream",
        },
      });
    };
    try {
      const response = await doRequest(accessToken);
      return response.data.CreditMemo;
    } catch (err) {
      const axiosErr = err as AxiosError;
      if (axiosErr.response?.status === 401) {
        const fresh = await this.forceRefresh();
        const response = await doRequest(fresh);
        return response.data.CreditMemo;
      }
      throw err;
    }
  }

  // Sparse update of a QBO Customer. Same shape as updateInvoice — POST
  // to /v3/company/.../customer with Id + SyncToken + sparse:true and
  // whatever fields you want to mutate. Returns the refreshed Customer
  // (new SyncToken). Used today for SalesTermRef pushes; the same path
  // covers BillEmail, BillAddr, etc. when those needs come up.
  async updateCustomer(payload: object): Promise<QboCustomer> {
    const url = `${this.baseUrl}/v3/company/${this.config.realmId}/customer`;
    const accessToken = await this.getAccessToken();

    const doRequest = async (token: string) => {
      return this.http.post<{ Customer: QboCustomer }>(url, payload, {
        params: { minorversion: QBO_MINOR_VERSION },
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
      });
    };

    try {
      const response = await doRequest(accessToken);
      return response.data.Customer;
    } catch (err) {
      const axiosErr = err as AxiosError;
      if (axiosErr.response?.status === 401) {
        const fresh = await this.forceRefresh();
        const response = await doRequest(fresh);
        return response.data.Customer;
      }
      throw err;
    }
  }

  // Fuzzy item search for the UI's add-line picker. Matches against Sku
  // (substring) OR Name (substring). QBO's query parser rejects the combined
  // `(Sku LIKE ... OR Sku LIKE ... OR Name LIKE ...)` form with a
  // ValidationFault, so we run two simpler queries in parallel and merge.
  // QBO's LIKE is case-sensitive against stored values; we send both the
  // literal text and uppercase to cover the common case where SKUs are
  // stored uppercase but the operator types lowercase.
  async searchItems(query: string, max = 20): Promise<QboItem[]> {
    const q = query.trim();
    if (!q) return [];
    const escaped = escapeQboLiteral(q);
    const escapedUpper = escapeQboLiteral(q.toUpperCase());

    const queries = [
      `SELECT * FROM Item WHERE Active = true AND Sku LIKE '%${escaped}%' MAXRESULTS ${max}`,
      `SELECT * FROM Item WHERE Active = true AND Name LIKE '%${escaped}%' MAXRESULTS ${max}`,
    ];
    if (escaped !== escapedUpper) {
      queries.push(
        `SELECT * FROM Item WHERE Active = true AND Sku LIKE '%${escapedUpper}%' MAXRESULTS ${max}`,
      );
    }

    const results = await Promise.all(
      queries.map((sql) =>
        this.query<QboItem>(sql).catch(
          () => ({ QueryResponse: { Item: [] as QboItem[] } }) as { QueryResponse: { Item?: QboItem[] } },
        ),
      ),
    );

    const seen = new Set<string>();
    const out: QboItem[] = [];
    for (const data of results) {
      for (const item of data.QueryResponse.Item ?? []) {
        if (seen.has(item.Id)) continue;
        seen.add(item.Id);
        out.push(item);
        if (out.length >= max) return out;
      }
    }
    return out;
  }

  // The whole Item catalogue, INCLUDING inactive items — old invoices still
  // reference retired products, and QBO's default Item query returns active
  // ones only. Used by the invoice sync to resolve ItemRef.value → Sku.
  async getAllItems(): Promise<QboItem[]> {
    return this.queryAll<QboItem>(
      "SELECT * FROM Item WHERE Active IN (true, false)",
      (r) => r.QueryResponse.Item,
    );
  }

  async getQboItemBySku(sku: string): Promise<QboItem | null> {
    const data = await this.query<QboItem>(
      `SELECT * FROM Item WHERE Sku = '${escapeQboLiteral(sku)}'`,
    );
    return data.QueryResponse.Item?.[0] ?? null;
  }

  // Every Item (active AND inactive) carrying exactly this Sku. QBO allows
  // duplicate Skus — e.g. "Classic Round Pan Holder - Gold" (#1917) and
  // "... ( 1918 )" (#1918) are both PHCR01G — so the RMA invoice lookup uses
  // this to treat them as one product.
  async getItemsBySku(sku: string): Promise<QboItem[]> {
    const data = await this.query<QboItem>(
      `SELECT * FROM Item WHERE Sku = '${escapeQboLiteral(sku)}' AND Active IN (true, false) MAXRESULTS 50`,
    );
    return data.QueryResponse.Item ?? [];
  }

  // Fetch a single Item by its QBO Id. Used when caller already has the
  // qbItemId (e.g. from a seasonal_product row) and doesn't need a query-by-SKU
  // round-trip. Falls back gracefully — returns null if the item doesn't exist.
  async getItemById(itemId: string): Promise<QboItem | null> {
    const url = `${this.baseUrl}/v3/company/${this.config.realmId}/item/${encodeURIComponent(itemId)}`;
    const accessToken = await this.getAccessToken();

    const doRequest = async (token: string) => {
      return this.http.get<{ Item: QboItem }>(url, {
        params: { minorversion: QBO_MINOR_VERSION },
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      });
    };

    try {
      const response = await doRequest(accessToken);
      return response.data.Item ?? null;
    } catch (err) {
      const axiosErr = err as AxiosError;
      if (axiosErr.response?.status === 401) {
        const fresh = await this.forceRefresh();
        const response = await doRequest(fresh);
        return response.data.Item ?? null;
      }
      if ((axiosErr.response?.status ?? 0) === 404) return null;
      throw err;
    }
  }
}

// -------- Helpers (pure, exported for testing) --------

// Reproduces 1.0's overdue calculation: sum of balances where dueDate is in
// the past AND balance is positive. Critical that this stays correct — the
// standalone CLI (quickbooks-monday-sync.js) had a bug where it used
// `Balance > 0 ? Balance : 0` and we must NOT reintroduce that.
export function calculateOverdueBalance(
  invoices: Pick<OpenInvoice, "balance" | "dueDate">[],
): number {
  if (!invoices || invoices.length === 0) return 0;
  const today = isoDate(new Date());
  let overdue = 0;
  for (const inv of invoices) {
    if (inv.dueDate && inv.dueDate < today && inv.balance > 0) {
      overdue += inv.balance;
    }
  }
  return Math.round(overdue * 100) / 100;
}

// Already sorted ascending by getOpenInvoices, so first entry is oldest.
export function getOldestUnpaidInvoiceDate(
  invoices: Pick<OpenInvoice, "date">[],
): string | null {
  if (!invoices || invoices.length === 0) return null;
  return invoices[0]?.date ?? null;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function daysAgo(n: number): Date {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d;
}

// QBO query strings are single-quoted; literal apostrophes must be doubled.
// Defensive — most IDs/SKUs won't contain apostrophes, but a bad SKU would
// silently malform the query without this.
function escapeQboLiteral(value: string): string {
  return value.replace(/'/g, "''");
}
