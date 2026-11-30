import {
  bigint,
  boolean,
  date,
  decimal,
  index,
  int,
  json,
  mysqlEnum,
  mysqlTable,
  primaryKey,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/mysql-core";
import { customers } from "./customers";
import { users } from "./auth";

export const RMA_STATUSES = [
  "draft",
  "approved",
  "awaiting_warehouse_number",
  "sent_to_warehouse",
  "received",
  "completed",
  "denied",
  "cancelled",
] as const;
export type RmaStatus = (typeof RMA_STATUSES)[number];

// "discount" (2026-11-30): a credit memo for a discount given on items —
// runs through the damage flow (no warehouse, no photos, approve then credit
// memo) but its CM number is CR##### (sharing the DC##### counter) and its
// lines post to the configured Discount item in QBO (rma_discount_item_id).
export const RMA_RETURN_TYPES = ["damage", "seasonal", "non_seasonal", "discount"] as const;
export type RmaReturnType = (typeof RMA_RETURN_TYPES)[number];

/** Credit-only types: no warehouse leg; approve allocates a DC/CR number. */
export function isCreditOnlyReturnType(t: string | null | undefined): t is "damage" | "discount" {
  return t === "damage" || t === "discount";
}

/** QBO DocNumber prefix for a credit-only type's allocated number. */
export function creditMemoPrefix(t: "damage" | "discount"): "DC" | "CR" {
  return t === "discount" ? "CR" : "DC";
}

export const RMA_RESOLUTION_TYPES = ["credit", "replacement"] as const;
export type RmaResolutionType = (typeof RMA_RESOLUTION_TYPES)[number];

export const rmas = mysqlTable(
  "rmas",
  {
    id: varchar("id", { length: 24 }).primaryKey(),
    rmaNumber: varchar("rma_number", { length: 64 }).unique(),
    customerId: varchar("customer_id", { length: 24 })
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    qbCustomerId: varchar("qb_customer_id", { length: 64 }),
    returnType: mysqlEnum("return_type", RMA_RETURN_TYPES).notNull(),
    status: mysqlEnum("status", RMA_STATUSES).notNull().default("draft"),
    seasonId: varchar("season_id", { length: 24 }),
    totalValue: decimal("total_value", { precision: 12, scale: 2 })
      .notNull()
      .default("0"),
    eligibleAmount: decimal("eligible_amount", { precision: 12, scale: 2 }),
    returnPercentage: decimal("return_percentage", { precision: 6, scale: 2 }),
    eligibilityDetails: json("eligibility_details"),
    thresholdOverridden: boolean("threshold_overridden").notNull().default(false),
    overrideReason: text("override_reason"),
    overrideByUserId: varchar("override_by_user_id", { length: 255 }).references(
      () => users.id,
    ),
    denialReason: text("denial_reason"),
    denialPdfDriveId: varchar("denial_pdf_drive_id", { length: 255 }),
    qboCreditMemoId: varchar("qbo_credit_memo_id", { length: 64 }),
    creditMemoDocNumber: varchar("credit_memo_doc_number", { length: 64 }),
    shippingDeductionAmount: decimal("shipping_deduction_amount", {
      precision: 12,
      scale: 2,
    }),
    restockingFeeAmount: decimal("restocking_fee_amount", {
      precision: 12,
      scale: 2,
    }),
    extensivRef: varchar("extensiv_ref", { length: 255 }),
    extensivTxNumber: varchar("extensiv_tx_number", { length: 64 }).unique(),
    extensivExportGeneratedAt: timestamp("extensiv_export_generated_at"),
    // Customer-shipped return tracking. Populated when the operator pastes
    // the tracking# from the customer's reply and saves; saving also fires
    // an email to warehouse_team_email so the warehouse expects the parcel.
    trackingNumber: varchar("tracking_number", { length: 128 }),
    trackingCarrier: varchar("tracking_carrier", { length: 64 }),
    trackingSavedAt: timestamp("tracking_saved_at"),
    driveFolderId: varchar("drive_folder_id", { length: 255 }), // null until first photo uploaded; renamed when rmaNumber allocated
    createdViaReceipt: boolean("created_via_receipt").notNull().default(false),
    originalEmail: text("original_email"),
    parsedConfidence: decimal("parsed_confidence", { precision: 3, scale: 2 }),
    notes: text("notes"),
    damagesNote: text("damages_note"),
    resolutionType: mysqlEnum("resolution_type", RMA_RESOLUTION_TYPES),
    createdByUserId: varchar("created_by_user_id", { length: 255 })
      .notNull()
      .references(() => users.id),
    approvedByUserId: varchar("approved_by_user_id", { length: 255 }).references(
      () => users.id,
    ),
    approvedAt: timestamp("approved_at"),
    sentToWarehouseAt: timestamp("sent_to_warehouse_at"),
    receivedAtWarehouseAt: timestamp("received_at_warehouse_at"),
    completedAt: timestamp("completed_at"),
    deniedAt: timestamp("denied_at"),
    cancelledAt: timestamp("cancelled_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    customerIdx: index("idx_rmas_customer").on(t.customerId),
    statusIdx: index("idx_rmas_status").on(t.status),
    typeCreatedIdx: index("idx_rmas_type_created").on(t.returnType, t.createdAt),
    extensivRefIdx: index("idx_rmas_extensiv_ref").on(t.extensivRef),
  }),
);

export type Rma = typeof rmas.$inferSelect;
export type NewRma = typeof rmas.$inferInsert;

export const RMA_ITEM_CLASSIFICATIONS = [
  "seasonal_current",
  "seasonal_prior",
  "non_seasonal",
  "damage",
  "discount",
] as const;
export type RmaItemClassification = (typeof RMA_ITEM_CLASSIFICATIONS)[number];

export const seasons = mysqlTable(
  "seasons",
  {
    id: varchar("id", { length: 24 }).primaryKey(),
    name: varchar("name", { length: 255 }).notNull(),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    createdByUserId: varchar("created_by_user_id", { length: 255 })
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    isActiveIdx: index("idx_seasons_is_active").on(t.isActive),
  }),
);

