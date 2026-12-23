// An in-process cart store for development and unit tests, with the Redis adapter's semantics
// (src/carts/port.ts). Carts in one process are lost on restart: config refuses it outside
// NODE_ENV=development or test.
import { CartError, checkDelta, MAX_LINES, MAX_QTY, type Cart, type CartStore, type NewCart } from "./port.js";

interface Stored extends Cart {
  touched: number;
}

const copy = (c: Stored): Cart => ({ ...c, lines: new Map(c.lines) });

export class MemoryCarts implements CartStore {
  private readonly carts = new Map<string, Stored>();
  private clock = 0;

  private key(tenantID: string, cartID: string) {
    return `${tenantID}\n${cartID}`;
  }

  private get(tenantID: string, cartID: string): Stored {
    const c = this.carts.get(this.key(tenantID, cartID));
    if (c === undefined) {
      throw new CartError("cart_not_found", `cart ${cartID} does not exist`);
    }
    return c;
  }

  create(tenantID: string, n: NewCart): Promise<Cart> {
    const k = this.key(tenantID, n.id);
    if (this.carts.has(k)) {
      return Promise.reject(new CartError("cart_exists", `cart ${n.id} already exists`));
    }
    const c: Stored = { ...n, version: 0, lines: new Map(), mergedInto: null, touched: ++this.clock };
    this.carts.set(k, c);
    return Promise.resolve(copy(c));
  }

  read(tenantID: string, cartID: string): Promise<Cart | null> {
    const c = this.carts.get(this.key(tenantID, cartID));
    return Promise.resolve(c === undefined ? null : copy(c));
  }

  add(tenantID: string, cartID: string, variantID: string, delta: number, expectedVersion?: number): Promise<number> {
    try {
      checkDelta(delta);
      const c = this.get(tenantID, cartID);
      if (c.mergedInto !== null) {
        throw new CartError("cart_closed", `cart ${cartID} was merged`);
      }
      if (expectedVersion !== undefined && expectedVersion !== c.version) {
        throw new CartError("version_mismatch", `cart ${cartID} is at version ${c.version}`, c.version);
      }
      const seen = c.lines.get(variantID);
      const next = (seen ?? 0) + delta;
      if (next < 0 || next > MAX_QTY || (seen === undefined && next === 0)) {
        throw new CartError("quantity_out_of_range", `a line holds 1 to ${MAX_QTY}`);
      }
      if (seen === undefined && c.lines.size >= MAX_LINES) {
        throw new CartError("cart_full", `a cart holds at most ${MAX_LINES} lines`);
      }
      if (next === 0) {
        c.lines.delete(variantID);
      } else {
        c.lines.set(variantID, next);
      }
      c.version += 1;
      c.touched = ++this.clock;
      return Promise.resolve(c.version);
    } catch (err) {
      return Promise.reject(err as Error);
    }
  }

  current(tenantID: string, customerID: string): Promise<string | null> {
    let best: Stored | undefined;
    for (const [k, c] of this.carts) {
      if (k.startsWith(`${tenantID}\n`) && c.customerID === customerID && c.mergedInto === null && (best === undefined || c.touched > best.touched)) {
        best = c;
      }
    }
    return Promise.resolve(best?.id ?? null);
  }

  merge(tenantID: string, anonID: string, intoID: string): Promise<number> {
    try {
      if (anonID === intoID) {
        throw new CartError("cart_mismatch", "a cart is not merged into itself");
      }
      const a = this.get(tenantID, anonID);
      const c = this.get(tenantID, intoID);
      if (a.mergedInto !== null || c.mergedInto !== null) {
        throw new CartError("cart_closed", "one of the carts was already merged");
      }
      if (a.customerID !== null || a.merchantID !== c.merchantID || a.currency !== c.currency) {
        throw new CartError("cart_mismatch", "only an anonymous cart of the same merchant and currency merges");
      }
      const lines = new Map(c.lines);
      for (const [v, q] of a.lines) {
        lines.set(v, Math.min(MAX_QTY, (lines.get(v) ?? 0) + q));
      }
      if (lines.size > MAX_LINES) {
        throw new CartError("cart_full", `the merged cart would hold more than ${MAX_LINES} lines`);
      }
      c.lines = lines;
      c.version += 1;
      c.touched = ++this.clock;
      a.mergedInto = intoID;
      a.lines = new Map();
      a.version += 1;
      return Promise.resolve(c.version);
    } catch (err) {
      return Promise.reject(err as Error);
    }
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
