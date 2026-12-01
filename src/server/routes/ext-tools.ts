// GET /api/ext/tools, POST /api/ext/tools/:name — finance's tools for the
// Feldart AI chatbot. The hub runs the agent loop and calls these as the
// signed-in member (hub service token, same gate as /api/ext/reports).
//
//   GET  → {tools:[{name, description, input_schema}]}   (Anthropic tool format)
//   POST {input} → 200 {result} | 400 {error} (the model sees the text) | 403 | 404
//
// Ops tools (modules/ai-tools/ops-tools.ts) are listed and served only when
// the hub token carries ops:true AND the email is on FINANCE_AI_OPS_EMAILS —
// two independent checks, so neither side alone can widen access.

import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { env } from "../../lib/env.js";
import { signQbPdfLink, signStoredFileLink } from "../../lib/file-link.js";
import type { HubTokenClaims } from "../../lib/hub-token.js";
import { createLogger } from "../../lib/logger.js";
import { isEmailAllowed } from "../lib/hub-handoff.js";
import { financeLinkSecret, requireHubService } from "../lib/hub-service-auth.js";
import {
  FINANCE_TOOLS,
  ToolInputError,
  type ToolContext,
  type ToolDef,
} from "../../modules/ai-tools/finance-tools.js";
import { OPS_FINANCE_READS } from "../../modules/ai-tools/ops-finance-reads.js";
import { financeUserIdFor, OPS_FINANCE_WRITES } from "../../modules/ai-tools/ops-finance-writes.js";
import { INVOICE_LINES_TOOL } from "../../modules/invoice-edit/read-tool.js";
import { HOLD_BOARD_TOOL } from "../../modules/hold-orders/hold-board-tool.js";
import { MONEY_BRIEF_TOOL } from "../../modules/ai-tools/money-brief.js";
import { settleHubProposal } from "../../modules/ai-tools/ops-proposals.js";
import { OPS_QBO_TOOLS } from "../../modules/ai-tools/qbo-tools.js";
import { OPS_MONEY_READS } from "../../modules/ai-tools/ops-money-reads.js";
import { loadFinanceAlerts } from "../../modules/ai-tools/alerts.js";
import { loadFinanceSignals } from "../../modules/hub-signals/finance-signals.js";
import { PROMISE_NOTE_MAX, setPromise } from "../../modules/promises/promises.js";
import { addHubNote, cleanHubNote, customerIdFromSignalKey, HUB_NOTE_MAX } from "../../modules/promises/hub-notes.js";
import { getMoneySummaryCached } from "./dashboard-money.js";
import type { MoneySummary } from "../../modules/dashboard/money.js";
import { OPS_TOOLS as OPS_CORE } from "../../modules/ai-tools/ops-tools.js";

export const OPS_TOOLS: ToolDef[] = [...OPS_CORE, ...OPS_FINANCE_READS, ...OPS_MONEY_READS, ...OPS_QBO_TOOLS, INVOICE_LINES_TOOL, HOLD_BOARD_TOOL, MONEY_BRIEF_TOOL, ...OPS_FINANCE_WRITES];

const log = createLogger({ component: "routes.ext-tools" });

export function hasOpsAccess(claims: Pick<HubTokenClaims, "email" | "ops">, opsEmailsCsv: string): boolean {
  return claims.ops === true && isEmailAllowed(claims.email, opsEmailsCsv);
}

/**
 * Manifest entry. "x-feldart-effect" (tool level, hub-only — never sent to
 * the model) tells the hub what a call does: scheduled/unattended runs only
 * ever call "read" tools; "propose" tools return a Confirm card.
 */
export function manifestEntry(t: ToolDef) {
  return {
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
    "x-feldart-effect": t.write ? ("propose" as const) : t.sideEffect ? ("write" as const) : ("read" as const),
  };
}

