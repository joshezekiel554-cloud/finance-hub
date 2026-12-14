// /api/ext/split-shipments — invoice status per split ref for the hub card.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

const state = vi.hoisted(() => ({
  claims: null as { email: string } | null,
  rows: [] as Array<{ id: string; docNumber: string | null; status: string | null; total: string; balance: string; customerId: string | null }>,
}));

vi.mock("../../lib/env.js", async (orig) => {
  const actual = (await orig()) as { env: Record<string, unknown> };
  return { env: { ...actual.env, ALLOWED_EMAILS: "josh@x.com,shaya@x.com", PUBLIC_URL: "https://finance.example/" } };
});

vi.mock("../lib/hub-service-auth.js", () => ({
  requireHubService: vi.fn((_req: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (!state.claims) {
      reply.code(401).send({ error: "no token" });
      return null;
    }
    return state.claims;
  }),
}));

vi.mock("../../db/index.js", () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => state.rows }) }),
  },
}));

import { splitShipmentsRoute } from "./ext-split-shipments.js";

let app: FastifyInstance;
beforeEach(async () => {
  state.claims = null;
  state.rows = [];
  app = Fastify();
  await app.register(splitShipmentsRoute, { prefix: "/api/ext" });
  await app.ready();
});
afterEach(async () => {
  await app.close();
});
const get = (url: string) => app.inject({ method: "GET", url });

describe("GET /api/ext/split-shipments", () => {
  it("401 without a token, 403 for non-staff", async () => {
    expect((await get("/api/ext/split-shipments?refs=SHOP1-1")).statusCode).toBe(401);
    state.claims = { email: "guest@else.com" };
    expect((await get("/api/ext/split-shipments?refs=SHOP1-1")).statusCode).toBe(403);
  });

  it("maps refs to their -N invoice, null when missing or not a numeric split", async () => {
    state.claims = { email: "josh@x.com" };
    state.rows = [
      { id: "i1", docNumber: "110386-1", status: "paid", total: "200.50", balance: "0.00", customerId: "c1" },
      { id: "i2", docNumber: "110480-1", status: "partial", total: "572.00", balance: "100.00", customerId: null },
    ];
    const res = await get("/api/ext/split-shipments?refs=SHOP110386-1,SHOP110480-1,SHOP110391-1,SHOP%23KUUPRPHC2J-1");
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({
      byRef: {
        "SHOP110386-1": {
          invoice: { number: "110386-1", status: "paid", total: 200.5, balance: 0, link: "https://finance.example/customers/c1?tab=invoices" },
        },
        "SHOP110480-1": {
          invoice: { number: "110480-1", status: "open", total: 572, balance: 100, link: "https://finance.example/invoicing" },
        },
        "SHOP110391-1": { invoice: null },
        "SHOP#KUUPRPHC2J-1": { invoice: null },
      },
    });
  });
});
