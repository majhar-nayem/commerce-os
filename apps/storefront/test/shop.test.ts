// The server's side of a purchase, against a stand-in for the edge.
import { beforeEach, describe, expect, test, vi } from "vitest";

const jar = new Map<string, string>();
const set = vi.fn((name: string, value: string, o: { maxAge: number }) => void (o.maxAge === 0 ? jar.delete(name) : jar.set(name, value)));
vi.mock("next/headers", () => ({ cookies: () => Promise.resolve({ get: (n: string) => (jar.has(n) ? { value: jar.get(n) } : undefined), set }), headers: () => Promise.resolve(new Headers({ "x-forwarded-for": "6.6.6.6, 203.0.113.7, 10.0.0.1" })) }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`to ${to}`);
  },
  unstable_rethrow: (err: unknown) => {
    if (err instanceof Error && err.message.startsWith("to ")) throw err;
  },
}));
Object.assign(process.env, {
  STOREFRONT_EDGE_URL: "http://edge.test",
  STOREFRONT_SHOP: "taant-ghar",
  STOREFRONT_EDGE_TOKEN: "e".repeat(40),
  STOREFRONT_TRUSTED_PROXIES: "2",
  STOREFRONT_PUBLIC_URL: "https://shop.test",
  STOREFRONT_STRIPE_PUBLISHABLE_KEY: "pk_test_x",
});

const { accept, addToBag, cancelCheckout, paymentSecret, placeOrder, reckon, setQuantity, settle } = await import("@/app/actions");
const { addressIn, api, ApiError } = await import("@/lib/api");
const { givenBack, holds, start, underWay } = await import("@/lib/checkout");
const { decode, encode } = await import("@/lib/session");
const { bagView, prices } = await import("@/lib/shop");

const id = (n: number) => `01a2b0a4-4d1d-7793-a635-${String(n).padStart(12, "0")}`;
const [CART, SAREE, STOLE, RATE, CO, QUOTE] = [1, 2, 3, 4, 5, 6].map(id) as [string, string, string, string, string, string];
const TOKEN = "t".repeat(43);

interface Asked {
  method: string;
  path: string;
  headers: Headers;
  body: any;
  query: URLSearchParams;
}
let asked: Asked[] = [];
type Answer = [number, unknown] | ((a: Asked) => [number, unknown]);
/** What the edge says to each "METHOD path"; an unexpected question fails the test. */
let edge: Record<string, Answer> = {};
const no = (status: number, code: string): Answer => [status, { code, status }];

vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
  const u = new URL(url);
  const a: Asked = { method: init.method ?? "GET", path: u.pathname.replace("/api/v1/storefront/", ""), headers: new Headers(init.headers), body: init.body === undefined ? undefined : JSON.parse(init.body as string), query: u.searchParams };
  asked.push(a);
  const answer = edge[`${a.method} ${a.path}`];
  if (answer === undefined) return Promise.reject(new Error(`nobody expected ${a.method} ${a.path}`));
  const [status, body] = typeof answer === "function" ? answer(a) : answer;
  return Promise.resolve(new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
});

const cart = (version: number, ...lines: [string, number][]) => ({ id: CART, version, currency: "BDT", lines: lines.map(([variant_id, quantity]) => ({ variant_id, quantity })) });
const info = (v: string, weight: number | null = 400) => ({ id: v, sku: v, option_values: [], options: [], handle: "h", title: "T", attributes: {}, weight_grams: weight });
const quote = (a: Asked): [number, unknown] => {
  const lines = (a.body.lines as { line_id: string; quantity: number }[]).map((l) => ({ line_id: l.line_id, unit_price_minor: "1000", subtotal_minor: String(1000 * l.quantity), total_minor: String(1000 * l.quantity) }));
  const sum = String(lines.reduce((n, l) => n + Number(l.total_minor), 0));
  return [200, { tax_inclusive: true, lines, subtotal_minor: sum, discount_minor: "0", shipping_minor: "0", tax_minor: "0", total_minor: sum, not_applied: (a.body.codes ?? []).map((code: string) => ({ code: code.toUpperCase(), reason: "unknown_code" })) }];
};
const checkout = (o: object = {}) => ({ id: CO, status: "open", cart_id: CART, cart_version: "3", currency: "BDT", quote: { id: QUOTE, total_minor: "1080", expires_at: "2026-12-26T12:00:00Z" }, payment: null, order_number: null, failure_reason: null, access_token: "c".repeat(43), ...o });
const form = (o: Record<string, string> = {}) => {
  const f = new FormData();
  const all = { email: "nadia@example.com", name: "Nadia", phone: "", line1: "12 Lake Road", line2: "", city: "Dhaka", region: "", postal_code: "", country: "BD", rate: RATE, code: "", version: "3", nonce: "n1", seen_total: "1080", ...o };
  for (const [k, v] of Object.entries(all)) f.set(k, v);
  return f;
};
const give = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
const holdBag = () => jar.set("__Host-bag", encode({ id: CART, token: TOKEN, count: 1 }));
const nothing = new FormData();
const ref = { id: CO, token: "c".repeat(43), bag: { id: CART, token: TOKEN }, country: "BD", rate: RATE, codes: [] };
const holdCheckout = () => jar.set("__Host-checkout", encode(ref));
const did = (what: string) => asked.filter((a) => `${a.method} ${a.path}` === what);

