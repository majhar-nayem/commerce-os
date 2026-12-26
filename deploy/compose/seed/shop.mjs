// The merchant that sells: "Taant Ghar" (the loom house), its goods, prices, tax, delivery and stock,
// a payment account in the sandbox, and a reconciliation scope over the shop's own orders. Each step
// looks at what is there first, so an interrupted seed goes on where it stopped.
import { randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { api, me, person, until } from "./api.mjs";
import { help } from "./help.mjs";
import { CATEGORIES, GOODS, priceOf, stockOf, variantsOf } from "./goods.mjs";

const HANDLE = "taant-ghar";
const post = async (path, body, o = {}) => (await api(path, { method: "POST", body, headers: { "idempotency-key": randomUUID() }, ...o })).body;
const get = async (path) => (await api(path)).body;

/** Orders come from the store itself, so a capture that names one of its payments waits for the order. */
const RULES = { format: 1, rules: [], payouts: { enabled: true, bank_window_days: 5 }, tenders: { hold_days: 30 } };

export async function shop() {
  const merchant =
    (await get("/v1/merchants")).merchants.find((m) => m.shop_handle === HANDLE) ??
    (await post("/v1/merchants", { name: "Taant Ghar", timezone: "Asia/Dhaka", reporting_currency: "BDT", approval_threshold_minor: "100000", shop_handle: HANDLE, shop_url: "http://localhost:3001" }));
  const of = `/v1/merchants/${merchant.id}`;

  const had = (await get(`${of}/accounts`)).accounts;
  const account = async (provider, account_kind, external_account_id, display_name, more = {}) =>
    had.find((a) => a.external_account_id === external_account_id) ?? (await post(`${of}/accounts`, { provider, account_kind, external_account_id, display_name, currency: "BDT", ...more }));
  const settled = { settlement_tz: "Asia/Dhaka" };
  const psp = await account("stripe", "psp", "taant-ghar-sandbox", "Payment sandbox", settled);
  const bank = await account("generic", "bank", "taant-ghar-bank", "City Bank, shop account", settled);
  const store = await account("commerceos", "order_source", "taant-ghar-store", "Orders of this shop", settled);

  // payments and the sandbox start when this file is there.
  const file = process.env.PAYMENTS_ACCOUNTS_FILE;
  await writeFile(`${file}.new`, JSON.stringify([{
    tenant_id: me.tenant.id, merchant_id: merchant.id, account_id: psp.id, provider: "stripe",
    secret_key: process.env.SANDBOX_SECRET_KEY, webhook_secret: process.env.SANDBOX_WEBHOOK_SECRET, capture_method: "automatic",
  }]), { mode: 0o644 });
  await rename(`${file}.new`, file);

  // ---------------------------------------------------------------------------------------- catalog
  const categories = await until("catalog to know the merchant", async () => (await get(`${of}/categories`)).categories);
  const categoryID = new Map(categories.map((c) => [c.path, c.id]));
  for (const [path, name] of CATEGORIES) {
    if (!categoryID.has(path)) categoryID.set(path, (await post(`${of}/categories`, { path, name })).id);
  }
  const products = await get(`${of}/products?limit=100`);
  const made = new Map(products.products.map((p) => [p.handle, p.id]));
  const variants = []; // { id, price, was, stock }
  for (const g of [...GOODS].reverse()) { // the newest first in the shop is the first of the list
    let p = made.has(g.handle)
      ? await get(`/v1/products/${made.get(g.handle)}`)
      : await post(`${of}/products`, {
          handle: g.handle, title: g.title, description: g.description, options: Object.keys(g.options), variants: variantsOf(g),
          category_ids: g.categories.map((c) => categoryID.get(c)),
          attributes: { material: g.material, made_in: g.made_in, care: g.care, ...(g.size ? { size: g.size } : {}), cloth: g.cloth },
        });
    if (p.status !== "published") p = await post(`/v1/products/${p.id}/publish`, { version: p.version });
    for (const v of p.variants) variants.push({ id: v.id, price: priceOf(g, v.option_values), was: g.was, stock: stockOf(g, v.option_values) });
  }

  // ----------------------------------------------------------------------------- prices, tax, delivery
  const since = new Date(Date.now() - 60_000).toISOString();
  const lists = await until("pricing to know the merchant", async () => (await get(`${of}/price-lists`)).items);
  const publish = async (kind, parent, body) => {
    const v = await post(`${parent}/versions`, body);
    await post(`/v1/${kind}/${v.id}/publish`, {});
  };
  // A parent may be there without what makes it count: each is looked at for itself.
  const published = async (path) => (await get(path)).versions.some((v) => v.status === "published");
  const list = lists[0] ?? (await post(`${of}/price-lists`, { name: "Shop prices", currency: "BDT", prices_include_tax: true }));
  if (!(await published(`/v1/price-lists/${list.id}`))) {
    // pricing takes a price for a variant only once catalog has told it of the variant.
    await until("pricing to know the variants", async () => {
      await publish("price-list-versions", `/v1/price-lists/${list.id}`, {
        valid_from: since,
        prices: variants.map((v) => ({ variant_id: v.id, amount_minor: String(v.price), ...(v.was ? { compare_at_minor: String(v.was) } : {}) })),
      });
      return true;
    });
  }
  const region = (await get(`${of}/tax-regions`)).items[0] ?? (await post(`${of}/tax-regions`, { country: "BD", rounding_level: "line" }));
  if (!(await published(`/v1/tax-regions/${region.id}`))) {
    await publish("tax-rule-versions", `/v1/tax-regions/${region.id}`, {
      valid_from: since, source_note: "An example rate for the demo, not tax advice", rates: [{ tax_class: "standard", rate: "0.075", applies_to_shipping: true }],
    });
  }
  const zone = (await get(`${of}/shipping-zones`)).items[0] ?? (await post(`${of}/shipping-zones`, { name: "Bangladesh", countries: ["BD"] }));
  const { rates } = await get(`/v1/shipping-zones/${zone.id}`);
  for (const [name, amount_minor, more] of [["Courier, 2 to 4 days", "8000", { free_over_minor: "500000" }], ["Same-week express", "18000", {}]]) {
    if (!rates.some((x) => x.name === name)) await post(`/v1/shipping-zones/${zone.id}/rates`, { name, currency: "BDT", amount_minor, ...more });
  }
  const promo = (await get(`${of}/promotions`)).items[0] ?? (await post(`${of}/promotions`, { name: "First order", stacking_class: "stackable" }));
  // The code first: a promotion without any is everybody's.
  await api(`/v1/promotions/${promo.id}/codes`, { method: "POST", body: { code: "WELCOME10" }, headers: { "idempotency-key": randomUUID() }, ok: [409] });
  if (!(await published(`/v1/promotions/${promo.id}`))) {
    await publish("promotion-versions", `/v1/promotions/${promo.id}`, { valid_from: since, kind: "percent_off", scope: "order", percent: "0.10" });
  }

  // ---------------------------------------------------------------------------------------- letters
  // Without an active text for a kind of letter, dispatcher sends none of it.
  await until("dispatcher to know the admin", async () => (await api("/v1/message-templates/install-defaults", { method: "POST" })).body);

  // ------------------------------------------------------------------------------------------ stock
  const locations = await until("inventory to know the merchant", async () => (await get(`${of}/locations`)).locations);
  const store_room = locations[0] ?? (await post(`${of}/locations`, { code: "TEJ", name: "Tejgaon store room", kind: "warehouse", country: "BD" }));
  const items = (await get(`${of}/stock-items?limit=100`)).stock_items;
  for (const v of variants) {
    const item =
      items.find((i) => i.variant_id === v.id) ??
      (await until("inventory to know the variants", () => post(`${of}/stock-items`, { variant_id: v.id, location_id: store_room.id, low_stock_threshold: 5 })));
    if (item.version === 1 && v.stock > 0) await post(`/v1/stock-items/${item.id}/movements`, { kind: "receive", quantity: v.stock, reference: "opening-stock", reason: "opening stock" });
  }

  // ----------------------------------------------------------------------------------- reconciliation
  const scopes = await until("recon to know the merchant", async () => (await get(`/v1/scopes?merchant_id=${merchant.id}`)).scopes);
  const scope =
    scopes.find((s) => s.name === "Online shop") ??
    (await until("recon to know the accounts", () => post("/v1/scopes", { merchant_id: merchant.id, name: "Online shop", account_ids: [store.id, psp.id, bank.id] })));
  if (scope.active_rule_set_version_id === null) {
    const draft = await until("recon to take the rules", () => post(`/v1/scopes/${scope.id}/rule-sets`, { name: "Own orders captures and payouts", definition: RULES }), 30);
    await post(`/v1/rule-set-versions/${draft.id}/activate`, {});
  }

  await person("nasrin", "merchandiser", merchant.id);
  await person("jamal", "inventory_manager", merchant.id);
  await help(merchant.id);

  // Found by search with its price: every event has been through.
  await until("every product to be found with its price", async () => {
    const r = await api("/v1/storefront/search?limit=50", { token: undefined, headers: { "x-shop": HANDLE } });
    return r.body.total === GOODS.length && r.body.products.every((p) => p.price_min_minor !== null);
  });
  console.log(`shop ${merchant.name}: ${GOODS.length} products, ${variants.length} variants`);
}
