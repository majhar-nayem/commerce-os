// How often one shopper may ask for what costs the shop something: a cart that is kept, goods put
// aside, a code tried. Counted in this process, so each instance of the edge allows as much again.
import { timingSafeEqual } from "node:crypto";
import { isIPv6 } from "node:net";
import { Problem } from "./problem.js";

const WINDOW_MS = 60_000;
/** Addresses are the visitor's to choose from; past this many, the new ones count as one. */
const REMEMBERED = 100_000;

/** All of those whom nobody names may sign in this many times as often as one. */
const TOGETHER = 10;

/** "starts": carts and checkouts. "asks": quotes, bag lines and payments. "signs": passwords tried and links asked for. */
export type Kind = "starts" | "asks" | "signs";

export class Limits {
  private counts = new Map<string, number>();
  private until = 0;

  constructor(
    private readonly perMinute: Record<Kind, number>,
    private readonly now: () => number = Date.now,
    private readonly remembered = REMEMBERED,
  ) {}

  /**
   * Counts one, or refuses it with 429. When nobody says who asks, only signing in is counted, for all of
   * them together: each try costs a slow hash or sends a letter, whoever it is that tries.
   */
  take(kind: Kind, address: string | undefined): void {
    if (address === undefined && kind !== "signs") {
      return;
    }
    const now = this.now();
    if (now >= this.until) {
      this.counts = new Map();
      this.until = now + WINDOW_MS;
    }
    let key = address === undefined ? `${kind} nobody says who` : `${kind} ${network(address)}`;
    if (!this.counts.has(key) && this.counts.size >= this.remembered) {
      key = `${kind} everybody else`;
    }
    const n = (this.counts.get(key) ?? 0) + 1;
    if (n > this.perMinute[kind] * (address === undefined ? TOGETHER : 1)) {
      throw new Problem(429, "too_many_requests", "too many requests from this address: wait a minute");
    }
    this.counts.set(key, n);
  }
}

/** One household has a whole /64 of IPv6 to itself. */
export function network(address: string): string {
  const plain = address.toLowerCase().replace(/^::ffff:(?=\d+\.)/, "").split("%", 1)[0] as string;
  if (!isIPv6(plain)) {
    return plain;
  }
  const [head = "", tail] = plain.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const all = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return all.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

/** Whether a request comes from a storefront that was given the token. */
export function vouched(sent: string | string[] | undefined, token: string): boolean {
  if (token === "" || typeof sent !== "string") {
    return false;
  }
  const [a, b] = [Buffer.from(sent), Buffer.from(token)];
  return a.length === b.length && timingSafeEqual(a, b);
}
