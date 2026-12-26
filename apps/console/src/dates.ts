// Days as a merchant means them: in the merchant's time zone, whatever the reader's is.

/** The calendar day it is somewhere: "2026-12-26". */
export function dayIn(zone: string, at: number = Date.now()): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** A number of days later. A plain date has no zone, so this cannot stumble over a clock change. */
export const addDays = (day: string, n: number): string => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);

/** The last second of a day somewhere, as an instant. */
export function endOfDay(day: string, zone: string): string {
  // The next day's first instant: zones are at most 14 hours from UTC, and change in quarter hours.
  const next = addDays(day, 1);
  let at = Date.parse(next) - 15 * 3_600_000;
  while (dayIn(zone, at) < next) {
    at += 900_000;
  }
  return new Date(at - 1_000).toISOString();
}

/** The instant a clock on the wall somewhere shows a day and a time: "2026-12-26", "09:30". */
export function instantIn(zone: string, day: string, time = "00:00"): string {
  const wall = Date.parse(`${day}T${time}:00Z`);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const shown = (at: number): number => {
    const p = Object.fromEntries(parts.formatToParts(at).map((x) => [x.type, x.value]));
    return Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`);
  };
  // The first guess can sit on the other side of a clock change; the second then knows the offset there.
  let at = wall - (shown(wall) - wall);
  at -= shown(at) - wall;
  // A time the clocks skip (a midnight, in some zones) is one just after them, never the day before.
  while (shown(at) < wall) {
    at += 900_000;
  }
  return new Date(at).toISOString();
}
