import { describe, expect, it } from "vitest";
import { addBusinessTime, businessTimeBetween, instantOf, type Hours } from "../../src/hours.js";
import { weekRanges } from "../../src/settings.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
/** Every day named by its index (Monday 0), from and to in hours. */
const hours = (timezone: string, days: number[], from: number, to: number, holidays: Hours["holidays"] = []): Hours => ({
  timezone,
  week: days.map((d) => [d * 1440 + from * 60, d * 1440 + to * 60] as const),
  holidays,
});
const ALL = [0, 1, 2, 3, 4, 5, 6];
// Sunday to Thursday, 10 to 18, as shops in Dhaka keep.
const DHAKA = hours("Asia/Dhaka", [0, 1, 2, 3, 6], 10, 18);

describe("a week in one zone", () => {
  it("counts only open time", () => {
    // Thursday 2026-12-24 17:00 in Dhaka: one hour is left, then Friday and Saturday are closed.
    expect(iso(addBusinessTime(DHAKA, at("2026-12-24T11:00:00Z"), 60 * MIN))).toBe("2026-12-24T12:00:00Z");
    expect(iso(addBusinessTime(DHAKA, at("2026-12-24T11:00:00Z"), 61 * MIN))).toBe("2026-12-27T04:01:00Z");
    // A message at night waits for the morning.
    expect(iso(addBusinessTime(DHAKA, at("2026-12-22T20:00:00Z"), 30 * MIN))).toBe("2026-12-23T04:30:00Z");
  });

  it("skips holidays", () => {
    const h = { ...DHAKA, holidays: [["2026-12-27", "2026-12-29"]] as const };
    expect(iso(addBusinessTime(h, at("2026-12-24T11:00:00Z"), 61 * MIN))).toBe("2026-12-29T04:01:00Z");
  });

  it("without hours never stops", () => {
    expect(iso(addBusinessTime(undefined, at("2026-12-25T00:00:00Z"), 90 * MIN))).toBe("2026-12-25T01:30:00Z");
    expect(businessTimeBetween(undefined, 0, 5)).toBe(5);
  });

  it("measures what it adds", () => {
    const from = at("2026-12-20T00:00:00Z");
    for (const m of [1, 59, 480, 481, 2_400, 10_000]) {
      expect(businessTimeBetween(DHAKA, from, addBusinessTime(DHAKA, from, m * MIN))).toBe(m * MIN);
    }
    expect(businessTimeBetween(DHAKA, from, from)).toBe(0);
    expect(businessTimeBetween(DHAKA, from, from - HOUR)).toBe(0);
  });

  it("keeps a shift past midnight whole", () => {
    const night: Hours = { timezone: "Asia/Dhaka", week: [[22 * 60, 26 * 60]], holidays: [] }; // Monday 22:00 to Tuesday 02:00
    expect(iso(addBusinessTime(night, at("2026-12-21T15:00:00Z"), 3 * HOUR))).toBe("2026-12-21T19:00:00Z");
  });

  it("refuses hours that never open", () => {
    const never: Hours = { timezone: "UTC", week: [[0, 60]], holidays: [["2000-01-01", "2100-01-01"]] };
    expect(addBusinessTime(never, at("2026-12-25T00:00:00Z"), MIN)).toBeGreaterThan(at("2036-01-01T00:00:00Z"));
  });
});

describe("clocks that change", () => {
  it("a day of 23 and of 25 hours", () => {
    const day = hours("Europe/London", ALL, 0, 24);
    expect(businessTimeBetween(day, at("2026-03-29T00:00:00Z"), at("2026-03-29T23:00:00Z"))).toBe(23 * HOUR);
    expect(businessTimeBetween(day, at("2026-10-24T23:00:00Z"), at("2026-10-26T00:00:00Z"))).toBe(25 * HOUR);
  });

  it("opens at the same wall time on both sides", () => {
    const nine = hours("America/New_York", ALL, 9, 17);
    // Clocks go forward on Sunday 2026-03-08: 09:00 is 14:00Z before and 13:00Z after.
    expect(iso(addBusinessTime(nine, at("2026-03-07T22:00:00Z"), MIN))).toBe("2026-03-08T13:01:00Z");
    expect(iso(addBusinessTime(nine, at("2026-03-06T22:00:00Z"), MIN))).toBe("2026-03-07T14:01:00Z");
    // And back on Sunday 2026-11-01.
    expect(iso(addBusinessTime(nine, at("2026-10-31T21:00:00Z"), MIN))).toBe("2026-11-01T14:01:00Z");
  });

  it("a shift over the skipped or the repeated hour is as long as it really is", () => {
    const night = hours("America/New_York", [6], 0, 6);
    expect(businessTimeBetween(night, at("2026-03-08T05:00:00Z"), at("2026-03-08T20:00:00Z"))).toBe(5 * HOUR);
    expect(businessTimeBetween(night, at("2026-11-01T04:00:00Z"), at("2026-11-01T20:00:00Z"))).toBe(7 * HOUR);
  });

  it("a time that does not exist is the moment the clocks jump; one that comes twice is its first", () => {
    const wall = (s: string) => Date.parse(`${s}Z`);
    expect(iso(instantOf("America/New_York", wall("2026-03-08T02:30:00")))).toBe("2026-03-08T07:00:00Z");
    expect(iso(instantOf("America/New_York", wall("2026-11-01T01:30:00")))).toBe("2026-11-01T05:30:00Z");
    expect(iso(instantOf("Australia/Lord_Howe", wall("2026-10-04T02:15:00")))).toBe("2026-10-03T15:30:00Z"); // half an hour
    expect(iso(instantOf("Asia/Kathmandu", wall("2026-12-25T00:00:00")))).toBe("2026-12-24T18:15:00Z");
  });
});

it("writes a week as the ranges the database keeps", () => {
  expect(weekRanges([{ day: "mon", from: "09:00", to: "17:30" }, { day: "sun", from: "00:00", to: "24:00" }])).toBe("{[540,1050),[8640,10080)}");
});