/** The tools this caller may see, staff tools first. */
export function toolsFor(opsAccess: boolean): ToolDef[] {
  return opsAccess ? [...FINANCE_TOOLS, ...OPS_TOOLS] : FINANCE_TOOLS;
}

const extToolsRoute: FastifyPluginAsync = async (app) => {
  app.get("/tools", async (req, reply) => {
    const claims = requireHubService(req, reply);
    if (!claims) return reply;
    const tools = toolsFor(hasOpsAccess(claims, env.FINANCE_AI_OPS_EMAILS));
    // The list differs per caller (ops vs not) — never let a cache share it.
    reply.header("cache-control", "no-store").header("vary", "Authorization");
    return reply.send({ tools: tools.map(manifestEntry) });
  });

  app.post<{ Params: { name: string } }>("/tools/:name", async (req, reply) => {
    const claims = requireHubService(req, reply);
    if (!claims) return reply;
    const opsAccess = hasOpsAccess(claims, env.FINANCE_AI_OPS_EMAILS);
    const tool = [...FINANCE_TOOLS, ...OPS_TOOLS].find((t) => t.name === req.params.name);
    if (!tool) return reply.code(404).send({ error: `unknown tool "${req.params.name}"` });
    if (tool.ops && !opsAccess) {
      log.warn({ email: claims.email, tool: tool.name, opsClaim: claims.ops }, "ops tool refused");
      return reply.code(403).send({ error: `"${tool.name}" isn't available for this user.` });
    }
    const body = (req.body ?? {}) as { input?: unknown };
    const baseUrl = env.PUBLIC_URL.replace(/\/$/, "");
    const secret = financeLinkSecret();
    const ctx: ToolContext = {
      now: new Date(),
      baseUrl,
      actorEmail: claims.email,
      ...(tool.ops && secret
        ? {
            signPdf: (kind, qbId, name) =>
              signQbPdfLink({ baseUrl, secret, kind, qbId, name, nowSeconds: Math.floor(Date.now() / 1000) }),
            signStoredFile: (fileId, name) =>
              signStoredFileLink({ baseUrl, secret, fileId, name, mime: "application/pdf", nowSeconds: Math.floor(Date.now() / 1000) }),
          }
        : {}),
    };
    const started = Date.now();
    try {
      const result = await tool.run(body.input ?? {}, ctx);
      log.info({ email: claims.email, tool: tool.name, ops: tool.ops === true, ms: Date.now() - started }, "tool served");
      return reply.header("cache-control", "no-store").send({ result });
    } catch (err) {
      if (err instanceof ToolInputError) {
        return reply.code(400).send({ error: err.message });
      }
      log.error({ err, email: claims.email, tool: tool.name }, "tool failed");
      return reply.code(500).send({ error: "tool failed" });
    }
  });
};

// POST /api/ext/proposals/:id/confirm|cancel — the hub forwards a Confirm /
// Cancel click with a fresh ops token. Body is ignored.
export const proposalsRoute: FastifyPluginAsync = async (app) => {
  app.post<{ Params: { id: string; action: string } }>("/proposals/:id/:action", async (req, reply) => {
    // A confirm-scoped token must be bound to THIS proposal; plain service
    // tokens stop working here once HUB_CONFIRM_TOKENS_REQUIRED is set.
    const claims = requireHubService(req, reply, {
      kind: "settle",
      proposalId: req.params.id,
      confirmRequired: env.HUB_CONFIRM_TOKENS_REQUIRED,
    });
    if (!claims) return reply;
    if (!hasOpsAccess(claims, env.FINANCE_AI_OPS_EMAILS)) {
      return reply.code(403).send({ error: "Not available for this user.", code: "forbidden" });
    }
    const { id, action } = req.params;
    if ((action !== "confirm" && action !== "cancel") || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
      return reply.code(404).send({ error: "unknown proposal action", code: "expired" });
    }
    const res = await settleHubProposal({
      id,
      action,
      actorEmail: claims.email,
      userId: await financeUserIdFor(claims.email),
    });
    log.info({ email: claims.email, proposalId: id, action, http: res.http }, "hub proposal settled");
    return reply.code(res.http).header("cache-control", "no-store").send(res.body);
  });
};

