// The parts that only turn one thing into another.
import { describe, expect, test } from "vitest";
import type { Product } from "@/lib/api";
import { href, pages, parse, toQuery } from "@/lib/browse";
import { choices, chosen } from "@/lib/choose";
import { clothOf, facts } from "@/lib/cloth";
import { read } from "@/lib/config";
import { check, Form, typed } from "@/lib/form";
import { Memo } from "@/lib/memo";
import { price } from "@/lib/money";
import { policy } from "@/lib/policy";
import { decode, encode } from "@/lib/session";
import { why } from "@/lib/words";

const ID = "01a2b0a4-4d1d-7793-a635-470000000001";
const TOKEN = "t".repeat(43);

describe("settings", () => {
  const env = { STOREFRONT_EDGE_URL: "http://edge:8080/", STOREFRONT_SHOP: "taant-ghar", STOREFRONT_PUBLIC_URL: "https://shop.example", STOREFRONT_STRIPE_PUBLISHABLE_KEY: "pk_test_x" };
  test("cookies are secure exactly when the shop is on https", () => {
    expect(read(env)).toMatchObject({ edgeURL: "http://edge:8080", secure: true, stripeJS: "https://js.stripe.com/v3/", countries: ["BD"] });
    expect(read({ ...env, STOREFRONT_PUBLIC_URL: "http://localhost:3001" }).secure).toBe(false);
  });
  test("a secret key is refused before it can reach a page, and is not repeated in the message", () => {
    expect(() => read({ ...env, STOREFRONT_STRIPE_PUBLISHABLE_KEY: "sk_live_oops" })).toThrow(/publishable key/);
    expect(() => read({ ...env, STOREFRONT_STRIPE_PUBLISHABLE_KEY: "sk_live_oops" })).not.toThrow(/oops/);
  });
  test("every missing setting is named at once; an empty one is missing", () => {
    expect(() => read({ STOREFRONT_SHOP: "" })).toThrow(/STOREFRONT_EDGE_URL.*STOREFRONT_SHOP.*STOREFRONT_PUBLIC_URL/);
  });
});

describe("prices", () => {
  test.each([
    ["125000", "BDT", "৳1,250.00"],
    ["-32000", "BDT", "\u2212৳320.00"],
    ["1250", "JPY", "¥1,250"],
    ["1250", "KWD", "1.250"],
  ])("%s %s reads %s", (minor, currency, text) => {
    expect(price(minor, currency, "en-BD").replaceAll(/\s/g, "")).toContain(text);
  });
  test("an amount no double can hold keeps its last digits", () => {
    expect(price("9007199254740993", "BDT", "en-US")).toBe("৳90,071,992,547,409.93");
  });
});

describe("the listing's address", () => {
  test("nonsense is left out, not refused", () => {
    expect(parse({ q: ["  scarf ", "x"], category: "a/../b", sort: "__proto__", page: "-3", in_stock: "yes" })).toEqual({ q: "scarf", category: "", inStock: false, sort: "", page: 1 });
    expect(parse({ page: "999999" }).page).toBe(pages(1_000_000));
    expect(parse({ sort: "toString" }).sort).toBe("");
  });
  test("it goes there and back", () => {
    const b = parse({ q: "red & blue", category: "wear.scarves", in_stock: "1", sort: "price_asc", page: "3" });
    const back = Object.fromEntries(new URLSearchParams(href(b, { page: 3 }).slice(2)));
    expect(parse(back)).toEqual(b);
    expect(href(b, { sort: "newest" })).not.toContain("page="); // another order starts at the first page
    expect(href(parse({}), {})).toBe("/");
  });
  test("a search is by relevance and the shelf by date, unless asked otherwise", () => {
    expect(toQuery(parse({ q: "x" })).sort).toBe("relevance");
    expect(toQuery(parse({}))).toEqual({ limit: "24", offset: "0", sort: "newest" });
    expect(toQuery(parse({ page: "2", in_stock: "1" }))).toMatchObject({ offset: "24", in_stock: "true" });
  });
});

describe("choosing a variant", () => {
  const v = (sku: string, ...option_values: string[]) => ({ id: sku, sku, option_values });
  const p = { options: ["Colour", "Size"], variants: [v("RS", "Red", "S"), v("RL", "Red", "L"), v("BS", "Blue", "S")] } as unknown as Product;
  test("the address first, then what can be bought, then the first", () => {
    expect(chosen(p, "BS", () => false)?.sku).toBe("BS");
    expect(chosen(p, "NOPE", (x) => x.sku === "RL")?.sku).toBe("RL");
    expect(chosen(p, undefined, () => false)?.sku).toBe("RS");
    expect(chosen({ ...p, variants: [] }, undefined, () => true)).toBeUndefined();
  });
  test("another colour keeps the size where there is one, and goes to what exists where there is not", () => {
    const [colour, size] = choices(p, v("RL", "Red", "L"));
    expect(colour?.values).toEqual([
      { value: "Red", sku: "RL", current: true },
      { value: "Blue", sku: "BS", current: false },
    ]);
    expect(size?.values.map((x) => x.sku)).toEqual(["RS", "RL"]);
  });
});

