import { afterEach, describe, expect, it, vi } from "vitest";
import { api, parseAnswer, Problem, query } from "../src/api.js";
import { formatMinor, parseMinor } from "../src/money.js";
import { endOfDay } from "../src/dates.js";

afterEach(() => vi.unstubAllGlobals());

describe("amounts", () => {
  it("survive the wire to the last digit, whether sent as a number or a string", () => {
    const v = parseAnswer('{"amount_minor":9223372036854775807,"x":{"residual_minor":-9007199254740993},"captured_minor":"12","count":3}') as Record<string, unknown>;
    expect(v).toEqual({ amount_minor: "9223372036854775807", x: { residual_minor: "-9007199254740993" }, captured_minor: "12", count: 3 });
  });

  it("are refused rather than rounded when they are not whole", () => {
    expect(() => parseAnswer('{"amount_minor":1.5}')).toThrow(Problem);
    expect(() => parseAnswer('{"amount_minor":1e3}')).toThrow(Problem);
  });

  it("are written exactly, with the currency's own decimals", () => {
    expect(formatMinor("9223372036854775807", "BDT")).toBe("92,233,720,368,547,758.07");
    expect(formatMinor("-1250050", "BDT")).toBe("\u221212,500.50");
    expect(formatMinor("-5", "BDT")).toBe("\u22120.05");
    expect(formatMinor("1500", "JPY")).toBe("1,500");
    expect(formatMinor("1500", "KWD")).toBe("1.500");
    expect(formatMinor("0", "BDT")).toBe("0.00");
  });

  it("are read back from what a person types", () => {
    expect(parseMinor("1,000.00", "BDT")).toBe("100000");
    expect(parseMinor("12,50,000", "BDT")).toBe("125000000");
    expect(parseMinor("0", "BDT")).toBe("0");
    for (const comma of ["12,50", "1,5", ",500", "1,00,00"]) expect(parseMinor(comma, "BDT")).toBeUndefined();
    for (const bad of ["", "abc", "1.005", "1.2.3"]) {
      expect(parseMinor(bad, "BDT")).toBeUndefined();
    }
  });
});

describe("requests", () => {
  const answer = (status: number, body: string) => vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(body, { status }))));

  it("turn a problem document into a Problem with its extras", async () => {
    answer(409, '{"status":409,"code":"version_conflict","detail":"changed","current":{"version":3}}');
    await expect(api("x")).rejects.toMatchObject({ status: 409, code: "version_conflict", message: "changed", extra: { current: { version: 3 } } });
  });

  it("survive an answer that is not one of ours", async () => {
    answer(502, "<html>Bad gateway</html>");
    await expect(api("x")).rejects.toMatchObject({ status: 502, code: "unknown" });
  });

  it("say that a write whose answer was lost may have been done", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("network"))));
    await expect(api("x", { method: "POST", body: {} })).rejects.toMatchObject({ code: "outcome_unknown" });
    await expect(api("x")).rejects.toMatchObject({ code: "offline" });
  });

  it("leave empty filters out of the address", () => {
    expect(query({ a: "", b: null, c: undefined, d: "x y", e: 0 })).toBe("?d=x+y&e=0");
    expect(query({})).toBe("");
  });
});

describe("days", () => {
  it("end when they do where the merchant is", () => {
    expect(endOfDay("2026-12-31", "Asia/Dhaka")).toBe("2026-12-31T17:59:59.000Z");
    expect(endOfDay("2026-12-31", "America/New_York")).toBe("2027-01-01T04:59:59.000Z");
    expect(endOfDay("2026-12-31", "Pacific/Kiritimati")).toBe("2026-12-31T09:59:59.000Z");
    // The day the clocks go back is 25 hours long.
    expect(endOfDay("2026-11-01", "America/New_York")).toBe("2026-11-02T04:59:59.000Z");
  });
});
