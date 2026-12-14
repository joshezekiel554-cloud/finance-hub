import { describe, expect, it, vi, beforeEach } from "vitest";

// Each db.select(...).from(...).where(...) call pops the next queued result.
const queue = vi.hoisted(() => ({ results: [] as unknown[][] }));
vi.mock("../../db/index.js", () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => queue.results.shift() ?? [] }) }),
  },
}));

import { loadSplitUninvoicedFacts } from "./split-signal-loads.js";

const now = new Date("2026-12-14T16:00:00Z");

beforeEach(() => {
  queue.results = [];
});

describe("loadSplitUninvoicedFacts — engine backup trigger", () => {
  it("raises a shipped split that has no ship email and no invoice", async () => {
    queue.results = [
      [], // email_log: no ship emails at all
      [
        { docNumber: "110391", customerId: "c1", status: "sent" }, // parent
      ],
      [{ id: "c1", displayName: "Creative Elements" }],
    ];
    const facts = await loadSplitUninvoicedFacts(now, async () => [
      { ref: "SHOP110391-1", state: "shipped", items: [{ sku: "NHRA01", qty: 2 }, { sku: "WCRA01", qty: 0 }], shipDate: "2026-12-11T13:00" },
      { ref: "SHOP110402-1", state: "allocated", items: [{ sku: "X", qty: 1 }], shipDate: null },
      { ref: "SHOP#KUUPRPHC2J-1", state: "shipped", items: [{ sku: "WCRS01", qty: 1 }], shipDate: "2026-12-11T13:00" },
    ]);
    expect(facts).toEqual([
      expect.objectContaining({
        docNumber: "110391-1",
        parentDocNumber: "110391",
        units: 2,
        skus: ["NHRA01"],
        customerId: "c1",
        customerName: "Creative Elements",
      }),
    ]);
  });

  it("stays quiet once the -N invoice exists, and survives a feed failure", async () => {
    queue.results = [[], [{ docNumber: "110391-1", customerId: "c1", status: "sent" }, { docNumber: "110391", customerId: "c1", status: "paid" }], []];
    expect(
      await loadSplitUninvoicedFacts(now, async () => [
        { ref: "SHOP110391-1", state: "shipped", items: [{ sku: "NHRA01", qty: 2 }], shipDate: "2026-12-11" },
      ]),
    ).toEqual([]);

    queue.results = [[]];
    expect(
      await loadSplitUninvoicedFacts(now, async () => {
        throw new Error("hub down");
      }),
    ).toEqual([]);
  });
});