beforeEach(() => {
  jar.clear();
  set.mockClear();
  asked = [];
  edge = {};
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("asking the edge", () => {
  test("every request names the shop; answers that make no sense are the shop's fault, not the shopper's", async () => {
    edge = { "GET shop": [200, { handle: "taant-ghar", name: "Taant Ghar", currency: "BDT" }] };
    await api.shop();
    expect(asked[0]?.headers.get("x-shop")).toBe("taant-ghar");
    for (const [answer, status, code] of [
      [[200, "<html>"], 502, "not_json"],
      [[200, { name: 1 }], 502, "unexpected_answer"],
      [[503, "down"], 503, "not_json"],
      [no(404, "shop_not_found"), 404, "shop_not_found"],
    ] as const) {
      edge = { "GET shop": answer as Answer };
      await expect(api.shop()).rejects.toMatchObject({ status, code });
    }
    edge = {};
    const err = await api.shop().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 0, code: "unreachable", passing: true });
  });
  test("a change says who asks: the address our own proxy saw, not what the shopper wrote before it", async () => {
    edge = { "POST quotes": quote, "GET shop": no(404, "x") };
    await prices([SAREE], "BDT");
    expect(asked[0]?.headers.get("x-shopper-address")).toBe("203.0.113.7");
    expect(asked[0]?.headers.get("x-storefront-token")).toBe("e".repeat(40));
    await api.shop().catch(() => undefined);
    expect(asked[1]?.headers.has("x-shopper-address")).toBe(false);
    expect(addressIn("6.6.6.6", 0)).toBeUndefined();
    expect(addressIn("6.6.6.6", 2)).toBeUndefined();
    expect(addressIn(null, 1)).toBeUndefined();
  });
  test("an amount that is not whole is refused", async () => {
    edge = { "GET shipping-options": [200, { items: [{ id: RATE, name: "Courier", amount_minor: 80.5, free_over_minor: null }] }] };
    await expect(api.rates({ country: "BD", currency: "BDT", weight_grams: "0" })).rejects.toMatchObject({ code: "unexpected_answer" });
  });
});