export type Season = typeof seasons.$inferSelect;
export type NewSeason = typeof seasons.$inferInsert;

export const seasonalProducts = mysqlTable(
  "seasonal_products",
  {
    id: varchar("id", { length: 24 }).primaryKey(),
    seasonId: varchar("season_id", { length: 24 })
      .notNull()
      .references(() => seasons.id, { onDelete: "cascade" }),
    qbItemId: varchar("qb_item_id", { length: 64 }).notNull(),
    sku: varchar("sku", { length: 64 }).notNull(),
    name: varchar("name", { length: 512 }).notNull(),
    description: text("description"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    seasonProductIdx: index("idx_seasonal_products_season").on(t.seasonId),
    qbItemIdx: index("idx_seasonal_products_qb_item").on(t.qbItemId),
  }),
);

export type SeasonalProduct = typeof seasonalProducts.$inferSelect;
export type NewSeasonalProduct = typeof seasonalProducts.$inferInsert;

export const rmaItems = mysqlTable(
  "rma_items",
  {
    id: varchar("id", { length: 24 }).primaryKey(),
    rmaId: varchar("rma_id", { length: 24 })
      .notNull()
      .references(() => rmas.id, { onDelete: "cascade" }),
    position: int("position").notNull(),
    qbItemId: varchar("qb_item_id", { length: 64 }).notNull(),
    sku: varchar("sku", { length: 64 }).notNull(),
    name: varchar("name", { length: 512 }).notNull(),
    quantity: decimal("quantity", { precision: 12, scale: 4 }).notNull(),
    listUnitPrice: decimal("list_unit_price", { precision: 12, scale: 4 }),
    unitPrice: decimal("unit_price", { precision: 12, scale: 4 }).notNull(),
    invoiceDiscountPct: decimal("invoice_discount_pct", { precision: 6, scale: 4 }),
    lineTotal: decimal("line_total", { precision: 12, scale: 2 }).notNull(),
    classification: mysqlEnum("classification", RMA_ITEM_CLASSIFICATIONS).notNull(),
    priorSeasonId: varchar("prior_season_id", { length: 24 }).references(
      () => seasons.id,
    ),
    priorSeasonOverrideReason: text("prior_season_override_reason"),
    reason: varchar("reason", { length: 512 }),
    originalInvoiceDocNumber: varchar("original_invoice_doc_number", { length: 64 }),
    originalInvoiceDate: date("original_invoice_date"),
    receivedQuantity: decimal("received_quantity", { precision: 12, scale: 4 }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    rmaIdx: index("idx_rma_items_rma").on(t.rmaId),
    qbItemIdx: index("idx_rma_items_qb_item").on(t.qbItemId),
    rmaClassificationIdx: index("idx_rma_items_rma_classification").on(
      t.rmaId,
      t.classification,
    ),
  }),
);

export type RmaItem = typeof rmaItems.$inferSelect;
export type NewRmaItem = typeof rmaItems.$inferInsert;

