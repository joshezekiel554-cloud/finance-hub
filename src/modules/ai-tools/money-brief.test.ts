import { describe, expect, it } from "vitest";
import { briefWindowStart, newYorkMidnight } from "./money-brief.js";

describe("New York midnight", () => {
  it("EST (winter) → 05:00Z, EDT (summer) → 04:00Z", () => {
    expect(newYorkMidnight("2026-12-01").toISOString()).toBe("2026-12-01T05:00:00.000Z");
    expect(newYorkMidnight("2026-07-01").toISOString()).toBe("2026-07-01T04:00:00.000Z");
  });
});

describe("money brief window", () => {
  it("normal weekday → yesterday (New York date)", () => {
    expect(briefWindowStart(new Date("2026-12-02T14:00:00Z"))).toBe("2026-12-01"); // Wed → Tue
  });
  it("Monday covers the weekend → Friday", () => {
    expect(briefWindowStart(new Date("2026-11-30T14:00:00Z"))).toBe("2026-11-27"); // Mon → Fri
  });
  it("Sunday → Friday", () => {
    expect(briefWindowStart(new Date("2026-11-29T14:00:00Z"))).toBe("2026-11-27");
  });
  it("uses the New York date, not UTC (01:00 UTC Wed is still Tue in New York)", () => {
    expect(briefWindowStart(new Date("2026-12-02T01:00:00Z"))).toBe("2026-11-30"); // NY Tue → Mon
  });
});
