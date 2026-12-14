import type { FastifyInstance } from "fastify";
import { isAdmin, requireAuth } from "../lib/auth.js";
import oauthRoutes from "./oauth.js";
import invoicingRoutes from "./invoicing.js";
import invoicingEmailReviewRoutes from "./invoicing-email-review.js";
import eventsRoute from "./events.js";
import customersRoute from "./customers.js";
import tasksRoute from "./tasks.js";
import commentsRoute from "./comments.js";
import usersRoute from "./users.js";
import mentionsRoute from "./mentions.js";
import qbPdfRoute from "./qb-pdf.js";
import emailLogRoute from "./email-log.js";
import emailTemplatesRoute from "./email-templates.js";
import holdsRoute from "./holds.js";
import statementsRoute from "./statements.js";
import emailSendRoute from "./email-send.js";
import chaseRoute from "./chase.js";
import appSettingsRoute from "./app-settings.js";
import statementPdfPreviewRoute from "./statement-pdf-preview.js";
import statementSendsRoute from "./statement-sends.js";
import notificationsRoute from "./notifications.js";
import dashboardRoute from "./dashboard.js";
import dashboardMoneyRoute from "./dashboard-money.js";
import mondaySyncRoute from "./monday-sync.js";
import shopifyB2bAuditRoute from "./shopify-b2b-audit.js";
import shopifyLinkRoute from "./shopify-link.js";
import emailRoutingRulesRoute from "./email-routing-rules.js";
import logoUploadRoute from "./logo-upload.js";
import rosterTagRoute from "./roster-tag.js";
import returnsRoute from "./returns.js";
import seasonsRoute from "./seasons.js";
import syncRoute from "./sync.js";
import signaturesRoute from "./signatures.js";
import tagEmailSchedulesRoute from "./tag-email-schedules.js";
import vocatechRoute from "./vocatech.js";
import autopilotRoute from "./autopilot.js";
import aiTrainingRoute from "./ai-training.js";
import customerAiCardRoute from "./customer-ai-card.js";
import originReviewRoute from "./origin-review.js";
import disputesRoute from "./disputes.js";
import agentRoute from "./agent.js";
import extRoute from "./ext.js";
import extActionsRoute from "./ext-actions.js";
import extHubRoute from "./ext-hub.js";
import extReportsRoute from "./ext-reports.js";
import extToolsRoute, { alertsRoute, proposalsRoute, signalsRoute } from "./ext-tools.js";
import extFilesRoute, { storedFileRoute } from "./ext-files.js";
import storiesRoute from "./ext-stories.js";
import splitShipmentsRoute from "./ext-split-shipments.js";
import hubAuthRoute from "./hub-auth.js";
import ordersRoute from "./orders.js";
import teamActivityRoute from "./team-activity.js";
import timeClockRoute from "./time-clock.js";
import holdsAppRoute from "./holds-app.js";
import extHoldOrdersRoute from "./ext-holdorders.js";

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/ping", async () => ({ ok: true, ts: Date.now() }));

  app.get("/api/me", async (req) => {
    const user = await requireAuth(req);
    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        image: user.image,
        isAdmin: isAdmin(user),
      },
    };
  });

  await app.register(oauthRoutes, { prefix: "/api/oauth" });
  await app.register(invoicingRoutes, { prefix: "/api/invoicing" });
  await app.register(invoicingEmailReviewRoutes, {
    prefix: "/api/invoicing/email-review",
  });
  await app.register(eventsRoute, { prefix: "/api/events" });
  await app.register(customersRoute, { prefix: "/api/customers" });
  await app.register(ordersRoute, { prefix: "/api/orders" });
  await app.register(tasksRoute, { prefix: "/api/tasks" });
  await app.register(commentsRoute, { prefix: "/api/comments" });
  await app.register(usersRoute, { prefix: "/api/users" });
  await app.register(mentionsRoute, { prefix: "/api/mentions" });
  await app.register(qbPdfRoute, { prefix: "/api/qb-pdf" });
  await app.register(emailLogRoute, { prefix: "/api/email-log" });
  await app.register(emailTemplatesRoute, { prefix: "/api/email-templates" });
  await app.register(holdsRoute, { prefix: "/api/customers" });
  await app.register(statementsRoute, { prefix: "/api/customers" });
  await app.register(emailSendRoute, { prefix: "/api" });
  await app.register(chaseRoute, { prefix: "/api/chase" });
  await app.register(appSettingsRoute, { prefix: "/api/app-settings" });
  await app.register(statementPdfPreviewRoute, { prefix: "/api/customers" });
  await app.register(statementSendsRoute, { prefix: "/api/statement-sends" });
  await app.register(notificationsRoute, { prefix: "/api/notifications" });
  await app.register(dashboardRoute, { prefix: "/api/dashboard" });
  await app.register(dashboardMoneyRoute, { prefix: "/api/dashboard" });
  await app.register(mondaySyncRoute, { prefix: "/api/monday-sync" });
  await app.register(shopifyB2bAuditRoute, {
    prefix: "/api/shopify-b2b-audit",
  });
  await app.register(shopifyLinkRoute, { prefix: "/api/shopify-link" });
  await app.register(emailRoutingRulesRoute, {
    prefix: "/api/email-routing-rules",
  });
  await app.register(syncRoute, { prefix: "/api/sync" });
  await app.register(logoUploadRoute, { prefix: "/api" });
  await app.register(rosterTagRoute, { prefix: "/api/roster-tag" });
  await app.register(returnsRoute, { prefix: "/api/rmas" });
  await app.register(seasonsRoute, { prefix: "/api/seasons" });
  await app.register(signaturesRoute, { prefix: "/api" });
  await app.register(tagEmailSchedulesRoute, {
    prefix: "/api/tag-email-schedules",
  });
  await app.register(vocatechRoute, { prefix: "/api/vocatech" });
  await app.register(autopilotRoute, { prefix: "/api/autopilot" });
  await app.register(aiTrainingRoute, { prefix: "/api/ai-training" });
  await app.register(customerAiCardRoute, { prefix: "/api/customers" });
  await app.register(originReviewRoute, { prefix: "/api/origin-review" });
  await app.register(disputesRoute, { prefix: "/api/invoices" });
  await app.register(agentRoute, { prefix: "/api/agent" });
  await app.register(extRoute, { prefix: "/api/ext" });
  await app.register(extActionsRoute, { prefix: "/api/ext" });
  // Feldart Hub: Home-tile summary (service token) + the sign-in handoff
  // the hub's iframe lands on (/auth/hub?ht=…). See routes/hub-auth.ts.
  await app.register(extHubRoute, { prefix: "/api/ext" });
  await app.register(extReportsRoute, { prefix: "/api/ext" });
  await app.register(extToolsRoute, { prefix: "/api/ext" });
  // Feldart AI Confirm-card settle (hub → finance, ops token).
  await app.register(proposalsRoute, { prefix: "/api/ext" });
  // Feldart AI scheduler checks (hub polls every 15 min).
  await app.register(alertsRoute, { prefix: "/api/ext" });
  await app.register(signalsRoute, { prefix: "/api/ext" });
  // Hub Chief of Staff phase 3: customer stories (static paths win over
  // extRoute's /customers/:id).
  await app.register(storiesRoute, { prefix: "/api/ext" });
  await app.register(splitShipmentsRoute, { prefix: "/api/ext" });
  // Signed short-lived PDF links handed out by the Feldart AI ops tools.
  // Browser-facing, so NOT under /api/ext (nginx 404s that publicly).
  await app.register(extFilesRoute, { prefix: "/api" });
  await app.register(storedFileRoute, { prefix: "/api" });
  await app.register(hubAuthRoute, { prefix: "/auth" });
  // Hold Orders (holdorders.feldart.com) — own role gate, see holds-auth.ts.
  await app.register(holdsAppRoute, { prefix: "/api/holds" });
  await app.register(extHoldOrdersRoute, { prefix: "/api/ext" });
  // Team Activity report + the app-wide heartbeat sink. Mounted at /api so the
  // plugin owns both /api/heartbeat and /api/team-activity/*.
  await app.register(teamActivityRoute, { prefix: "/api" });
  // Time Clock (clock-in/out timesheet — Hillel allow-list). Owns
  // /api/time-clock/{in,out,status}.
  await app.register(timeClockRoute, { prefix: "/api" });

  // Per-module API routes mount here as their owning agents land:
  //   await app.register(customersRoutes, { prefix: "/api/customers" });
}
