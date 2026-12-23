// The cart store (Part 08 §8.24.6): carts are high-churn key-value data, not authoritative for anything
// financial (prices come from the quote, stock from inventory), so they live outside Postgres. This is
// the port; src/carts/redis.ts is the self-hosted adapter and src/carts/memory.ts the one for
// development and unit tests. They follow the contract the Python reference adapters in db/nosql are
// tested against: every change bumps the cart's version (so a checkout priced on an older cart is
// detectable), quantities are 1–999, a cart holds at most 50 lines, and a merged cart is closed.

export const MAX_LINES = 50;
export const MAX_QTY = 999;
export const ANON_TTL_MS = 30 * 24 * 3600 * 1000;
export const CUSTOMER_TTL_MS = 90 * 24 * 3600 * 1000;

export interface Cart {
  id: string;
  merchantID: string;
  currency: string;
  /** Starts at 0 and goes up by one with every change. */
  version: number;
  /** The signed-in owner; null for an anonymous cart. */
  customerID: string | null;
  /** SHA-256 (hex) of the anonymous cart's token; null for a customer's cart. */
  tokenHash: string | null;
  /** variant id → quantity; empty once merged. */
  lines: Map<string, number>;
  /** The cart this one was merged into: it is closed. */
  mergedInto: string | null;
}

export interface NewCart {
  id: string;
  merchantID: string;
  currency: string;
  customerID: string | null;
  tokenHash: string | null;
}

export type CartErrorCode =
  | "cart_exists"
  | "cart_not_found"
  | "cart_closed"
  | "version_mismatch"
  | "quantity_out_of_range"
  | "cart_full"
  | "cart_mismatch";

export class CartError extends Error {
  constructor(
    readonly code: CartErrorCode,
    message: string,
    /** The cart's version, for version_mismatch. */
    readonly current?: number,
  ) {
    super(message);
  }
}

export interface CartStore {
  create(tenantID: string, c: NewCart): Promise<Cart>;
  read(tenantID: string, cartID: string): Promise<Cart | null>;
  /**
   * Adds delta (negative removes) to a line; a line that reaches 0 goes. With expectedVersion, the
   * change applies only to that version. Returns the new version.
   */
  add(tenantID: string, cartID: string, variantID: string, delta: number, expectedVersion?: number): Promise<number>;
  /** The customer's most recently changed open cart. */
  current(tenantID: string, customerID: string): Promise<string | null>;
  /**
   * Adds an anonymous cart's lines into a customer's cart (quantities add, capped at 999) and closes
   * the anonymous one, all or nothing. Refused past 50 lines, or between merchants or currencies.
   * Returns the customer cart's new version.
   */
  merge(tenantID: string, anonID: string, intoID: string): Promise<number>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export function checkDelta(delta: number): void {
  if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > MAX_QTY) {
    throw new CartError("quantity_out_of_range", `a change is a whole number from -${MAX_QTY} to ${MAX_QTY}, not 0`);
  }
}
