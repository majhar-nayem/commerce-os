// The catalog workspace: products, prices, promotions and stock.
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { instantIn } from "../src/dates.js";
import { parsePercent } from "../src/money.js";
import { changeOf } from "../src/pages/prices.js";
import { combinations, valuesOf } from "../src/pages/products.js";
import type { PriceRow } from "../src/types.js";
import { type Answer, base, Fail, M, me, open, type Sent } from "./fake.js";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.scrollTo = () => undefined;
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const P = "00000000-0000-7000-8000-0000000000d1";
const VA = "00000000-0000-7000-8000-0000000000d2";
const VB = "00000000-0000-7000-8000-0000000000d3";
const L = "00000000-0000-7000-8000-0000000000d4";
const V1 = "00000000-0000-7000-8000-0000000000d5";
const V2 = "00000000-0000-7000-8000-0000000000d6";
const PROMO = "00000000-0000-7000-8000-0000000000d7";
const S1 = "00000000-0000-7000-8000-0000000000d8";
const S2 = "00000000-0000-7000-8000-0000000000d9";
const L1 = "00000000-0000-7000-8000-0000000000da";
const L2 = "00000000-0000-7000-8000-0000000000db";

const as = (...roles: string[]) => ({ ...me(), roles: roles.map((role) => ({ role, merchant_id: M })) });
const row = (o: Partial<PriceRow> = {}): PriceRow => ({ variant_id: VA, product_id: P, sku: "STOLE-CLAY", variant_status: "active", amount_minor: "115000", compare_at_minor: null, ...o });
const variant = (o: object = {}) => ({ id: VA, sku: "STOLE-CLAY", option_values: ["Clay"], status: "active", tax_class: "standard", weight_grams: 220, ...o });
const product = (o: object = {}) => ({
  id: P, merchant_id: M, handle: "stole", title: "Stole", description: "Soft.", status: "draft", publish_at: null, version: 3, updated_at: "2026-12-20T00:00:00Z",
  attributes: { material: "Cotton", cloth: { pattern: "slub" } }, options: ["Colour"], variants: [variant(), variant({ id: VB, sku: "STOLE-INK", option_values: ["Ink"] })], media: [], categories: [], ...o,
});
const version = (id: string) => ({ id, status: "published", valid_from: "2026-12-01T00:00:00Z", valid_until: null });
const prices = (items: PriceRow[], v: string | null = V1) => ({ price_list_id: L, currency: "BDT", version: v === null ? null : version(v), upcoming: null, items, next: null });
const item = (o: object = {}) => ({ id: S1, merchant_id: M, variant_id: VA, product_id: P, sku: "STOLE-CLAY", variant_status: "active", location_id: L1, on_hand: 10, reserved: 3, available: 7, backorder_limit: 0, low_stock_threshold: 5, settings_version: 2, ...o });
const place = (id: string, name: string) => ({ id, code: name.toUpperCase(), name, kind: "warehouse", country: "BD", pickup_enabled: false, status: "active" });

const on = (who: object, more: Record<string, Answer> = {}): Record<string, Answer> => ({
  ...base(),
  "GET me": who,
  [`GET products/${P}`]: product(),
  [`GET merchants/${M}/categories`]: { categories: [] },
  [`GET merchants/${M}/price-lists`]: { items: [{ id: L, name: "Shop prices", currency: "BDT", prices_include_tax: true, priority: 0 }] },
  [`GET price-lists/${L}`]: { id: L, name: "Shop prices", currency: "BDT", prices_include_tax: true, priority: 0, versions: [] },
  [`GET price-lists/${L}/prices`]: prices([row(), row({ variant_id: VB, sku: "STOLE-INK", amount_minor: null })]),
  [`GET merchants/${M}/stock-items`]: { stock_items: [item()], next_after: null },
  [`GET merchants/${M}/locations`]: { locations: [place(L1, "Tejgaon"), place(L2, "Gulshan")], next_after: null },
  [`GET stock-items/${S1}`]: item(),
  [`GET stock-items/${S1}/movements`]: { movements: [], next_after: null },
  ...more,
});
const wrote = (sent: Sent[], path?: string) => sent.filter((s) => s.method !== "GET" && (path === undefined || s.path === path));
const keyOf = (s: Sent | undefined) => s?.headers["idempotency-key"];

