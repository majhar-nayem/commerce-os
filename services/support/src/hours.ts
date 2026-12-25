// Business time (SUP-4, money-and-rounding M7). A clock counts only while the merchant is open: a weekly
// schedule in the merchant's own IANA time zone, minus holidays. Opening hours are wall-clock times, so they
// are turned into instants day by day, and the day a zone changes its clocks is as long as it really is:
//
//   spring forward   an opening time that does not exist starts when the clocks have moved; a shift over the
//                    gap is an hour shorter
//   fall back        a shift over the repeated hour is an hour longer
//
// Everything here is a pure function of its arguments, in milliseconds since the epoch.

export interface Hours {
  timezone: string;
  /** Minutes since Monday 00:00, half open, sorted and disjoint. */
  week: readonly (readonly [number, number])[];
  /** Local dates, half open: ["2026-12-16", "2026-12-17"] is one day. */
  holidays: readonly (readonly [string, string])[];
}

const MINUTE = 60_000;
const DAY = 86_400_000;
const DAY_MINUTES = 1_440;
/** A schedule that offers no time at all within this many days is a mistake, not a long wait. */
const HORIZON_DAYS = 3_660;

const formats = new Map<string, Intl.DateTimeFormat>();
function format(zone: string): Intl.DateTimeFormat {
  let f = formats.get(zone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formats.set(zone, f);
  }
  return f;
}

/** How far the zone is ahead of UTC at an instant. */
function offset(zone: string, at: number): number {
  const p: Record<string, number> = {};
  for (const { type, value } of format(zone).formatToParts(at)) {
    p[type] = Number(value);
  }
  const wall = Date.UTC(p.year ?? 0, (p.month ?? 1) - 1, p.day, p.hour, p.minute, p.second);
  return wall - Math.floor(at / 1000) * 1000;
}

/**
 * The instant a wall-clock time stands for (`wall` is that time read as if it were UTC). A time that occurs
 * twice is its first occurrence; one that is skipped is the moment the clocks jump.
 */
export function instantOf(zone: string, wall: number): number {
  const before = offset(zone, wall - DAY);
  const after = offset(zone, wall + DAY);
  const a = wall - before;
  if (offset(zone, a) === before) {
    return a;
  }
  const b = wall - after;
  if (offset(zone, b) === after) {
    return b;
  }
  // Skipped. The jump lies between the two readings: find it.
  let lo = Math.min(a, b);
  let hi = Math.max(a, b);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (offset(zone, mid) === before) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return hi;
}

/** The local date an instant falls on, as midnight UTC of that date. */
function localDay(zone: string, at: number): number {
  return Math.floor((at + offset(zone, at)) / DAY) * DAY;
}

/** The opening intervals of one local day, as instants. */
function openOn(h: Hours, day: number): [number, number][] {
  const iso = new Date(day).toISOString().slice(0, 10);
  if (h.holidays.some(([from, to]) => iso >= from && iso < to)) {
    return [];
  }
  const start = ((new Date(day).getUTCDay() + 6) % 7) * DAY_MINUTES;
  const out: [number, number][] = [];
  for (const [from, to] of h.week) {
    const a = Math.max(from, start);
    const b = Math.min(to, start + DAY_MINUTES);
    if (a >= b) {
      continue;
    }
    const x = instantOf(h.timezone, day + (a - start) * MINUTE);
    const y = instantOf(h.timezone, day + (b - start) * MINUTE);
    if (x < y) {
      out.push([x, y]);
    }
  }
  return out;
}

function* openFrom(h: Hours, from: number): Generator<[number, number]> {
  const first = localDay(h.timezone, from);
  for (let i = 0; i < HORIZON_DAYS; i++) {
    for (const [a, b] of openOn(h, first + i * DAY)) {
      if (b > from) {
        yield [Math.max(a, from), b];
      }
    }
  }
}

/**
 * The instant by which `ms` of business time has passed since `from`, or ten years on when the hours are too
 * few: a ticket must open whatever a policy says. Without hours, time never stops.
 */
export function addBusinessTime(h: Hours | undefined, from: number, ms: number): number {
  if (h === undefined || ms <= 0) {
    return from + Math.max(ms, 0);
  }
  let left = ms;
  for (const [a, b] of openFrom(h, from)) {
    if (b - a >= left) {
      return a + left;
    }
    left -= b - a;
  }
  return from + HORIZON_DAYS * DAY;
}

/** The business time between two instants; 0 when `to` is not after `from`. */
export function businessTimeBetween(h: Hours | undefined, from: number, to: number): number {
  if (to <= from) {
    return 0;
  }
  if (h === undefined) {
    return to - from;
  }
  let sum = 0;
  for (const [a, b] of openFrom(h, from)) {
    if (a >= to) {
      break;
    }
    sum += Math.min(b, to) - a;
  }
  return sum;
}
