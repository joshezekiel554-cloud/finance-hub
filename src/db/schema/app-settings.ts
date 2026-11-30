// Generic key/value settings for app-wide configuration. Used today for
// the Statement PDF (company info, payment methods, logo path, the
// auto-incrementing statement number counter), and future-proofed for
// other modules that need user-editable defaults without proliferating
// dedicated schemas.
//
// Values are stored as TEXT so we can hold multi-line content (addresses,
// payment methods blocks) without column-length surprises. Callers
// validate shape at the API + render layer; the schema doesn't try to
// enforce types beyond "string".

import {
  mysqlTable,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/mysql-core";
import { users } from "./auth";

export const appSettings = mysqlTable("app_settings", {
  key: varchar("key", { length: 64 }).primaryKey(),
  value: text("value").notNull(),
  description: varchar("description", { length: 512 }),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
  updatedByUserId: varchar("updated_by_user_id", { length: 255 }).references(
    () => users.id,
    { onDelete: "set null" },
  ),
});

export type AppSetting = typeof appSettings.$inferSelect;
export type NewAppSetting = typeof appSettings.$inferInsert;

// Canonical keys used by the codebase. Anything outside this list is
// considered "user-defined" and will display in settings but won't have
// typed convenience accessors.
export const APP_SETTING_KEYS = [
  "company_name",
  "company_address",
  "company_phone",
  "company_email",
  "company_website",
  "company_logo_path",
  "payment_methods",
  "footer_note",
  "statement_number_next",
  // Email address that gets BCC'd on every statement send. Empty
  // string = no BCC. Defaults to accounts@feldart.com so existing
  // behaviour is preserved on a fresh install.
  "statement_bcc_email",
  // Google Drive folder ID that is the root for all RMA photo subfolders.
  // Set via Settings UI or direct API call. If empty, photo upload returns 412.
  "drive_root_folder_id",
  // Email address (or comma-separated list) that gets the "customer is
  // shipping back RMA X with tracking Y" notification when the operator
  // adds tracking. Empty = no email is sent (operator may notify the
  // warehouse out-of-band).
  "warehouse_team_email",
  // QBO Item ids used as line refs for the shipping + restocking fee
  // deduction lines on credit memos. Operator creates the service
  // items in QBO once + pastes the numeric Item.Id here. Empty = the
  // CM builder throws a clear error if a deduction is requested,
  // refusing to silently issue against a wrong item.
  "rma_shipping_fee_item_id",
  // QBO Item id that discount credit memo (CR#####) lines post to, so
  // discounts show as their own figure in QBO. Empty = discount CMs refuse to send.
  "rma_discount_item_id",
  "rma_restocking_fee_item_id",
  // Sequential counter for damage credit memo DocNumbers (DC#####).
  // Allocated atomically at approve time via SELECT FOR UPDATE on
  // this row → increment → save. Default seed "38771" continues the
  // legacy QBO range. Operator can edit in /settings → Returns to
  // adjust the seed or recover from an accidental increment.
  "damage_cm_number_next",
  // AI voice/style guide consumed by autopilot draft prompts. Free prose,
  // editable on the /ai-training page; seeded by scripts/seed-voice-guide.ts.
  "ai_voice_guide",
  // "true"/"" flag — enables the weekly learn-from-edits distill cron
  // (Wave C). Default off; added now so the KV key is recognized.
  "ai_corrections_cron_enabled",
  // "true"/"" flag — enables the autopilot scan cron (default off).
  // Manual "Run autopilot now" triggers bypass this gate (they pass
  // trigger="manual" to the handler).
  "autopilot_scan_cron_enabled",
  // Torah Judaica bookkeeper contact — the one-click "Email TJ bookkeeper"
  // dispute action pre-fills a message to this address. Empty = the action
  // opens compose with no recipient pre-filled.
  "tj_bookkeeper_email",
  "tj_bookkeeper_name",
  // "1"/"" kill switch for the conversational AI agent (spec
  // 2026-06-11-ai-agent-design §5). Off = the chat turn route returns a
  // friendly 403; existing AI surfaces (card, autopilot) are unaffected.
  "agent_enabled",
  // Soft monthly spend ceiling for ALL Anthropic usage, in USD (plain
  // number as text, e.g. "150"). Never blocks — drives the 80%/100%
  // notifications + the /agent spend dashboard (Wave C).
  "agent_monthly_budget_usd",
  // "true"/"" master flag for the Inbox↔Finance integration (spec
  // 2026-06-16-inbox-integration-design). Default off. Gates: the /api/ext
  // read API and the embedded Inbox board on the customer page. The
  // outbound X-Feldart-Finance-Send header is NOT gated by this (harmless
  // to emit early; Inbox ignores it until ready).
  "inbox_integration_enabled",
  // "true"/"" — gates the finance Tasks nav + dashboard My-tasks widget;
  // default off until the unified-tasks feature launches.
  "shared_tasks_enabled",
  // DEPRECATED (2026-06-19, order-email-templates feature): the single
  // order-hold internal recipient list, now split into warehouse + team below.
  // Migration 0052 copies this value into order_hold_warehouse_recipients on
  // upgrade. Kept registered so old rows still load + the PATCH allow-list
  // doesn't reject it, but NEW code must not read it — read warehouse + team
  // via loadInternalHoldRecipients() instead.
  "order_hold_alert_recipients",
  // NEW (order-email-templates) — the warehouse / fulfilment (Bluechip) list
  // that gets the internal "⚠ HOLD ORDER" + Day-10 "cancel + return to stock"
  // emails. Merged (deduped) with the accounts-team list below for those sends.
  // Empty = that recipient group contributes nothing.
  "order_hold_warehouse_recipients",
  // NEW (order-email-templates) — the accounts-team list, merged (deduped) with
  // the warehouse list for the internal hold_alert + hold_cancel sends.
  "order_hold_team_recipients",
  // NEW (order-email-templates) — operator-editable order/hold email templates.
  // Each is subject + body; an empty stored value falls back to the hardcoded
  // default in src/modules/orders/templates.ts (ORDER_EMAIL_DEFAULTS). Bodies
  // are plain text auto-wrapped to HTML (blank line = paragraph, newline =
  // <br/>); leftover {{placeholders}} render blank.
  "order_tpl_hold_alert_subject",
  "order_tpl_hold_alert_body",
  "order_tpl_hold_notice_subject",
  "order_tpl_hold_notice_body",
  "order_tpl_hold_warning_subject",
  "order_tpl_hold_warning_body",
  "order_tpl_hold_cancel_subject",
  "order_tpl_hold_cancel_body",
  "order_tpl_order_cancelled_subject",
  "order_tpl_order_cancelled_body",
  // Phase 4 — overdue-order review alert. Fires when an order comes through for
  // a customer with a large overdue balance who isn't communicating (and who is
  // NOT excluded from autopilot). Recipients (comma-separated; empty = no send),
  // the overdue threshold in GBP, and the "no contact for N days" window are all
  // operator-tweakable in /settings.
  "order_overdue_alert_recipients",
  "order_overdue_threshold_gbp",
  "order_overdue_no_contact_days",
  // Time Clock allow-list — JSON array of userIds for whom the clock-in/out
  // timesheet is enabled (the dashboard card + the in/out routes are gated to
  // this list). Seed ["<hillel-user-id>"]. Missing/blank = feature off for all.
  "time_clock_user_ids",
  // Hold Orders v2 → Settings (holdorders.feldart.com, admin-edited; parsed
  // by src/modules/hold-orders/holds-settings.ts parseHoldsConfig, which
  // holds the defaults + bounds). Blank/garbage = the default.
  //   order_hold_alert_lookback_days    — new-order window for account-state hold alerts (3)
  //   order_overdue_alert_lookback_days — new-order window for the overdue review email (3)
  //   order_overdue_widget_lookback_days — overdue "Orders to review" list window (30)
  //   holds_rule_order_lookback_days    — open-order window for rule holds + at-risk (30)
  //   order_hold_warn_days / order_hold_cancel_days — ladder Day-7 / Day-10
  //   holds_default_rule_enabled        — "true"/"false", default OFF
  //   holds_default_rule_preset         — numbered preset (standard_30_45)
  //   holds_default_rule_scope          — "b2b" (customers.customer_type)
  //   holds_preset_overrides            — JSON {preset: {termsDays, holdWhenInvoiceDaysOver, minBalance}}
  //   holds_default_min_balance         — custom-rule min balance fallback (50)
  //   holds_auto_release_emails_warehouse — H8, default true
  //   holds_rule_holds_respect_promise  — H9, default false
  "order_hold_alert_lookback_days",
  "order_overdue_alert_lookback_days",
  "order_overdue_widget_lookback_days",
  "holds_rule_order_lookback_days",
  "order_hold_warn_days",
  "order_hold_cancel_days",
  "holds_default_rule_enabled",
  "holds_default_rule_preset",
  "holds_default_rule_scope",
  "holds_preset_overrides",
  "holds_default_min_balance",
  "holds_auto_release_emails_warehouse",
  "holds_rule_holds_respect_promise",
] as const;
export type AppSettingKey = (typeof APP_SETTING_KEYS)[number];