describe("a typed price", () => {
  it.each([
    [{ now: "1150", before: "" }, undefined],
    [{ now: "1100.5", before: "" }, { variant_id: VA, amount_minor: "110050", compare_at_minor: null }],
    [{ now: "1150", before: "1300" }, { variant_id: VA, amount_minor: "115000", compare_at_minor: "130000" }],
    [{ now: "", before: "" }, { variant_id: VA, amount_minor: null, compare_at_minor: null }],
    [{ now: "", before: "5" }, "A price before needs a price now."],
    [{ now: "1150", before: "1150" }, "The price before has to be the higher one."],
    [{ now: "-5", before: "" }, "Not an amount in BDT."],
    [{ now: "1.234", before: "" }, "Not an amount in BDT."],
  ])("%j", (typed, change) => expect(changeOf(row(), typed, "BDT")).toEqual(change));
});

it("options make their combinations, and a percentage is an exact share", () => {
  expect(valuesOf("Red, Blue , Red,")).toEqual(["Red", "Blue"]);
  expect(combinations([["Red", "Blue"], ["S", "M"]])).toEqual([["Red", "S"], ["Red", "M"], ["Blue", "S"], ["Blue", "M"]]);
  expect(combinations([])).toEqual([[]]);
  expect(["12.5", "100", "0", "101", "x"].map(parsePercent)).toEqual(["0.125", "1", undefined, undefined, undefined]);
});

it("a day begins where its clocks say so, also where they skip midnight", () => {
  expect(instantIn("Asia/Dhaka", "2026-12-26", "09:30")).toBe("2026-12-26T03:30:00.000Z");
  expect(instantIn("America/Santiago", "2027-09-05")).toBe("2027-09-05T04:00:00.000Z");
  expect(instantIn("Europe/Berlin", "2027-03-28", "02:30")).toBe("2027-03-28T01:30:00.000Z");
});

it("a category somebody moved meanwhile is not moved back", async () => {
  let path = "home.table";
  const all = () => ({ categories: [{ id: "h", path: "home", name: "Home" }, { id: "g", path: "gifts", name: "Gifts" }, { id: "t", path, name: "Table" }] });
  const sent = open(`/m/${M}/catalog/categories`, on(as("merchandiser"), { [`GET merchants/${M}/categories`]: all, "PATCH categories/t": {} }));
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /^Change…\s*Table$/ }));
  await user.clear(screen.getByLabelText("In the address"));
  await user.type(screen.getByLabelText("In the address"), "dining");
  path = "gifts.table";
  await user.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText(/Somebody moved or deleted it meanwhile/);
  expect(wrote(sent)).toHaveLength(0);
  await waitFor(() => expect(screen.getByLabelText<HTMLSelectElement>("Inside").value).toBe("gifts"));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(wrote(sent)[0]?.body).toEqual({ path: "gifts.dining" }));
});