describe("the bag", () => {
  test("the first thing opens one, in a cookie scripts and other hosts cannot touch", async () => {
    edge = {
      "GET shop": [200, { handle: "taant-ghar", name: "Taant Ghar", currency: "BDT" }],
      "POST carts": [201, { ...cart(1), token: TOKEN }],
      [`POST carts/${CART}/lines`]: [200, cart(2, [SAREE, 2])],
    };
    expect(await addToBag(null, give({ variant: SAREE, quantity: "2" }))).toEqual({ ok: true, message: "2 in your bag." });
    expect(decode("bag", jar.get("__Host-bag"))).toEqual({ id: CART, token: TOKEN, count: 2 });
    expect(set.mock.calls[0]?.[2]).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    expect(did(`POST carts/${CART}/lines`)[0]?.headers.get("x-cart-token")).toBe(TOKEN);
  });
  test("arguments nobody's page would send ask the shop nothing", async () => {
    for (const bad of [{ variant: "x", quantity: "1" }, { variant: SAREE, quantity: "0" }, { variant: SAREE, quantity: "1.5" }, { variant: SAREE, quantity: "100" }, {}]) {
      expect((await addToBag(null, give(bad as Record<string, string>))).ok).toBe(false);
    }
    expect(asked).toEqual([]);
  });
  test("a quantity is set over what another tab did, not added to it", async () => {
    holdBag();
    let version = 3;
    edge = {
      [`GET carts/${CART}`]: () => [200, cart(version, [SAREE, version])],
      [`POST carts/${CART}/lines`]: (a) => {
        if (a.body.expected_version === 3) {
          version = 4; // somebody was faster
          return [409, { code: "version_mismatch" }];
        }
        return [200, cart(5, [SAREE, 7])];
      },
    };
    expect((await setQuantity(null, give({ variant: SAREE, quantity: "7" }))).ok).toBe(true);
    expect(did(`POST carts/${CART}/lines`).map((a) => [a.body.expected_version, a.body.delta])).toEqual([[3, 4], [4, 3]]);
  });
  test("one line without a price does not hide the others, and the bag is not ready", async () => {
    edge = {
      "GET variants": [200, { variants: [info(SAREE), info(STOLE, null)] }],
      "GET availability": no(503, "unavailable"),
      "POST quotes": (a) => (a.body.lines.some((l: { variant_id: string }) => l.variant_id === STOLE) ? [422, { code: "variant_not_priced" }] : quote(a)),
    };
    const v = await bagView(cart(3, [SAREE, 2], [STOLE, 1], [id(9), 1]));
    expect(v.lines.map((l) => [l.item?.id, l.subtotal, l.inStock])).toEqual([[SAREE, undefined, undefined], [STOLE, undefined, undefined], [undefined, undefined, undefined]]);
    expect(v).toMatchObject({ ready: false, quote: undefined, weight: 800 });
    expect(v.lines[0]?.unit).toBe("1000");
  });
  test("goods put aside for this very shopper are not sold out to them", async () => {
    edge = { "GET variants": [200, { variants: [info(SAREE)] }], "GET availability": [200, { variants: [{ variant_id: SAREE, in_stock: false }] }], "POST quotes": quote };
    expect((await bagView(cart(3, [SAREE, 2]))).ready).toBe(false);
    expect(await bagView(cart(3, [SAREE, 2]), true)).toMatchObject({ ready: true, lines: [{ subtotal: "2000" }] });
  });
  test("only a checkout of the bag as it stands holds its goods, before a payment is due too", () => {
    const now = cart(3, [SAREE, 2]);
    const c = (o: object) => checkout(o) as never;
    expect([holds(c({ status: "open" }), now), holds(c({ status: "awaiting_payment" }), now)]).toEqual([true, true]);
    expect([holds(c({ cart_version: "2" }), now), underWay(c({ cart_version: "2" }), now)]).toEqual([false, true]);
    expect([holds(c({ status: "failed" }), now), holds(c({ cart_id: id(9) }), now), holds(null, now)]).toEqual([false, false, false]);
  });
  test("a pricing service that is down is not a shop without prices", async () => {
    edge = { "POST quotes": no(503, "unavailable") };
    await expect(prices([SAREE, STOLE], "BDT")).rejects.toMatchObject({ status: 503 });
  });
});

describe("reckoning", () => {
  test("the shop's own quote, with a delivery that exists and a code that does not", async () => {
    holdBag();
    edge = {
      [`GET carts/${CART}`]: [200, cart(3, [SAREE, 1])],
      "GET variants": [200, { variants: [info(SAREE)] }],
      "GET availability": [200, { variants: [{ variant_id: SAREE, in_stock: true }] }],
      "GET shipping-options": [200, { items: [{ id: RATE, name: "Courier", amount_minor: 8000, free_over_minor: null }] }],
      "POST quotes": quote,
    };
    const r = await reckon("BD", "gone", " nope ");
    expect(r.priced).toMatchObject({ rate: RATE, codeProblem: "This code does not apply to your bag." });
    expect(did("GET shipping-options")[0]?.query.get("weight_grams")).toBe("400");
    expect(await reckon("US", RATE, "")).toEqual({ problem: "Choose a country from the list." });
  });
});