export default extToolsRoute;

type PanelMoney = { USD: number };
export type SignalsSummary = { overdue: PanelMoney; dueThisWeek: PanelMoney; cashIn30d: PanelMoney };

/** The "where we are" money line for the hub panel (both books are USD). */
export function panelSummary(m: MoneySummary): SignalsSummary {
  const n = (s: string) => Math.round((parseFloat(s) || 0) * 100) / 100;
  return {
    overdue: { USD: n(m.total.overdue.amount) },
    dueThisWeek: { USD: n(m.total.dueNext7.amount) },
    cashIn30d: { USD: n(m.total.received30.amount) },
  };
}

const promiseBody = z.object({
  customerId: z.string().trim().min(1).max(24),
  date: z.string(),
  note: z.string().max(2000).nullish(),
});

const noteBody = z.object({ key: z.string(), note: z.string() });

// Item-level money nudges for the hub's Chief of Staff panel (contract pinned
// by the hub owner 2026-11-19, phase 2 the same day). The token's email is
// the person: money signals only ever go to finance admins (Josh + Shaya).
//
//   GET  /signals         → {generatedAt, signals, errors, summary?}; a
//                           non-admin gets 200 with no signals and no summary.
//   POST /signals/promise {customerId, date:"YYYY-MM-DD", note?}
//                         → {ok, promise:{customerId, promisedBy, note, setBy}}
//   POST /signals/note    {key, note} → {ok, customerId}
// The two writes are admin-only (403 otherwise) and idempotent.
export const signalsRoute: FastifyPluginAsync = async (app) => {
  app.get("/signals", async (req, reply) => {
    const claims = requireHubService(req, reply);
    if (!claims) return reply;
    if (!isEmailAllowed(claims.email, env.ADMIN_EMAILS)) {
      // Per-viewer feed: this person has no finance nudges.
      return reply
        .header("cache-control", "no-store")
        .send({ generatedAt: new Date().toISOString(), signals: [], errors: [] });
    }
    const started = Date.now();
    const now = new Date();
    const [{ signals, errors }, money] = await Promise.all([
      loadFinanceSignals({ now, baseUrl: env.PUBLIC_URL.replace(/\/$/, "") }),
      getMoneySummaryCached(now).catch((err: unknown) => {
        log.warn({ err }, "signals: money summary failed");
        return null;
      }),
    ]);
    const allErrors = money ? errors : [...errors, "money-summary"];
    log.info({ email: claims.email, signals: signals.length, errors: allErrors, ms: Date.now() - started }, "signals served");
    return reply.header("cache-control", "no-store").send({
      generatedAt: now.toISOString(),
      signals,
      errors: allErrors,
      ...(money ? { summary: panelSummary(money) } : {}),
    });
  });

  app.post("/signals/promise", async (req, reply) => {
    const claims = requireHubService(req, reply);
    if (!claims) return reply;
    if (!isEmailAllowed(claims.email, env.ADMIN_EMAILS)) {
      return reply.code(403).send({ error: "Promises are for finance admins only." });
    }
    const parsed = promiseBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "expected {customerId, date: \"YYYY-MM-DD\", note?}" });
    }
    const note = parsed.data.note?.trim() || null;
    if (note && note.length > PROMISE_NOTE_MAX) {
      return reply.code(400).send({ error: `note must be at most ${PROMISE_NOTE_MAX} characters` });
    }
    const res = await setPromise({
      customerId: parsed.data.customerId,
      date: parsed.data.date.trim(),
      note,
      actorEmail: claims.email,
      source: "hub",
    });
    if (!res.ok) return reply.code(400).send({ error: res.error });
    log.info({ email: claims.email, customerId: parsed.data.customerId, changed: res.changed }, "hub promise saved");
    return reply.header("cache-control", "no-store").send({ ok: true, promise: res.promise });
  });

  app.post("/signals/note", async (req, reply) => {
    const claims = requireHubService(req, reply);
    if (!claims) return reply;
    if (!isEmailAllowed(claims.email, env.ADMIN_EMAILS)) {
      return reply.code(403).send({ error: "Notes are for finance admins only." });
    }
    const parsed = noteBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "expected {key, note}" });
    const note = cleanHubNote(parsed.data.note);
    if (!note) return reply.code(400).send({ error: `note must be 1-${HUB_NOTE_MAX} characters` });
    const customerId = customerIdFromSignalKey(parsed.data.key);
    if (!customerId) return reply.code(404).send({ error: "not a finance signal key" });
    const res = await addHubNote({ customerId, note, actorEmail: claims.email, signalKey: parsed.data.key });
    if (!res.ok) return reply.code(404).send({ error: res.error });
    log.info({ email: claims.email, customerId, changed: res.changed }, "hub note saved");
    return reply.header("cache-control", "no-store").send({ ok: true, customerId });
  });

  // POST /signals/refresh — the hub calls this after a confirmed change in
  // Feldart AI (e.g. a reply sent through the inbox) so finance's Gmail poll
  // records the send now rather than at the next 15-minute tick; the hub's
  // ~75 s re-check then sees the card cleared. 202 at once, at most one
  // poll per REFRESH_DEBOUNCE_MS.
  app.post("/signals/refresh", async (req, reply) => {
    const claims = requireHubService(req, reply);
    if (!claims) return reply;
    if (!isEmailAllowed(claims.email, env.ADMIN_EMAILS)) {
      return reply.code(403).send({ error: "Refresh is for finance admins only." });
    }
    const nowMs = Date.now();
    const queued = refreshGate.tryAcquire(nowMs);
    if (queued) {
      void enqueueGmailPoll().catch((err: unknown) => log.warn({ err }, "signals refresh: enqueue failed"));
    }
    log.info({ email: claims.email, queued }, "signals refresh");
    return reply.code(202).header("cache-control", "no-store").send({ ok: true, queued });
  });
};