describe("products", () => {
  it("a new one is a draft with a SKU for every combination", async () => {
    const sent = open(`/m/${M}/catalog/new`, on(as("merchandiser"), { [`POST merchants/${M}/products`]: product() }));
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Title"), "Silk Stole");
    await user.click(screen.getByRole("button", { name: "Add a choice" }));
    await user.type(screen.getByLabelText("Choice 1"), "Colour");
    await user.type(screen.getByLabelText("Values of choice 1"), "Clay, Ink");
    const second = screen.getByLabelText("SKU of Ink");
    await user.clear(second);
    await user.type(second, "silk-stole-clay");
    await user.click(screen.getByRole("button", { name: "Make the draft" }));
    expect(wrote(sent)).toHaveLength(0); // two variants with one SKU
    await user.clear(second);
    await user.type(second, "INK-1");
    await user.click(screen.getByRole("button", { name: "Make the draft" }));
    await screen.findByRole("heading", { name: "Stole", level: 1 });
    expect(wrote(sent)[0]?.body).toMatchObject({
      title: "Silk Stole", handle: "silk-stole", options: ["Colour"],
      variants: [{ sku: "SILK-STOLE-CLAY", option_values: ["Clay"] }, { sku: "INK-1", option_values: ["Ink"] }],
    });
  });

  it("the page says what keeps it from selling, and publishing sends the version it showed", async () => {
    const sent = open(`/m/${M}/catalog/products/${P}`, on(as("merchandiser"), { [`POST products/${P}/publish`]: product({ status: "published" }) }));
    const sale = await screen.findByRole("region", { name: "Not on sale" });
    expect(await within(sale).findByText("Ink has no price.")).toBeTruthy();
    expect(within(sale).getByText("Ink is not kept in stock anywhere.")).toBeTruthy();
    expect(within(sale).queryByText(/^Clay/)).toBeNull();
    await userEvent.click(within(sale).getByRole("button", { name: "Put on sale" }));
    await waitFor(() => expect(wrote(sent)[0]).toMatchObject({ path: `products/${P}/publish`, body: { version: 3 } }));
  });

  it("what lies in a closed place is not for sale", async () => {
    open(`/m/${M}/catalog/products/${P}`, on(as("merchandiser"), { [`GET merchants/${M}/locations`]: { locations: [{ ...place(L1, "Tejgaon"), status: "inactive" }], next_after: null } }));
    expect(await screen.findByText("Clay is out of stock.")).toBeTruthy();
  });

  it("nothing is said to be missing while a service has not answered", async () => {
    open(`/m/${M}/catalog/products/${P}`, on(as("merchandiser"), { [`GET price-lists/${L}/prices`]: new Fail(503, "unavailable"), [`GET merchants/${M}/stock-items`]: new Fail(503, "unavailable") }));
    const sale = await screen.findByRole("region", { name: "Not on sale" });
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Try again" }).length).toBe(2));
    expect(within(sale).queryByText("Before it sells:")).toBeNull();
  });

  it("an edit sends only what was changed here, keeps attributes it does not show, and goes on after somebody else's", async () => {
    let now = product();
    let refuse = true;
    const sent = open(
      `/m/${M}/catalog/products/${P}`,
      on(as("merchandiser"), {
        [`GET products/${P}`]: () => now,
        [`PATCH products/${P}`]: () => {
          if (refuse) {
            refuse = false;
            now = product({ version: 4, title: "Fine stole" });
            return new Fail(409, "version_conflict", { current_version: 4 });
          }
          return now;
        },
      }),
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit…" }));
    const dialog = within(screen.getByRole("dialog"));
    const material = dialog.getByLabelText("Material");
    await user.clear(material);
    await user.type(material, "Silk");
    await user.click(dialog.getByRole("button", { name: "Save" }));
    await dialog.findByText("Somebody changed it to “Fine stole” meanwhile.");
    await user.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const attributes = { material: "Silk", cloth: { pattern: "slub" } };
    expect(wrote(sent).map((s) => s.body)).toEqual([{ version: 3, attributes }, { version: 4, attributes }]);
  });

  it("somebody without the role reads and is offered nothing to change", async () => {
    open(`/m/${M}/catalog/products/${P}`, on(as("viewer")));
    await screen.findByText("Changing it needs the merchandiser role.");
    expect(screen.queryByRole("button", { name: /Edit|Change|Withdraw|Add a variant|Keep in stock/ })).toBeNull();
  });
});

const box = (name: string) => screen.findByLabelText(name) as Promise<HTMLInputElement>;

describe("prices", () => {
  it("what is typed is looked over, then published against the prices it was typed over", async () => {
    const sent = open(`/m/${M}/catalog/prices`, on(as("merchandiser"), { [`POST price-lists/${L}/changes`]: { id: V2 } }));
    const user = userEvent.setup();
    await user.type(await box("Price of STOLE-INK"), "1200");
    await user.click(screen.getByRole("button", { name: "Look over and publish…" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("No price")).toBeTruthy();
    expect(dialog.getByText("1,200.00")).toBeTruthy();
    await user.click(dialog.getByRole("button", { name: "Publish 1 price" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(wrote(sent)[0]?.body).toEqual({ base_version_id: V1, changes: [{ variant_id: VB, amount_minor: "120000", compare_at_minor: null }] });
    expect(screen.queryByRole("group", { name: "Changes not published yet" })).toBeNull();
  });

  it("after somebody else's prices the typed ones stay, and are compared with the new ones before a second try", async () => {
    let theirs = false;
    const after = [row({ amount_minor: "99000" }), row({ variant_id: VB, sku: "STOLE-INK", amount_minor: null })];
    const sent = open(
      `/m/${M}/catalog/prices`,
      on(as("merchandiser"), {
        [`GET price-lists/${L}/prices`]: () => (theirs ? prices(after, V2) : prices([row()])),
        [`GET price-list-versions/${V2}`]: { prices: after },
        [`POST price-lists/${L}/changes`]: () => {
          if (!theirs) {
            theirs = true;
            return new Fail(409, "version_conflict", { current_version_id: V2 });
          }
          return { id: "v3" };
        },
      }),
    );
    const user = userEvent.setup();
    const input = await box("Price of STOLE-CLAY");
    await user.clear(input);
    await user.type(input, "1000");
    await user.click(screen.getByRole("button", { name: "Look over and publish…" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("1,150.00")).toBeTruthy();
    await user.click(dialog.getByRole("button", { name: "Publish 1 price" }));
    await dialog.findByText("990.00");
    expect(dialog.getByText("1,000.00")).toBeTruthy();
    await user.click(dialog.getByRole("button", { name: "Publish 1 price" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(wrote(sent).map((s) => (s.body as { base_version_id: string }).base_version_id)).toEqual([V1, V2]);
    expect(keyOf(wrote(sent)[0])).not.toBe(keyOf(wrote(sent)[1]));
  });
});

describe("prices somebody else changed", () => {
  it("only the figure that was typed is sent, beside what the other is by now", async () => {
    let theirs = false;
    const after = [row({ amount_minor: "120000" })];
    const sent = open(
      `/m/${M}/catalog/products/${P}`,
      on(as("merchandiser"), {
        [`GET price-lists/${L}/prices`]: () => (theirs ? prices(after, V2) : prices([row()])),
        [`GET price-list-versions/${V2}`]: { prices: after },
        [`POST price-lists/${L}/changes`]: () => {
          if (!theirs) {
            theirs = true;
            return new Fail(409, "version_conflict", { current_version_id: V2 });
          }
          return { id: "v3" };
        },
      }),
    );
    const user = userEvent.setup();
    const button = await screen.findByRole<HTMLButtonElement>("button", { name: "Change prices…" });
    await waitFor(() => expect(button.disabled).toBe(false));
    await user.click(button);
    await user.type(await screen.findByLabelText("Price of Clay before"), "1500");
    await user.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>("Price of Clay").value).toBe("1200.00"));
    await user.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(wrote(sent)[1]?.body).toEqual({ base_version_id: V2, changes: [{ variant_id: VA, amount_minor: "120000", compare_at_minor: "150000" }] });
  });

  it("a typed price that no longer fits is said, not left out; one put back is nobody's change", async () => {
    let theirs = false;
    const ink = { variant_id: VB, sku: "STOLE-INK" };
    const after = [row({ amount_minor: "90000", compare_at_minor: "95000" }), row({ ...ink, amount_minor: "50000" })];
    const sent = open(
      `/m/${M}/catalog/prices`,
      on(as("merchandiser"), {
        [`GET price-lists/${L}/prices`]: () => (theirs ? prices(after, V2) : prices([row(), row({ ...ink, amount_minor: "40000" })])),
        [`GET price-list-versions/${V2}`]: { prices: after },
        [`POST price-lists/${L}/changes`]: () => {
          theirs = true;
          return new Fail(409, "version_conflict", { current_version_id: V2 });
        },
      }),
    );
    const user = userEvent.setup();
    const clay = await box("Price of STOLE-CLAY");
    const other = await box("Price of STOLE-INK");
    await user.clear(other);
    await user.type(other, "400"); // as it was
    await user.clear(clay);
    await user.type(clay, "1000");
    await user.click(screen.getByRole("button", { name: "Look over and publish…" }));
    const dialog = within(screen.getByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "Publish 1 price" }));
    await dialog.findByText("STOLE-CLAY: The price before has to be the higher one.");
    expect(dialog.getByRole<HTMLButtonElement>("button", { name: /^Publish/ }).disabled).toBe(true);
    expect(wrote(sent)).toHaveLength(1);
    expect(other.value).toBe("500.00");
  });

  it("what is typed is still there after looking something up", async () => {
    open(`/m/${M}/catalog/prices`, on(as("merchandiser")));
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Price of STOLE-INK"), "77");
    await user.click(screen.getByRole("link", { name: "STOLE-INK" }));
    await screen.findByRole("heading", { name: "Stole", level: 1 });
    await user.click(screen.getByRole("link", { name: "← Products" }));
    await user.click(await screen.findByRole("link", { name: "Prices" }));
    expect((await screen.findByLabelText<HTMLInputElement>("Price of STOLE-INK")).value).toBe("77");
    await user.click(screen.getByRole("button", { name: "Drop them" }));
    expect(screen.getByLabelText<HTMLInputElement>("Price of STOLE-INK").value).toBe("");
  });
});

it("categories: what somebody else filed meanwhile stays", async () => {
  const cats = ["Wear", "Sale"].map((name, i) => ({ id: `c${i}`, path: name.toLowerCase(), name }));
  let now = product();
  const sent = open(
    `/m/${M}/catalog/products/${P}`,
    on(as("merchandiser"), {
      [`GET merchants/${M}/categories`]: { categories: cats },
      [`GET products/${P}`]: () => now,
      [`PUT products/${P}/categories`]: () => {
        if (now.version === 3) {
          now = product({ version: 4, categories: [cats[1]] });
          return new Fail(409, "version_conflict", { current_version: 4 });
        }
        return now;
      },
    }),
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Change…" }));
  await user.click(await screen.findByLabelText("Wear"));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>("Sale").checked).toBe(true));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(wrote(sent)[1]?.body).toEqual({ version: 4, category_ids: ["c1", "c0"] });
});

describe("promotions", () => {
  it("one with a code gets the code before it starts, and a second try repeats nothing", async () => {
    let lost = true;
    const sent = open(
      `/m/${M}/catalog/promotions/new`,
      on(as("merchandiser"), {
        [`POST merchants/${M}/promotions`]: { id: PROMO },
        [`POST promotions/${PROMO}/codes`]: { id: "c" },
        [`POST promotions/${PROMO}/versions`]: () => {
          if (lost) {
            lost = false;
            return new Fail(503, "unavailable");
          }
          return { id: V1 };
        },
        [`POST promotion-versions/${V1}/publish`]: {},
        [`GET promotions/${PROMO}`]: { id: PROMO, merchant_id: M, name: "Eid", stacking_class: "stackable", priority: 0, total_usage_limit: null, per_customer_limit: null, used_count: 0, automatic: false, versions: [] },
        [`GET promotions/${PROMO}/codes`]: { codes: [], next_after: null },
      }),
    );
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Name"), "Eid");
    await user.type(screen.getByLabelText("Percent off"), "12.5");
    await user.type(screen.getByLabelText("Only for orders from, in BDT"), "2000");
    await user.click(screen.getByRole("button", { name: "Start it" }));
    expect(wrote(sent)).toHaveLength(0); // no code yet
    await user.type(screen.getByLabelText("Code"), "EID26");
    await user.click(screen.getByRole("button", { name: "Start it" }));
    await waitFor(() => expect(wrote(sent)).toHaveLength(3));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Start it" }).disabled).toBe(false));
    // What is there cannot be changed any more; it is said, and gone on with.
    expect(screen.getByText(/with the code EID26\. It gives nothing yet/)).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Everybody" }).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Start it" }));
    await screen.findByRole("heading", { name: "Eid", level: 1 });
    const w = wrote(sent);
    expect(w.map((s) => s.path)).toEqual([
      `merchants/${M}/promotions`, `promotions/${PROMO}/codes`, `promotions/${PROMO}/versions`, `promotions/${PROMO}/versions`, `promotion-versions/${V1}/publish`,
    ]);
    expect(keyOf(w[2])).toBe(keyOf(w[3]));
    expect(w[2]?.body).toEqual({ kind: "percent_off", scope: "order", percent: "0.125", conditions: { eligibility: { min_subtotal_minor: "200000" } } });
  });
});

it("a minimum without a currency is not offered where there are several", async () => {
  const l = (id: string, currency: string) => ({ id, name: currency, currency, prices_include_tax: true, priority: 0 });
  open(`/m/${M}/catalog/promotions/new`, on(as("merchandiser"), { [`GET merchants/${M}/price-lists`]: { items: [l(L, "BDT"), l(V1, "USD")] } }));
  await screen.findByText(/sells in several currencies/);
  expect(screen.queryByLabelText(/^Only for orders from/)).toBeNull();
  await userEvent.selectOptions(screen.getByLabelText("What they get"), "amount_off");
  await userEvent.selectOptions(screen.getByLabelText("Currency"), "USD");
  expect(screen.getByLabelText("Only for orders from, in USD")).toBeTruthy();
});

describe("stock", () => {
  it("goods come in once however often they are sent, and a correction needs a reason", async () => {
    let lost = true;
    const sent = open(
      `/m/${M}/stock/${S1}`,
      on(as("inventory_manager"), {
        [`POST stock-items/${S1}/movements`]: () => {
          if (lost) {
            lost = false;
            return new Fail(503, "unavailable");
          }
          return {};
        },
      }),
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Goods came in…" }));
    await user.type(screen.getByLabelText("How many"), "12");
    await user.click(screen.getByRole("button", { name: "Put 12 on the shelf" }));
    await waitFor(() => expect(wrote(sent)).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Put 12 on the shelf" }).disabled).toBe(false));
    await user.click(screen.getByRole("button", { name: "Put 12 on the shelf" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(keyOf(wrote(sent)[0])).toBe(keyOf(wrote(sent)[1]));

    await user.click(screen.getByRole("button", { name: "Correct the count…" }));
    await user.type(screen.getByLabelText("How many fewer"), "11");
    await user.type(screen.getByLabelText("Why"), "two were torn");
    await user.click(screen.getByRole("button", { name: "Correct it" }));
    await screen.findByText("There are only 10.");
    await user.clear(screen.getByLabelText("How many fewer"));
    await user.type(screen.getByLabelText("How many fewer"), "2");
    await user.click(screen.getByRole("button", { name: "Correct it" }));
    await waitFor(() => expect(wrote(sent)[2]?.body).toEqual({ kind: "adjust", quantity: -2, reason: "two were torn" }));
  });

  it("only what is not held can move, to a place that may never have had it", async () => {
    const sent = open(`/m/${M}/stock/${S1}`, on(as("inventory_manager"), { [`POST merchants/${M}/stock-items`]: item({ id: S2, location_id: L2 }), [`POST merchants/${M}/transfers`]: {} }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Move to another place…" }));
    await screen.findByRole("option", { name: "Gulshan (0 there)" });
    await user.selectOptions(screen.getByLabelText("Where to"), L2);
    await user.type(screen.getByLabelText("How many"), "8");
    await user.click(screen.getByRole("button", { name: "Move them" }));
    await screen.findByText("Only 7 can leave: the rest is held for orders.");
    await user.clear(screen.getByLabelText("How many"));
    await user.type(screen.getByLabelText("How many"), "7");
    await user.click(screen.getByRole("button", { name: "Move them" }));
    await waitFor(() => expect(wrote(sent, `merchants/${M}/transfers`)[0]?.body).toMatchObject({ from_stock_item_id: S1, to_stock_item_id: S2, quantity: 7 }));
  });

  it("a limit that is taken away is cleared, not set to nothing", async () => {
    const sent = open(`/m/${M}/stock/${S1}`, on(as("inventory_manager"), { [`PATCH stock-items/${S1}`]: item() }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Limits…" }));
    await user.clear(screen.getByLabelText("Low at"));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(wrote(sent)[0]?.body).toEqual({ settings_version: 2, clear_low_stock_threshold: true }));
  });
});