describe("cloth", () => {
  const cloth = { pattern: "check", colours: { Red: ["#aa0000", "#bb0000", "#cc0000"], Blue: ["#0000aa", "#0000bb", "#0000cc"] } };
  test("by the variant's colour, else the first", () => {
    expect(clothOf({ cloth }, ["constructor", "Blue"]).colours[0]).toBe("#0000aa");
    expect(clothOf({ cloth }).colours[0]).toBe("#aa0000");
  });
  test("what is not a colour never reaches the markup", () => {
    for (const bad of [undefined, { pattern: "check", colours: { Red: ['"/><script>', "#bb0000", "#cc0000"] } }, { pattern: "nope", colours: {} }, { pattern: "check", colours: {} }]) {
      expect(clothOf({ cloth: bad }).pattern).toBe("slub");
    }
  });
  test("facts are words only, the usual ones first", () => {
    expect(facts({ dye_lot: "7", size: "M", material: "Cotton", cloth, empty: "" })).toEqual([["Material", "Cotton"], ["Size", "M"], ["Dye lot", "7"]]);
  });
});

describe("the checkout form", () => {
  const good = { email: "nadia@example.com", name: "Nadia", phone: "", line1: "12 Lake Road", line2: "", city: "Dhaka", region: "", postal_code: "", country: "BD", rate: ID, code: "" };
  test("says what is missing, one thing per field", () => {
    const r = check(Form, { ...good, email: "nadia", city: "  ", phone: "call me" });
    expect("errors" in r && Object.keys(r.errors).sort()).toEqual(["city", "email", "phone"]);
    expect("ok" in check(Form, good)).toBe(true);
  });
  test("a field that is a file or far too long does not get through", () => {
    const f = new FormData();
    f.set("email", new File(["x"], "x"));
    f.set("name", "n".repeat(5_000));
    const t = typed(Form, f);
    expect(Object.keys(t).sort()).toEqual(Object.keys(Form.shape).sort());
    expect(t.email).toBe("");
    expect(t.name).toHaveLength(400);
    expect("errors" in check(Form, { ...good, name: t.name })).toBe(true);
  });
});

describe("cookies", () => {
  const bag = { id: ID, token: TOKEN, count: 2 };
  test("there and back", () => expect(decode("bag", encode(bag))).toEqual(bag));
  test("anything else is no bag at all", () => {
    for (const raw of [undefined, "", "%%%", encode(null), encode({ ...bag, id: "../../v1/x" }), encode({ ...bag, token: "a\r\nx-shop: other-one" }), encode({ ...bag, count: -1 }), "a".repeat(5_000), encode(bag).slice(0, 20)]) {
      expect(decode("bag", raw)).toBeUndefined();
    }
    expect(decode("checkout", encode(bag))).toBeUndefined(); // one kind is not another
  });
});

describe("remembering", () => {
  test("for a while, once for everybody who asks at the same time", async () => {
    let now = 0;
    let loads = 0;
    const m = new Memo(100, 2, () => now);
    const load = () => Promise.resolve(++loads);
    expect(await Promise.all([m.get("a", load), m.get("a", load)])).toEqual([1, 1]);
    now = 100;
    expect(await m.get("a", load)).toBe(2);
    await m.get("b", load);
    await m.get("c", load); // no room for three: "a" is the oldest
    expect(await m.get("a", load)).toBe(5);
  });
  test("not a failure", async () => {
    const m = new Memo(1_000);
    await expect(m.get("a", () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await m.get("a", () => Promise.resolve("yes"))).toBe("yes");
  });
});

describe("the content security policy", () => {
  const of = (o: Partial<Parameters<typeof policy>[0]> = {}) =>
    new Map(policy({ nonce: "N", stripeJS: "https://js.stripe.com/v3/", mediaURL: undefined, dev: false, ...o }).split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1)]));
  test("scripts are ours with a nonce, or the provider's; nobody frames us", () => {
    const p = of();
    expect(p.get("script-src")).toEqual(["'self'", "'nonce-N'", "https://js.stripe.com"]);
    expect(p.get("frame-ancestors")).toEqual(["'none'"]);
    expect(p.get("default-src")).toEqual(["'none'"]);
  });
  test("the sandbox gets nothing of the real provider's, and eval only exists in development", () => {
    const p = of({ stripeJS: "http://localhost:8082/v3/stripe.js", mediaURL: "https://cdn.example/x/" });
    expect(JSON.stringify([...p])).not.toContain("stripe.com");
    expect(p.get("frame-src")).toEqual(["http://localhost:8082"]);
    expect(p.get("img-src")).toEqual(["'self'", "data:", "https://cdn.example"]);
    expect(of({ dev: true }).get("script-src")).toContain("'unsafe-eval'");
  });
});

test("an unknown refusal still says something true", () => {
  expect(why("out_of_stock")).toContain("not enough left");
  expect(why("brand_new_code")).toBe("The order could not be placed.");
  expect(why("constructor")).toBe("The order could not be placed.");
  expect(why(null)).toBe("The order could not be placed.");
});