export const rmaPhotos = mysqlTable(
  "rma_photos",
  {
    id: varchar("id", { length: 24 }).primaryKey(),
    rmaId: varchar("rma_id", { length: 24 })
      .notNull()
      .references(() => rmas.id, { onDelete: "cascade" }),
    position: int("position").notNull(),
    driveFileId: varchar("drive_file_id", { length: 255 }).notNull(),
    driveViewUrl: varchar("drive_view_url", { length: 2000 }).notNull(),
    driveThumbnailUrl: varchar("drive_thumbnail_url", { length: 2000 }),
    filename: varchar("filename", { length: 255 }).notNull(),
    mimeType: varchar("mime_type", { length: 64 }).notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    // Which RMA line this evidence belongs to, picked by the uploader.
    // Drives the SKU-<doc>-<n> Drive filename (operator spec 2026-09-14);
    // null when the RMA had no items yet or the uploader skipped it.
    sku: varchar("sku", { length: 64 }),
    uploadedByUserId: varchar("uploaded_by_user_id", { length: 255 })
      .notNull()
      .references(() => users.id),
    uploadedAt: timestamp("uploaded_at").defaultNow().notNull(),
  },
  (t) => ({
    rmaIdx: index("idx_rma_photos_rma").on(t.rmaId),
  }),
);

export type RmaPhoto = typeof rmaPhotos.$inferSelect;
export type NewRmaPhoto = typeof rmaPhotos.$inferInsert;

// ---------------------------------------------------------------------------
// extensiv_receipts — one row per return-receipt email from Extensiv.
// Created by the Gmail poller when it classifies an incoming email as a
// return receipt. Operator reviews and confirms (or dismisses) each row.
// ---------------------------------------------------------------------------

export const EXTENSIV_RECEIPT_MATCH_KINDS = [
  "exact_tx_number",
  "exact_ref_string",
  "fuzzy_customer_sku",
  "no_match",
] as const;
export type ExtensivReceiptMatchKind = (typeof EXTENSIV_RECEIPT_MATCH_KINDS)[number];

export const extensivReceipts = mysqlTable(
  "extensiv_receipts",
  {
    id: varchar("id", { length: 24 }).primaryKey(),
    rmaId: varchar("rma_id", { length: 24 }).references(() => rmas.id),
    matchKind: mysqlEnum("match_kind", EXTENSIV_RECEIPT_MATCH_KINDS).notNull(),
    matchConfidence: decimal("match_confidence", { precision: 3, scale: 2 }),
    txNumber: varchar("tx_number", { length: 64 }),
    refString: varchar("ref_string", { length: 255 }),
    parsedItemsJson: json("parsed_items_json"),
    inferredCustomerName: varchar("inferred_customer_name", { length: 255 }),
    gmailMessageId: varchar("gmail_message_id", { length: 255 }).unique().notNull(),
    dismissedAt: timestamp("dismissed_at"),
    dismissedReason: varchar("dismissed_reason", { length: 64 }),
    dismissedByUserId: varchar("dismissed_by_user_id", { length: 255 }).references(
      () => users.id,
    ),
    classifiedAt: timestamp("classified_at").defaultNow().notNull(),
    confirmedAt: timestamp("confirmed_at"),
    confirmedByUserId: varchar("confirmed_by_user_id", { length: 255 }).references(
      () => users.id,
    ),
  },
  (t) => ({
    rmaIdx: index("idx_extensiv_receipts_rma").on(t.rmaId),
    classifiedIdx: index("idx_extensiv_receipts_classified").on(t.classifiedAt),
  }),
);

export type ExtensivReceipt = typeof extensivReceipts.$inferSelect;
export type NewExtensivReceipt = typeof extensivReceipts.$inferInsert;

// ---------------------------------------------------------------------------
// email_rma_links — maps Gmail message IDs to RMA IDs (auto-linked or manual).
// ---------------------------------------------------------------------------

export const emailRmaLinks = mysqlTable(
  "email_rma_links",
  {
    gmailMessageId: varchar("gmail_message_id", { length: 64 }).notNull(),
    rmaId: varchar("rma_id", { length: 24 }).notNull(),
    source: mysqlEnum("source", ["auto", "manual"]).notNull().default("auto"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.gmailMessageId, t.rmaId] }),
    rmaIdx: index("email_rma_links_rma_idx").on(t.rmaId),
    gmailIdx: index("email_rma_links_gmail_idx").on(t.gmailMessageId),
  }),
);

export type EmailRmaLink = typeof emailRmaLinks.$inferSelect;