describe("placing the order", () => {
  test("what the shopper was looking at is accepted at once, and nothing personal is kept here", async () => {
    holdBag();
    edge = { [`GET carts/${CART}`]: [200, cart(3, [SAREE, 1])], "POST checkouts": [201, checkout()], [`POST checkouts/${CO}/pay`]: [200, { checkout: checkout({ status: "awaiting_payment" }), payment: { client_secret_ref: "s" } }] };
    await expect(placeOrder(null, form())).rejects.toThrow("to /checkout/pay");
    expect(did(`POST checkouts/${CO}/pay`)[0]?.body).toEqual({ quote_id: QUOTE });
    const kept = Buffer.from(jar.get("__Host-checkout") ?? "", "base64url").toString();
    expect(JSON.parse(kept)).toEqual(ref);
    expect(kept).not.toMatch(/nadia|lake/i);
  });
  test("another amount than on the page is never accepted for the shopper", async () => {
    holdBag();
    edge = { [`GET carts/${CART}`]: [200, cart(3, [SAREE, 1])], "POST checkouts": [201, checkout()] };
    await expect(placeOrder(null, form({ seen_total: "1079" }))).rejects.toThrow("to /checkout/pay");
    expect(did(`POST checkouts/${CO}/pay`)).toEqual([]);
  });
  test("a bag changed in another tab, a country the shop does not send to, a missing field: nothing is started", async () => {
    holdBag();
    edge = { [`GET carts/${CART}`]: [200, cart(4, [SAREE, 1])] };
    expect((await placeOrder(null, form())).problem).toContain("changed");
    expect((await placeOrder(null, form({ country: "US" }))).errors.country).toBeDefined();
    const missing = await placeOrder(null, form({ email: "" }));
    expect(missing.errors.email).toBeDefined();
    expect(missing.values.name).toBe("Nadia");
    expect(did("POST checkouts")).toEqual([]);
  });
  test("an earlier checkout lets go of its goods before the new one asks for them", async () => {
    holdBag();
    jar.set("__Host-checkout", encode({ ...ref, id: id(8) }));
    edge = {
      [`GET carts/${CART}`]: [200, cart(3, [SAREE, 1])],
      "POST checkouts": [201, checkout()],
      [`GET checkouts/${id(8)}`]: [200, checkout({ id: id(8), status: "awaiting_payment" })],
      [`POST checkouts/${id(8)}/abandon`]: no(409, "checkout_ended"),
      [`POST checkouts/${CO}/pay`]: [200, { checkout: checkout(), payment: null }],
    };
    await expect(placeOrder(null, form())).rejects.toThrow("to /checkout/pay");
    expect(asked.map((a) => a.path).slice(-2)).toEqual([`checkouts/${id(8)}/abandon`, `checkouts/${CO}/pay`]);
  });
  test("somebody who paid and never came back gets their order, not a second one", async () => {
    for (const status of ["placing_order", "completed"]) {
      holdBag();
      holdCheckout();
      edge = { [`GET carts/${CART}`]: [200, cart(3, [SAREE, 1])], [`GET checkouts/${CO}`]: [200, checkout({ status })] };
      await expect(placeOrder(null, form())).rejects.toThrow("to /checkout/return");
      expect(did("POST checkouts")).toEqual([]);
    }
  });
  test.each([
    ["the payment went through in that moment", no(409, "too_late"), "to /checkout/return"],
    ["nobody knows whether it let go", no(503, "checkout_busy"), undefined],
  ])("a new checkout does not replace the old one when %s", async (_name, answer, to) => {
    holdBag();
    holdCheckout();
    const NEW = id(8);
    edge = {
      [`GET carts/${CART}`]: [200, cart(3, [SAREE, 1])],
      [`GET checkouts/${CO}`]: [200, checkout({ status: "awaiting_payment" })],
      "POST checkouts": [201, checkout({ id: NEW })],
      [`POST checkouts/${CO}/abandon`]: answer,
      [`POST checkouts/${NEW}/abandon`]: [200, checkout({ id: NEW, status: "abandoned" })],
    };
    if (to === undefined) expect((await placeOrder(null, form())).problem).toContain("not answering");
    else await expect(placeOrder(null, form())).rejects.toThrow(to);
    expect(decode("checkout", jar.get("__Host-checkout"))?.id).toBe(CO);
    expect(did(`POST checkouts/${NEW}/pay`)).toEqual([]);
  });
  test("the same order twice has the same key; anything else, another", async () => {
    const f = { email: "n@example.com", name: "N", phone: "", line1: "1", line2: "", city: "D", region: "", postal_code: "", country: "BD", rate: RATE, code: "" };
    edge = { "POST checkouts": [201, checkout()] };
    const bag = { id: CART, token: TOKEN };
    await start(bag, 3, f, "n1");
    await start(bag, 3, f, "n1");
    await start(bag, 4, f, "n1");
    await start(bag, 3, { ...f, city: "E" }, "n1");
    await start(bag, 3, f, "n2");
    const keys = asked.map((a) => a.headers.get("idempotency-key"));
    expect(keys[0]).toBe(keys[1]);
    expect(new Set(keys).size).toBe(4);
  });
  test("a checkout that is over is not found again: a fresh one is started", async () => {
    let n = 0;
    edge = { "POST checkouts": () => [201, n++ === 0 ? checkout({ status: "abandoned" }) : checkout({ id: id(7) })] };
    const f = { email: "n@example.com", name: "N", phone: "", line1: "1", line2: "", city: "D", region: "", postal_code: "", country: "BD", rate: RATE, code: "" };
    expect((await start({ id: CART, token: TOKEN }, 3, f, "n1")).held.id).toBe(id(7));
    expect(asked).toHaveLength(2);
  });
});