export const REFRESH_DEBOUNCE_MS = 30_000;

/** Process-local debounce for /signals/refresh. */
export function createRefreshGate(windowMs: number) {
  let last = -Infinity;
  return {
    tryAcquire(nowMs: number): boolean {
      if (nowMs - last < windowMs) return false;
      last = nowMs;
      return true;
    },
  };
}
const refreshGate = createRefreshGate(REFRESH_DEBOUNCE_MS);

async function enqueueGmailPoll(): Promise<void> {
  const { getQueues, GMAIL_POLL_JOB } = await import("../../jobs/queues.js");
  // Bucketed jobId: BullMQ ignores a duplicate while one is still queued.
  await getQueues().gmail.add(
    GMAIL_POLL_JOB,
    { trigger: "manual" },
    { jobId: `hub-refresh-${Math.floor(Date.now() / REFRESH_DEBOUNCE_MS)}`, removeOnComplete: true, removeOnFail: 50 },
  );
}

// GET /api/ext/alerts — finance's checks for the hub scheduler (ops only).
export const alertsRoute: FastifyPluginAsync = async (app) => {
  app.get("/alerts", async (req, reply) => {
    const claims = requireHubService(req, reply);
    if (!claims) return reply;
    if (!hasOpsAccess(claims, env.FINANCE_AI_OPS_EMAILS)) {
      return reply.code(403).send({ error: "Not available for this user." });
    }
    const started = Date.now();
    const res = await loadFinanceAlerts({ now: new Date(), baseUrl: env.PUBLIC_URL.replace(/\/$/, "") });
    log.info({ email: claims.email, alerts: res.alerts.length, ms: Date.now() - started }, "alerts served");
    return reply.header("cache-control", "no-store").send(res);
  });
};
