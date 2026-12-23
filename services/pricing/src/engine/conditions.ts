// A promotion's conditions (Part 05 §5.14.3): a declarative eligibility Specification tree, which
// lines the benefit applies to, and the quantities of a buy-X-get-Y offer. No user-supplied code
// runs: the tree has a fixed vocabulary and bounded size, checked when a draft version is created
// and again by the engine, which never trusts what it reads back.
import { z } from "zod";

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "must be a lowercase UUID");
/** A non-negative int64 amount of minor units, as a string (M2.3). */
export const MINOR = z.string().regex(/^(0|[1-9][0-9]{0,17})$/, "must be a non-negative integer of minor units, as a string");

export type Spec =
  | { all: Spec[] }
  | { any: Spec[] }
  | { not: Spec }
  | { min_subtotal_minor: string }
  | { min_quantity: number }
  | { variant_in: string[] }
  | { signed_in: true };

export const SpecSchema: z.ZodType<Spec> = z.lazy(() =>
  z.union([
    z.strictObject({ all: z.array(SpecSchema).min(1).max(20) }),
    z.strictObject({ any: z.array(SpecSchema).min(1).max(20) }),
    z.strictObject({ not: SpecSchema }),
    z.strictObject({ min_subtotal_minor: MINOR }),
    z.strictObject({ min_quantity: z.int().min(1).max(100_000) }),
    z.strictObject({ variant_in: z.array(UUID).min(1).max(500) }),
    z.strictObject({ signed_in: z.literal(true) }),
  ]),
);

const MAX_NODES = 50;
const MAX_DEPTH = 6;

/**
 * How deeply nested a raw JSON value is, measured without recursion and giving up past `limit`, so
 * a megabyte of nested brackets is refused before the recursive schema walks (and overflows on) it.
 */
function nestedBeyond(v: unknown, limit: number): boolean {
  const stack: Array<[unknown, number]> = [[v, 0]];
  while (stack.length > 0) {
    const [x, d] = stack.pop() as [unknown, number];
    if (d > limit) {
      return true;
    }
    if (x !== null && typeof x === "object") {
      for (const c of Object.values(x)) {
        stack.push([c, d + 1]);
      }
    }
  }
  return false;
}

// Each Spec level is an object holding an array or object: two JSON levels per condition level.
const RAW_DEPTH = 2 * MAX_DEPTH + 4;

const ConditionsObject = z
  .strictObject({
    eligibility: SpecSchema.optional(),
    applies_to: z.strictObject({ variant_ids: z.array(UUID).min(1).max(500) }).optional(),
    buy_quantity: z.int().min(1).max(100).optional(),
    get_quantity: z.int().min(1).max(100).optional(),
  })
  .superRefine((c, ctx) => {
    if (c.eligibility !== undefined) {
      const { nodes, depth } = measure(c.eligibility, 1);
      if (nodes > MAX_NODES || depth > MAX_DEPTH) {
        ctx.addIssue({ code: "custom", path: ["eligibility"], message: `at most ${MAX_NODES} conditions, nested at most ${MAX_DEPTH} deep` });
      }
    }
    if ((c.buy_quantity === undefined) !== (c.get_quantity === undefined)) {
      ctx.addIssue({ code: "custom", path: ["buy_quantity"], message: "buy_quantity and get_quantity go together" });
    }
  });

export const ConditionsSchema = z
  .unknown()
  .refine((v) => !nestedBeyond(v, RAW_DEPTH), { message: `conditions nest at most ${MAX_DEPTH} deep` })
  .pipe(ConditionsObject);

export type Conditions = z.infer<typeof ConditionsSchema>;

function measure(s: Spec, depth: number): { nodes: number; depth: number } {
  const kids = "all" in s ? s.all : "any" in s ? s.any : "not" in s ? [s.not] : [];
  let nodes = 1;
  let deepest = depth;
  for (const k of kids) {
    const m = measure(k, depth + 1);
    nodes += m.nodes;
    deepest = Math.max(deepest, m.depth);
  }
  return { nodes, depth: deepest };
}

/** What eligibility is judged on: the cart before any discount (so the order promotions are tried in cannot matter). */
export interface Cart {
  readonly lines: readonly { readonly variantID: string; readonly quantity: number; readonly subtotal: bigint }[];
  readonly signedIn: boolean;
}

export function eligible(s: Spec | undefined, cart: Cart): boolean {
  if (s === undefined) {
    return true;
  }
  if ("all" in s) {
    return s.all.every((x) => eligible(x, cart));
  }
  if ("any" in s) {
    return s.any.some((x) => eligible(x, cart));
  }
  if ("not" in s) {
    return !eligible(s.not, cart);
  }
  if ("min_subtotal_minor" in s) {
    return cart.lines.reduce((a, l) => a + l.subtotal, 0n) >= BigInt(s.min_subtotal_minor);
  }
  if ("min_quantity" in s) {
    return cart.lines.reduce((a, l) => a + l.quantity, 0) >= s.min_quantity;
  }
  if ("variant_in" in s) {
    const set = new Set(s.variant_in);
    return cart.lines.some((l) => set.has(l.variantID));
  }
  return cart.signedIn;
}