describe("paying and what follows", () => {
  test("a secret is handed out only while a payment is due", async () => {
    expect(await paymentSecret()).toEqual({});
    holdCheckout();
    edge = { [`GET checkouts/${CO}`]: [200, checkout({ status: "completed" })] };
    expect(await paymentSecret()).toEqual({});
    edge = { [`GET checkouts/${CO}`]: [200, checkout({ status: "awaiting_payment" })], [`POST checkouts/${CO}/pay`]: [200, { checkout: checkout({ status: "awaiting_payment" }), payment: { client_secret_ref: "pi_secret" } }] };
    expect(await paymentSecret()).toEqual({ secret: "pi_secret" });
  });
  test("accepting something that is not a quote goes back to the bag", async () => {
    holdCheckout();
    await expect(accept(null, give({ quote: "x" }))).rejects.toThrow("to /bag");
    expect(asked).toEqual([]);
  });
  test("an order empties the bag it came from, and only that one", async () => {
    holdBag();
    holdCheckout();
    edge = { [`POST checkouts/${CO}/payment-return`]: [200, checkout({ status: "completed", order_number: "CO-1" })] };
    expect(await settle()).toBe("ordered");
    expect([...jar.keys()]).toEqual(["__Host-order"]);
    expect(await settle()).toBe("ordered"); // asked again after a reload

    holdCheckout();
    jar.set("__Host-bag", encode({ id: id(9), token: TOKEN, count: 1 }));
    await settle();
    expect(jar.has("__Host-bag")).toBe(true);

    holdCheckout();
    holdBag();
    edge[`GET carts/${CART}`] = [200, cart(4, [SAREE, 1], [STOLE, 1])]; // something was put in since
    await settle();
    expect(jar.has("__Host-bag")).toBe(true);
  });
  test.each([
    ["awaiting_payment", "unpaid"],
    ["placing_order", "waiting"],
    ["compensating", "over"],
    ["expired", "over"],
  ])("%s is %s", async (status, result) => {
    holdCheckout();
    edge = { [`POST checkouts/${CO}/payment-return`]: [200, checkout({ status })] };
    expect(await settle()).toBe(result);
    expect(jar.has("__Host-checkout")).toBe(true);
  });
  test("a shop that does not answer has not said no", async () => {
    holdCheckout();
    edge = { [`POST checkouts/${CO}/payment-return`]: no(503, "unavailable") };
    expect(await settle()).toBe("waiting");
  });
  test("a cancel that may not have happened is not forgotten", async () => {
    for (const answer of [no(503, "checkout_busy"), no(500, "internal")]) {
      holdCheckout();
      edge = { [`POST checkouts/${CO}/abandon`]: answer };
      expect((await cancelCheckout(null, nothing)).ok).toBe(false);
      expect(jar.has("__Host-checkout")).toBe(true);
    }
  });
  test("money the bank had agreed to is spoken of, and only then", () => {
    const c = (status: string, status_seen: string | null) => ({ ...checkout({ status }), payment: { intent_id: "x", status_seen } }) as never;
    expect([givenBack(c("failed", "authorised")), givenBack(c("compensating", "captured")), givenBack(c("failed", "failed")), givenBack(c("awaiting_payment", "authorised"))]).toEqual([true, true, false, false]);
  });
  test("cancelling too late shows the order instead", async () => {
    holdCheckout();
    edge = { [`POST checkouts/${CO}/abandon`]: no(409, "too_late") };
    await expect(cancelCheckout(null, nothing)).rejects.toThrow("to /checkout/return");
    expect(jar.has("__Host-checkout")).toBe(true);
    edge = { [`POST checkouts/${CO}/abandon`]: [200, checkout({ status: "abandoned" })] };
    await expect(cancelCheckout(null, nothing)).rejects.toThrow("to /bag");
    expect(jar.has("__Host-checkout")).toBe(false);
  });
});
