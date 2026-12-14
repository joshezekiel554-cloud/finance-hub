// Pick the env file based on NODE_ENV. pm2 sets NODE_ENV=production via
// ecosystem.config.cjs BEFORE node imports this module, so process.env.NODE_ENV
// is reliable here. Dev / local stays on `.env`; prod loads `.env.production`.
// Falls back to `.env` if the prod file is missing (e.g. running locally with
// NODE_ENV=production for testing).
import { config as loadDotenv } from "dotenv";
import { existsSync } from "node:fs";

const envFile =
  process.env.NODE_ENV === "production" && existsSync(".env.production")
    ? ".env.production"
    : ".env";
loadDotenv({ path: envFile });

import { z } from "zod";

// Helper: dotenv populates empty strings for lines like `KEY=`. Zod's
// .optional() accepts undefined but not "" — so for secret-style fields
// we treat empty strings as "unset".
const optionalSecret = (minLen?: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v == null || v === "" ? undefined : v))
    .pipe(
      minLen != null
        ? z.string().min(minLen).optional()
        : z.string().optional(),
    );

const boolish = z
  .union([z.string(), z.boolean()])
  .transform((v) => (typeof v === "boolean" ? v : v.toLowerCase() === "true"));

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3001),
  PUBLIC_URL: z.string().url().default("http://localhost:3001"),

  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  REDIS_URL: z.string().min(1, "REDIS_URL is required"),

  AUTH_SECRET: z.string().min(32, "AUTH_SECRET must be at least 32 chars"),
  AUTH_URL: z.string().url(),
  AUTH_GOOGLE_CLIENT_ID: z.string().min(1),
  AUTH_GOOGLE_CLIENT_SECRET: z.string().min(1),
  // Comma-separated allow-list of emails permitted to sign in. Lowercased.
  // Empty in dev is allowed (auth plugin warns); production should set this.
  ALLOWED_EMAILS: z
    .string()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
        .join(","),
    ),

  // Comma-separated allow-list of emails with elevated (admin) privileges.
  // Used to gate destructive routes like force-status overrides and hard
  // deletes. Lowercased + de-duplicated. Empty = no admins (those routes
  // 403 for everyone). Distinct from ALLOWED_EMAILS — that's the sign-in
  // gate; this is the role gate within the app.
  ADMIN_EMAILS: z
    .string()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
        .join(","),
    ),

  CRYPTO_KEY: z
    .string()
    .regex(/^[0-9a-f]{64}$/i, "CRYPTO_KEY must be 64 hex chars (32 bytes)"),

  ANTHROPIC_API_KEY: z.string().min(1),

  QB_CLIENT_ID: z.string().min(1),
  QB_CLIENT_SECRET: z.string().min(1),
  QB_REALM_ID: z.string().min(1),
  QB_REDIRECT_URI: z.string().url(),

  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),

  SHOPIFY_STORE_DOMAIN: z.string().min(1),
  SHOPIFY_ADMIN_TOKEN: z.string().min(1),
  SHOPIFY_API_VERSION: z.string().min(1).default("2025-01"),
  SHOPIFY_CLIENT_ID: z.string().min(1),
  SHOPIFY_CLIENT_SECRET: z.string().min(1),

  // Extensiv (Blue Chip WMS / 3PL Central REST). READ-ONLY client-credentials
  // app token: used to show each shipment's warehouse charges (shipping cost)
  // on Invoicing Today. Deliberately no user_login_id; that is what grants
  // order writes, and finance must not have it. All optional; the feature
  // hides itself when unset.
  EXTENSIV_CLIENT_ID: optionalSecret(),
  EXTENSIV_CLIENT_SECRET: optionalSecret(),
  EXTENSIV_TPL_GUID: optionalSecret(),

  MONDAY_API_TOKEN: z.string().optional().default(""),
  MONDAY_ENABLED: boolish.default(false),
  // Board id for the USA Stores Information board — source of truth for
  // a one-off terms backfill. After the sync the operator manages terms
  // inside this app, so this id is only used by the sync routes.
  MONDAY_TERMS_BOARD_ID: z.string().optional().default(""),

  SENTRY_DSN: z.string().optional().default(""),
  LOG_LEVEL: z
    .enum(["trace", "debug", "info", "warn", "error", "fatal"])
    .optional(),

  // Shadow mode: when true, write-side jobs (sending emails, mutating QBO,
  // mutating Shopify) short-circuit and only log what they would have done.
  // Read-side syncs (QB pull, Gmail poll) still run normally — the flag only
  // gates outbound effects. Defaults to true in dev/test, false in production
  // (resolved post-parse below).
  SHADOW_MODE: z
    .union([z.string(), z.boolean()])
    .transform((v) => (typeof v === "boolean" ? v : v.toLowerCase() === "true"))
    .optional(),

  // Daily chase digest recipient. When SHADOW_MODE is false the digest job
  // emails this address. In shadow mode the value is logged but no email is
  // sent. Defaults empty so the digest job is a no-op until configured.
  CHASE_DIGEST_RECIPIENT: z.string().optional().default(""),

  // Dev-only auth bypass. When NODE_ENV !== production AND this email is
  // set, requireAuth synthesizes a session for the matching user (creating
  // the row on first use). Real Google OAuth is still wired and works in
  // parallel; this just skips the OAuth dance for local development. The
  // server logs a loud warning at boot when this is active. UNSET in
  // production — the auth helper hard-fails if both DEV_USER_EMAIL is set
  // and NODE_ENV is production.
  DEV_USER_EMAIL: z.string().email().optional(),

  // Shared service token for the Inbox↔Finance integration. The sibling
  // Inbox app (same VPS) sends `Authorization: Bearer <this>` on every
  // /api/ext request; requireServiceToken compares against it. Operator
  // generates it (`openssl rand -hex 32`) and sets the SAME value in both
  // apps' env. Optional so local/dev boot doesn't require it — but when
  // UNSET the /api/ext routes refuse all callers (fail-closed). Min 32 so a
  // weak token can't slip in.
  FINANCE_SERVICE_TOKEN: optionalSecret(32),

  // --- Shared tasks: finance → inbox direction (the FLIP of FINANCE_SERVICE_TOKEN) ---
  // For the unified-tasks feature finance is a CLIENT of the inbox task engine:
  // it calls INTO inbox (`GET /api/svc/members`, `POST /api/svc/tasks`, …) with
  // `Authorization: Bearer <INBOX_SERVICE_TOKEN>`. Mirror of how inbox calls our
  // /api/ext. Operator generates the token (`openssl rand -hex 32`) and sets the
  // SAME value in both apps' env. optionalSecret(32) — same shape as
  // FINANCE_SERVICE_TOKEN above, so local/dev/test boot isn't blocked; the inbox
  // client fails-closed when it's unset. MUST be set on the VPS before the
  // shared-tasks flag flips; min 32 bars weak tokens.
  INBOX_SERVICE_TOKEN: optionalSecret(32),
  // Base URL of the sibling Inbox service. Same VPS → loopback by default
  // (mirror of inbox's FINANCE_BASE_URL=127.0.0.1:3001). Server-to-server ONLY.
  INBOX_BASE_URL: z.string().url().default("http://127.0.0.1:3002"),
  // PUBLIC origin of the inbox app — used to build the iframe `src` for the
  // embedded tasks board (the browser loads it, so it must be the externally
  // reachable URL, NOT the loopback INBOX_BASE_URL above).
  INBOX_PUBLIC_URL: z.string().url().default("https://inbox.feldart.com"),
  // HMAC secret used (in M1) to mint the short-lived embed/viewer token inbox
  // validates to scope the embedded board to a member. Registered now; no logic
  // consumes it yet this milestone. optionalSecret so dev boot is unblocked;
  // required on the VPS before M1 ships.
  TASKS_EMBED_SIGNING_SECRET: optionalSecret(32),

  // --- Feldart Hub (hub.feldart.com) — unified shell, phase 1 ---
  // Shared HMAC secret the hub mints sign-in handoff tokens with (GET
  // /auth/hub) and Home-tile service tokens (GET /api/ext/hub-summary).
  // Source of truth on the VPS: ~/.hub-sso-secret. Unset → both routes 503.
  HUB_SSO_SECRET: optionalSecret(32),
  // Per-app hub secret (roadmap #3, 2026-11-04): only the hub and finance
  // hold it, so another app holding the shared secret can't mint finance
  // tokens. Cutover: set this, keep the shared one; when the hub signs with
  // it, set HUB_SHARED_SECRET_RETIRED=1 to stop accepting HUB_SSO_SECRET.
  HUB_SECRET_FINANCE: optionalSecret(32),
  // Hub phase 3 "season-missed" signal: the SKU → season map, served by the
  // hub's proxy of the engine (prod: http://127.0.0.1:3020/api/svc/sku-map).
  // Called with an app→hub token signed with HUB_SECRET_FINANCE. Unset (or
  // no HUB_SECRET_FINANCE) = the check is skipped silently.
  SKU_MAP_URL: optionalSecret().pipe(z.string().url().optional()),
  // Split-shipment backup trigger (2026-12-14): the engine's split-orders feed
  // via the hub proxy (prod: http://127.0.0.1:3020/api/svc/split-orders),
  // app→hub token signed with HUB_SECRET_FINANCE. Unset = emails only.
  SPLIT_ORDERS_URL: optionalSecret().pipe(z.string().url().optional()),
  HUB_SHARED_SECRET_RETIRED: z
    .string()
    .default("")
    .transform((v) => v === "1" || v.toLowerCase() === "true"),
  // When set, POST /api/ext/proposals/:id/confirm|cancel accepts ONLY
  // confirm-scoped tokens bound to that proposal (hub HUB_CONFIRM_TOKENS=1).
  HUB_CONFIRM_TOKENS_REQUIRED: z
    .string()
    .default("")
    .transform((v) => v === "1" || v.toLowerCase() === "true"),
  // Feldart AI ops tools (invoice lookup + PDF, payments, RMA status) are
  // for these members only — finance's own copy of the hub's
  // OPS_AGENT_EMAILS. A call needs the hub token's ops:true claim AND an
  // email on this list. Empty = nobody.
  FINANCE_AI_OPS_EMAILS: z
    .string()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
        .join(","),
    ),
  // Origin allowed to frame finance, added to the frame-ancestors CSP next
  // to 'self'. The hub loads finance in an iframe.
  HUB_PARENT_ORIGIN: z.string().url().default("https://hub.feldart.com"),

  // --- Hold Orders app (holdorders.feldart.com), served by THIS server ---
  // Requests whose Host matches HOLDORDERS_HOST get the Hold Orders SPA
  // (dist/web/holds.html) instead of finance's. Bare hostname, no port.
  HOLDORDERS_HOST: z
    .string()
    .default("holdorders.feldart.com")
    .transform((v) => v.trim().toLowerCase()),
  // Emails that may use Hold Orders ONLY (the salesman). They can sign in via
  // the hub handoff on the holdorders host; every other finance route
  // rejects them (requireAuth 403s a holds-only account). ADMIN_EMAILS users
  // get Hold Orders + rules editing. Lowercased csv, empty = nobody.
  HOLDORDERS_EMAILS: z
    .string()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
        .join(","),
    ),
  // inbox-4's "resolve the ⚠ HOLD thread" endpoint, e.g.
  // https://inbox.feldart.com/api/svc/holds/resolve. Called fire-and-forget
  // on every hold release with the INBOX_SERVICE_TOKEN bearer. Unset = skip.
  INBOX_HOLD_RESOLVE_URL: z
    .string()
    .optional()
    .transform((v) => (v == null || v.trim() === "" ? undefined : v.trim()))
    .pipe(z.string().url().optional()),

  VOCATECH_API_KEY: optionalSecret(1),
  VOCATECH_WEBHOOK_SECRET: optionalSecret(1),
  // E.164 or 10-digit US sender number registered to your Vocatech tenant.
  // Required for outbound SMS — the API rejects sends without it.
  VOCATECH_FROM_NUMBER: optionalSecret(7),
});

// SHADOW_MODE has a NODE_ENV-derived default applied in loadEnv(), so the
// cached env always has it as a concrete boolean — narrow the inferred type.
type RawEnv = z.infer<typeof schema>;
export type Env = Omit<RawEnv, "SHADOW_MODE"> & { SHADOW_MODE: boolean };

let cached: Env | undefined;

export function loadEnv(): Env {
  if (cached) return cached;

  const result = schema.safeParse(process.env);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    console.error(`\nInvalid environment configuration:\n${issues}\n`);
    throw new Error("Environment validation failed. See errors above.");
  }
  // SHADOW_MODE defaults depend on NODE_ENV: dev/test → true, prod → false.
  // Done post-parse since zod's default() can't reference another field.
  const shadowMode =
    result.data.SHADOW_MODE ?? result.data.NODE_ENV !== "production";
  cached = { ...result.data, SHADOW_MODE: shadowMode };
  return cached;
}

export const env = new Proxy({} as Env, {
  get(_, prop: string) {
    return loadEnv()[prop as keyof Env];
  },
});
