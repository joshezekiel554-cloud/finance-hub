import { describe, expect, it } from "vitest";
import { briefWindowStart } from "./money-brief.js";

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
