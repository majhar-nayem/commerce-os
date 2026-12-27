// Integration tests against PostgreSQL 18 with the real migrations (scripts/integration.sh): the
// catalog replica consumer, the console's rules and their versioning, display and binding quotes,
// quote verification, holds (reserve, redeem, release) with their races, gift cards and store
// credit, idempotency, and tenant isolation. All data is synthetic.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { ProductStatus, ProductUpdatedSchema, VariantStatus } from "@commerceos/contracts/catalog/v1/events";
import { EnvelopeSchema } from "@commerceos/contracts/events/v1/envelope";
import { PriceListVersionActivatedSchema } from "@commerceos/contracts/pricing/v1/events";
import { AuditRecordedSchema } from "@commerceos/contracts/platform/v1/events";
import { newPool, type Pool } from "@commerceos/runtime";
import { RequestMethod } from "@nestjs/common";
import pg from "pg";
import { pino } from "pino";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type Config } from "../../src/config.js";
import { buildApi } from "../../src/http/app.js";
import { PriceListController, PromotionController, ShippingController, StoredValueController, TaxController } from "../../src/http/controllers.js";
import { apply, decode, handleCatalogRecord } from "../../src/replica.js";

const env = (k: string): string => {
  const v = process.env[k];
  if (v === undefined || v === "") {
    throw new Error(`${k} is required: run scripts/integration.sh`);
  }
  return v;
};

const GATEWAY = "gateway-token-for-integration-tests-0001";
const SERVICE = "service-token-for-integration-tests-0001";
const log = pino({ level: "silent" });

let admin: pg.Pool; // superuser: seeds the tenancy replica and inspects, bypassing RLS
let pool: Pool;
let cfg: Config;
let api: Awaited<ReturnType<typeof buildApi>>;

const T = uuidv7(); // tenant
const T2 = uuidv7(); // another tenant
const M = uuidv7(); // merchant
const MERCH = uuidv7(); // merchandiser
const ADMIN = uuidv7(); // admin
const VIEWER = uuidv7(); // a role that may only read
const OUTSIDER = uuidv7(); // no role
const PRODUCT = uuidv7();
const VA = uuidv7();
const VB = uuidv7();
const CUSTOMER = uuidv7();

interface Res {
  status: number;
  // biome-ignore lint: response bodies are inspected loosely in tests
  body: any;
  headers: Record<string, string | string[] | number | undefined>;
}

type Method = "GET" | "POST" | "PUT" | "PATCH";

async function call(method: Method, url: string, headers: Record<string, string>, payload?: object): Promise<Res> {
  const r = await api.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
  return { status: r.statusCode, body: r.body === "" ? undefined : JSON.parse(r.body), headers: r.headers };
}

const as = (who: string, tenant = T, extra: Record<string, string> = {}) => ({
  "x-gateway-token": GATEWAY,
  "x-tenant-id": tenant,
  "x-principal-type": "user",
  "x-principal-id": who,
  ...extra,
});
const svc = (tenant = T) => ({ authorization: `Bearer ${SERVICE}`, "x-tenant-id": tenant, "x-caller-service": "checkout" });
const shop = (tenant = T) => ({ "x-gateway-token": GATEWAY, "x-tenant-id": tenant });

const console_ = (method: Method, url: string, body?: object, who = MERCH, extra: Record<string, string> = {}) => call(method, url, as(who, T, extra), body);
const internal = (method: Method, url: string, body?: object, tenant = T) => call(method, url, svc(tenant), body);

function catalogEvent(version: bigint, status: ProductStatus, variants: { id: string; sku: string; status: VariantStatus; taxClass?: string; weight?: number }[], tenant = T): Buffer {
  const data = toBinary(
    ProductUpdatedSchema,
    create(ProductUpdatedSchema, {
      product: {
        productId: PRODUCT,
        merchantId: M,
        version,
        handle: "tee",
        title: "Tee",
        status,
        variants: variants.map((v) => ({ variantId: v.id, sku: v.sku, status: v.status, taxClass: v.taxClass ?? "standard", ...(v.weight === undefined ? {} : { weightGrams: v.weight }) })),
      },
    }),
  );
  return Buffer.from(
    toBinary(
      EnvelopeSchema,
      create(EnvelopeSchema, { id: uuidv7(), type: "commerceos.catalog.product.updated.v1", source: "catalog", tenantId: tenant, merchantId: M, partitionKey: M, schemaVersion: 1, data }),
    ),
  );
}

const outbox = async (type: string) =>
  (await admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`, [T, type])).rows[0]?.n;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: env("PRICING_TEST_ADMIN_URL"), max: 2 });
  pool = newPool(env("PRICING_TEST_APP_URL"), 10, () => undefined);
  cfg = loadConfig({
    PRICING_DATABASE_URL: env("PRICING_TEST_APP_URL"),
    PRICING_MAINT_DATABASE_URL: env("PRICING_TEST_MAINT_URL"),
    PRICING_GATEWAY_TOKEN: GATEWAY,
    PRICING_SERVICE_TOKEN: SERVICE,
    // Fixed test keys with varied bytes (the config refuses patterned ones).
    PRICING_GIFT_CARD_KEYS: `k2=${testKey(7)},k1=${testKey(13)}`,
  });
  api = await buildApi({ pool, cfg, log, ready: async () => undefined });
  for (const t of [T, T2]) {
    await admin.query(
      `INSERT INTO replica_merchants (tenant_id, id, timezone, reporting_currency, approval_threshold_minor, review_variance_threshold_minor, status, source_version, source_event_id)
       VALUES ($1, $2, 'UTC', 'USD', 0, 0, 'active', 1, $3)`,
      [t, M, uuidv7()],
    );
  }
  const bind = (who: string, role: string) =>
    admin.query(
      `INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id, source_version, source_event_id)
       VALUES ($1, $2, 'user', $3, $4, $5, 1, $6)`,
      [T, uuidv7(), who, role, M, uuidv7()],
    );
  await bind(MERCH, "merchandiser");
  await bind(ADMIN, "admin");
  await bind(VIEWER, "analyst");
});

function testKey(step: number): string {
  return Buffer.from(Array.from({ length: 32 }, (_, i) => (i * step + 1) % 256)).toString("hex");
}

afterAll(async () => {
  await api?.close();
  await pool?.end();
  await admin?.end();
});

describe("catalog replica", () => {
  it("keeps the highest product version and ignores older ones", async () => {
    const v2 = decode(
      catalogEvent(2n, ProductStatus.PUBLISHED, [
        { id: VA, sku: "TEE-S", status: VariantStatus.ACTIVE, weight: 200 },
        { id: VB, sku: "TEE-M", status: VariantStatus.ACTIVE, weight: 300 },
      ]),
    );
    expect(v2).not.toBeNull();
    expect(await apply(pool, v2!)).toBe("applied");
    expect(await apply(pool, decode(catalogEvent(1n, ProductStatus.DRAFT, []))!)).toBe("stale");
    const r = await admin.query(`SELECT status, version FROM catalog_products WHERE tenant_id = $1 AND id = $2`, [T, PRODUCT]);
    expect(r.rows[0]).toEqual({ status: "published", version: 2n });
  });

  it("skips a record that can never apply instead of holding the partition", async () => {
    const bad = catalogEvent(3n, ProductStatus.PUBLISHED, [{ id: VA, sku: "TEE-S", status: VariantStatus.ACTIVE, taxClass: "Not A Class" }]);
    const ok = await handleCatalogRecord(pool, log, { value: bad, topic: "catalog.products.v1", partition: 0, offset: 1n }, new AbortController().signal);
    expect(ok).toBe(true);
    const r = await admin.query(`SELECT version FROM catalog_products WHERE tenant_id = $1 AND id = $2`, [T, PRODUCT]);
    expect(r.rows[0].version).toBe(2n);
  });
});

let list: string;
let version: string;
let promoAuto: string;
let promoCode: string;
let rate: string;

describe("console rules", () => {
  it("decides access from the replica: 404 without a role, 403 read-only", async () => {
    const body = { name: "Retail", currency: "USD", prices_include_tax: false };
    expect((await console_("POST", `/v1/merchants/${M}/price-lists`, body, OUTSIDER)).status).toBe(404);
    expect((await console_("POST", `/v1/merchants/${M}/price-lists`, body, VIEWER)).status).toBe(403);
    expect((await console_("GET", `/v1/merchants/${M}/price-lists`, undefined, VIEWER)).status).toBe(200);
    expect((await call("GET", `/v1/merchants/${M}/price-lists`, { "x-tenant-id": T })).status).toBe(401);
  });

  it("publishes price-list versions without overlap, and supersedes", async () => {
    const l = await console_("POST", `/v1/merchants/${M}/price-lists`, { name: "Retail", currency: "USD", prices_include_tax: false });
    expect(l.status, JSON.stringify(l.body)).toBe(201);
    list = l.body.id;
    const v = await console_("POST", `/v1/price-lists/${list}/versions`, {
      valid_from: "2026-01-01T00:00:00Z",
      prices: [
        { variant_id: VA, amount_minor: "2000" },
        { variant_id: VB, amount_minor: "1500", compare_at_minor: "1800" },
      ],
    });
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    version = v.body.id;
    expect((await console_("POST", `/v1/price-list-versions/${version}/publish`, {})).status).toBe(200);
    // Frozen once published.
    expect((await console_("PUT", `/v1/price-list-versions/${version}/prices`, { prices: [] })).body.code).toBe("not_draft");
    // An overlapping draft is refused, naming the clash; superseding it works.
    const v2 = await console_("POST", `/v1/price-lists/${list}/versions`, {
      valid_from: "2026-06-01T00:00:00Z",
      prices: [
        { variant_id: VA, amount_minor: "2000" },
        { variant_id: VB, amount_minor: "1500" },
      ],
    });
    const clash = await console_("POST", `/v1/price-list-versions/${v2.body.id}/publish`, {});
    expect(clash.status).toBe(409);
    expect(clash.body.clashing[0].version_id).toBe(version);
    const sup = await console_("POST", `/v1/price-list-versions/${v2.body.id}/publish`, { supersedes_version_id: version });
    expect(sup.status, JSON.stringify(sup.body)).toBe(200);
    expect(sup.body.superseded_version_id).toBe(version);
    version = v2.body.id;
    expect(await outbox("commerceos.pricing.price_list_version.activated.v1")).toBe("2");
    // What a reader needs to choose the same list as a quote does.
    const { rows } = await admin.query<{ payload: Buffer; priority: number }>(
      `SELECT o.payload, l.priority FROM outbox_events o, price_lists l WHERE o.tenant_id = $1 AND l.id = $2
          AND o.event_type = 'commerceos.pricing.price_list_version.activated.v1' ORDER BY o.id DESC LIMIT 1`,
      [T, list],
    );
    const sent = fromBinary(PriceListVersionActivatedSchema, fromBinary(EnvelopeSchema, rows[0]!.payload).data);
    expect(sent).toMatchObject({ versionId: version, priority: rows[0]!.priority, customerGroupId: "" });
  });

  it("reads what every variant costs now, and changes some of it in one step", async () => {
    const retail = await console_("POST", `/v1/merchants/${M}/price-lists`, { name: "Outlet", currency: "EUR", prices_include_tax: true });
    const L = `/v1/price-lists/${retail.body.id}`;
    const read = async (q = "") => (await console_("GET", `${L}/prices${q}`, undefined, VIEWER)).body;
    const change = (base_version_id: string | null, changes: object[], who = MERCH, extra = {}) => console_("POST", `${L}/changes`, { base_version_id, changes }, who, extra);

    // Nothing is priced yet: both variants are there, without a price.
    expect(await read()).toMatchObject({ version: null, next: null, items: [{ sku: "TEE-M", variant_id: VB, product_id: PRODUCT, amount_minor: null }, { sku: "TEE-S", amount_minor: null }] });
    const first = await change(null, [{ variant_id: VA, amount_minor: "2000" }]);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ status: "published", superseded_version_id: null, valid_until: null });
    const base = first.body.id as string;
    expect(await read("?unpriced=true")).toMatchObject({ version: { id: base }, items: [{ sku: "TEE-M" }] });
    expect(await read("?limit=1")).toMatchObject({ items: [{ sku: "TEE-M" }], next: VB });
    expect(await read(`?limit=1&after=${VB}`)).toMatchObject({ items: [{ sku: "TEE-S", amount_minor: "2000" }], next: null });
    expect((await read("?sku=e-s")).items).toHaveLength(1);
    expect((await read("?sku=%25")).items).toEqual([]);
    expect((await read(`?product_id=${uuidv7()}`)).items).toEqual([]);

    // One price changes, the other stays, and the version in force before is retired in the same step.
    const key = { "idempotency-key": uuidv7() };
    const second = await change(base, [{ variant_id: VB, amount_minor: "900", compare_at_minor: "1200" }], MERCH, key);
    expect(second.body).toMatchObject({ superseded_version_id: base });
    expect((await change(base, [{ variant_id: VB, amount_minor: "900", compare_at_minor: "1200" }], MERCH, key)).body.id).toBe(second.body.id);
    expect((await read()).items.map((i: { amount_minor: string }) => i.amount_minor)).toEqual(["900", "2000"]);
    expect(new Date(second.body.valid_from).getTime()).toBeGreaterThanOrEqual(new Date(first.body.valid_from).getTime());

    // Who read the old prices is told, and changes nothing. Of two at once, one wins.
    const stale = await change(base, [{ variant_id: VA, amount_minor: "1" }]);
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "version_conflict", current_version_id: second.body.id });
    const both = await Promise.all(["1900", "1800"].map((amount_minor) => change(second.body.id, [{ variant_id: VA, amount_minor }])));
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);

    // A price can go; a wrong one is refused whole.
    const now = (await read()).version.id;
    expect((await change(now, [{ variant_id: VA, amount_minor: null }])).status).toBe(201);
    const after = await read();
    expect(after.items.map((i: { amount_minor: string | null }) => i.amount_minor)).toEqual(["900", null]);
    expect((await change(after.version.id, [{ variant_id: uuidv7(), amount_minor: "5" }])).body.code).toBe("unknown_variant");
    expect((await change(after.version.id, [{ variant_id: uuidv7(), amount_minor: null }])).body.code).toBe("unknown_variant");
    // A list in force without any price would shadow every other list of its currency.
    expect((await change(after.version.id, [{ variant_id: VB, amount_minor: null }])).body.code).toBe("no_prices");
    expect((await change(after.version.id, [{ variant_id: VB, amount_minor: "5", compare_at_minor: "5" }])).status).toBe(400);
    expect((await change(after.version.id, [{ variant_id: VB, amount_minor: "5" }], VIEWER)).status).toBe(403);
    expect((await change(after.version.id, [{ variant_id: VB, amount_minor: "5" }], OUTSIDER)).status).toBe(404);
    expect((await read()).version.id).toBe(after.version.id);
  });

  it("changes prices only up to where the next version begins", async () => {
    const made = await console_("POST", `/v1/merchants/${M}/price-lists`, { name: "Season", currency: "EUR", prices_include_tax: true });
    const L = `/v1/price-lists/${made.body.id}`;
    const later = await console_("POST", `${L}/versions`, { valid_from: "2090-01-01T00:00:00Z", prices: [{ variant_id: VA, amount_minor: "3000" }] });
    expect((await console_("POST", `/v1/price-list-versions/${later.body.id}/publish`, {})).status).toBe(200);
    const first = await console_("POST", `${L}/changes`, { base_version_id: null, changes: [{ variant_id: VA, amount_minor: "10" }] });
    expect(first.body).toMatchObject({ status: "published", valid_until: "2090-01-01T00:00:00.000Z" });
    const second = await console_("POST", `${L}/changes`, { base_version_id: first.body.id, changes: [{ variant_id: VA, amount_minor: "11" }] });
    expect(second.body).toMatchObject({ status: "published", valid_until: "2090-01-01T00:00:00.000Z" });
    expect((await console_("GET", `${L}/prices`)).body).toMatchObject({ version: { id: second.body.id }, upcoming: { id: later.body.id } });
  });

  it("refuses a price for a variant the merchant's catalog does not have", async () => {
    const r = await console_("POST", `/v1/price-lists/${list}/versions`, { valid_from: "2030-01-01T00:00:00Z", prices: [{ variant_id: uuidv7(), amount_minor: "1" }] });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe("unknown_variant");
  });

  it("sets up tax, shipping and promotions", async () => {
    const region = await console_("POST", `/v1/merchants/${M}/tax-regions`, { country: "US", rounding_level: "line" });
    expect(region.status, JSON.stringify(region.body)).toBe(201);
    const tv = await console_("POST", `/v1/tax-regions/${region.body.id}/versions`, {
      valid_from: "2026-01-01T00:00:00Z",
      source_note: "synthetic test rates",
      rates: [{ tax_class: "standard", rate: "0.1", applies_to_shipping: true }],
    });
    expect(tv.status, JSON.stringify(tv.body)).toBe(201);
    expect((await console_("POST", `/v1/tax-rule-versions/${tv.body.id}/publish`, {})).status).toBe(200);

    const zone = await console_("POST", `/v1/merchants/${M}/shipping-zones`, { name: "Domestic", countries: ["US"] });
    expect(zone.status, JSON.stringify(zone.body)).toBe(201);
    const r = await console_("POST", `/v1/shipping-zones/${zone.body.id}/rates`, { name: "Ground", currency: "USD", amount_minor: "500", free_over_minor: "100000" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    rate = r.body.id;

    const auto = await console_("POST", `/v1/merchants/${M}/promotions`, { name: "Ten off", stacking_class: "stackable", priority: 10 });
    expect(auto.status, JSON.stringify(auto.body)).toBe(201);
    promoAuto = auto.body.id;
    const av = await console_("POST", `/v1/promotions/${promoAuto}/versions`, { valid_from: "2026-01-01T00:00:00Z", kind: "percent_off", scope: "order", percent: "0.1" });
    expect(av.status, JSON.stringify(av.body)).toBe(201);
    expect((await console_("POST", `/v1/promotion-versions/${av.body.id}/publish`, {})).status).toBe(200);

    const coded = await console_("POST", `/v1/merchants/${M}/promotions`, { name: "Five dollars", stacking_class: "stackable", priority: 5 });
    promoCode = coded.body.id;
    const cv = await console_("POST", `/v1/promotions/${promoCode}/versions`, { valid_from: "2026-01-01T00:00:00Z", kind: "amount_off", scope: "order", amount_minor: "500", currency: "USD" });
    expect(cv.status, JSON.stringify(cv.body)).toBe(201);
    expect((await console_("POST", `/v1/promotion-versions/${cv.body.id}/publish`, {})).status).toBe(200);
    expect((await console_("POST", `/v1/promotions/${promoCode}/codes`, { code: "SAVE5", single_use: true })).status).toBe(201);
    expect((await console_("POST", `/v1/promotions/${promoCode}/codes`, { code: "save5" })).body.code).toBe("code_taken");
    // Codes are for merchandisers: the promotion itself shows any role whether it has codes.
    expect((await console_("GET", `/v1/promotions/${promoCode}`, undefined, VIEWER)).body).toMatchObject({ automatic: false });
    expect((await console_("GET", `/v1/promotions/${promoCode}`, undefined, VIEWER)).body.codes).toBeUndefined();
    expect((await console_("GET", `/v1/promotions/${promoCode}/codes`, undefined, VIEWER)).status).toBe(403);
    const codes = await console_("GET", `/v1/promotions/${promoCode}/codes`);
    expect(codes.body).toMatchObject({ codes: [expect.objectContaining({ code: "SAVE5", single_use: true })], next_after: null });
    // The list says who gets each and what it gives now; one that has not begun gives nothing yet.
    const later = await console_("POST", `/v1/merchants/${M}/promotions`, { name: "Someday", stacking_class: "exclusive" });
    const lv = await console_("POST", `/v1/promotions/${later.body.id}/versions`, { valid_from: "2090-01-01T00:00:00Z", kind: "free_shipping", scope: "shipping" });
    expect((await console_("POST", `/v1/promotion-versions/${lv.body.id}/publish`, {})).status).toBe(200);
    const all = (await console_("GET", `/v1/merchants/${M}/promotions`, undefined, VIEWER)).body.items;
    expect(all.map((p: { name: string; automatic: boolean; in_force: object | null }) => [p.name, p.automatic, p.in_force === null])).toEqual([["Ten off", true, false], ["Five dollars", false, false], ["Someday", true, true]]);
    expect(all[0].in_force).toMatchObject({ id: av.body.id, kind: "percent_off", percent: "0.1", valid_until: null });
  });
});

const cart = (extra: object = {}) => ({
  merchant_id: M,
  currency: "USD",
  customer_id: CUSTOMER,
  lines: [
    { line_id: "a", variant_id: VA, quantity: 2 },
    { line_id: "b", variant_id: VB, quantity: 1 },
  ],
  ship_to: { country: "US" },
  shipping_rate_id: rate,
  ...extra,
});

describe("quotes", () => {
  it("prices a display quote from the rules in force, without storing it", async () => {
    const before = (await admin.query(`SELECT count(*)::int AS n FROM quotes`)).rows[0].n;
    const q = await call("POST", "/v1/storefront/quotes", shop(), cart({ codes: ["save5"] }));
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(q.body.binding).toBe(false);
    expect(q.body.subtotal_minor).toBe("5500");
    expect(q.body.applied.map((a: { promotion_id: string }) => a.promotion_id).sort()).toEqual([promoAuto, promoCode].sort());
    const sum = BigInt(q.body.subtotal_minor) + BigInt(q.body.discount_minor) + BigInt(q.body.shipping_minor) + BigInt(q.body.tax_minor);
    expect(BigInt(q.body.total_minor)).toBe(sum);
    expect(BigInt(q.body.tax_minor)).toBeGreaterThan(0n);
    expect((await admin.query(`SELECT count(*)::int AS n FROM quotes`)).rows[0].n).toBe(before);
  });

  it("reports codes it cannot use, without saying why, and refuses carts it cannot price", async () => {
    const q = await call("POST", "/v1/storefront/quotes", shop(), cart({ codes: ["NOPE"] }));
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(q.body.not_applied).toContainEqual({ promotion_id: null, code: "nope", reason: "code_invalid" });
    expect(JSON.stringify(q.body.explanation)).not.toContain("code_unknown");
    expect(q.body.quote_hash).toBeUndefined();
    const r = await call("POST", "/v1/storefront/quotes", shop(), cart({ lines: [{ line_id: "x", variant_id: uuidv7(), quantity: 1 }] }));
    expect(r.status).toBe(422);
    expect(r.body.code).toBe("variant_unavailable");
  });

  it("stores a binding quote that re-prices to the same hash, and detects tampering", async () => {
    const q = await internal("POST", "/internal/v1/quotes", cart({ checkout_id: uuidv7() }));
    expect(q.status, JSON.stringify(q.body)).toBe(201);
    const v = await internal("GET", `/internal/v1/quotes/${q.body.id}/verify`);
    expect(v.body).toMatchObject({ verified: true, stored_hash: q.body.quote_hash });
    expect((await internal("GET", `/internal/v1/quotes/${q.body.id}`)).body.total_minor).toBe(q.body.total_minor);
    // Another tenant sees nothing.
    expect((await internal("GET", `/internal/v1/quotes/${q.body.id}`, undefined, T2)).status).toBe(404);
    await admin.query(`UPDATE quotes SET quote_hash = sha256('x') WHERE tenant_id = $1 AND id = $2`, [T, q.body.id]);
    expect((await internal("GET", `/internal/v1/quotes/${q.body.id}/verify`)).body).toMatchObject({ verified: false, reason: "hash_mismatch" });
  });
});

let giftCode: string;
let giftID: string;

describe("gift cards", () => {
  it("needs an Idempotency-Key and an admin, shows the code once, replays without it", async () => {
    const body = { currency: "USD", amount_minor: "3000" };
    expect((await console_("POST", `/v1/merchants/${M}/gift-cards`, body, ADMIN)).status).toBe(428);
    expect((await console_("POST", `/v1/merchants/${M}/gift-cards`, body, MERCH, { "idempotency-key": "gift-0001" })).status).toBe(403);
    const r = await console_("POST", `/v1/merchants/${M}/gift-cards`, body, ADMIN, { "idempotency-key": "gift-0002" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.code).toMatch(/^[2-9A-Z]{4}(-[2-9A-Z]{4}){3}$/);
    giftCode = r.body.code;
    giftID = r.body.id;
    const again = await console_("POST", `/v1/merchants/${M}/gift-cards`, body, ADMIN, { "idempotency-key": "gift-0002" });
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.body).toMatchObject({ id: giftID, code: null });
    const other = await console_("POST", `/v1/merchants/${M}/gift-cards`, { ...body, amount_minor: "1" }, ADMIN, { "idempotency-key": "gift-0002" });
    expect(other.body.code).toBe("idempotency_key_reused");
    const stored = await admin.query(`SELECT code_key_ref, code_last4 FROM stored_value_accounts WHERE id = $1`, [giftID]);
    expect(stored.rows[0].code_key_ref).toBe("k2");
    expect(stored.rows[0].code_last4).toBe(giftCode.slice(-4));
    expect((await console_("GET", `/v1/stored-value/${giftID}`, undefined, ADMIN)).body.balance_minor).toBe("3000");
    expect((await console_("GET", `/v1/stored-value/${giftID}`, undefined, MERCH)).status).toBe(403);
  });
});

describe("holds", () => {
  it("reserves, redeems once, and refuses to release a redeemed checkout", async () => {
    const checkout = uuidv7();
    const q = await internal("POST", "/internal/v1/quotes", cart({ checkout_id: checkout, codes: ["SAVE5"] }));
    expect(q.status, JSON.stringify(q.body)).toBe(201);
    const code = giftCode.toLowerCase().replaceAll("-", " ");
    const over = await internal("POST", `/internal/v1/checkouts/${checkout}/reserve`, { quote_id: q.body.id, gift_cards: [{ code, amount_minor: "3001" }] });
    expect(over.status, JSON.stringify(over.body)).toBe(409);
    expect(over.body.code).toBe("insufficient_balance");
    const r = await internal("POST", `/internal/v1/checkouts/${checkout}/reserve`, { quote_id: q.body.id, gift_cards: [{ code, amount_minor: "1000" }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.redemptions).toHaveLength(2);
    expect(r.body.amount_due_minor).toBe((BigInt(q.body.total_minor) - 1000n).toString());
    // Reserving again changes nothing.
    const again = await internal("POST", `/internal/v1/checkouts/${checkout}/reserve`, { quote_id: q.body.id, gift_cards: [{ code, amount_minor: "1000" }] });
    expect(again.body.redemptions).toEqual(r.body.redemptions);
    // The single-use code is now held: another checkout's quote cannot use it, and checkout's
    // own (internal) quote says why.
    const other = await call("POST", "/v1/storefront/quotes", shop(), cart({ codes: ["SAVE5"] }));
    expect(other.body.not_applied).toContainEqual(expect.objectContaining({ reason: "code_invalid" }));
    const why = await internal("POST", "/internal/v1/quotes", cart({ checkout_id: uuidv7(), codes: ["SAVE5"] }));
    expect(why.body.not_applied).toContainEqual(expect.objectContaining({ reason: "code_used_up" }));

    const order = uuidv7();
    const d = await internal("POST", `/internal/v1/checkouts/${checkout}/redeem`, { order_id: order });
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(d.body.redemptions.every((x: { status: string }) => x.status === "redeemed")).toBe(true);
    expect((await internal("POST", `/internal/v1/checkouts/${checkout}/redeem`, { order_id: order })).status).toBe(200);
    expect((await internal("POST", `/internal/v1/checkouts/${checkout}/redeem`, { order_id: uuidv7() })).body.code).toBe("order_mismatch");
    expect((await internal("POST", `/internal/v1/checkouts/${checkout}/release`)).body.code).toBe("checkout_redeemed");
    expect((await console_("GET", `/v1/stored-value/${giftID}`, undefined, ADMIN)).body).toMatchObject({ balance_minor: "2000", reserved_minor: "0" });
    expect(await outbox("commerceos.pricing.discount_code.redeemed.v1")).toBe("2");
    expect(await outbox("commerceos.pricing.stored_value.redeemed.v1")).toBe("1");
    // A finished checkout reserves nothing more.
    const later = await internal("POST", "/internal/v1/quotes", cart({ checkout_id: checkout }));
    expect((await internal("POST", `/internal/v1/checkouts/${checkout}/reserve`, { quote_id: later.body.id })).body.code).toBe("checkout_redeemed");

    // Refunds go back onto the card, never more than the order took from it.
    const refund = (amount: string, id: string, o = order) => internal("POST", `/internal/v1/stored-value/${giftID}/refund-credit`, { amount_minor: amount, refund_id: id, order_id: o });
    expect((await refund("600", "re_g1")).body.balance_minor).toBe("2600");
    expect((await refund("600", "re_g1")).body.replayed).toBe(true);
    expect((await refund("401", "re_g2")).body.code).toBe("refund_exceeds_redeemed");
    expect((await refund("1", "re_g3", uuidv7())).body.code).toBe("refund_exceeds_redeemed");
    expect((await refund("400", "re_g2")).status).toBe(200);
    expect(await outbox("commerceos.pricing.stored_value.refunded.v1")).toBe("2");
  });

  it("gives a promotion back when the cart earns it again, and moves a gift-card hold to the newer quote", async () => {
    expect((await console_("POST", `/v1/promotions/${promoCode}/codes`, { code: "COMEBACK" })).status).toBe(201);
    const checkout = uuidv7();
    const code = giftCode;
    const reserve = (quoteID: string, amount?: string) =>
      internal("POST", `/internal/v1/checkouts/${checkout}/reserve`, { quote_id: quoteID, gift_cards: amount === undefined ? [] : [{ code, amount_minor: amount }] });
    const live = (b: { redemptions: Array<{ promotion_id: string; status: string }> }) =>
      b.redemptions.filter((x) => x.status === "reserved").map((x) => x.promotion_id).sort();

    const q1 = await internal("POST", "/internal/v1/quotes", cart({ checkout_id: checkout, codes: ["COMEBACK"] }));
    const r1 = await reserve(q1.body.id, "500");
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(live(r1.body)).toEqual([promoAuto, promoCode].sort());
    const q2 = await internal("POST", "/internal/v1/quotes", cart({ checkout_id: checkout }));
    const r2 = await reserve(q2.body.id, "700");
    expect(live(r2.body)).toEqual([promoAuto]);
    expect(r2.body.gift_cards).toEqual([
      expect.objectContaining({ quote_id: q1.body.id, amount_minor: "500", status: "released" }),
      expect.objectContaining({ quote_id: q2.body.id, amount_minor: "700", status: "reserved" }),
    ]);
    // Changing this quote's hold needs a new quote.
    expect((await reserve(q2.body.id, "800")).body.code).toBe("requote_to_change_gift_cards");
    const q3 = await internal("POST", "/internal/v1/quotes", cart({ checkout_id: checkout, codes: ["COMEBACK"] }));
    const r3 = await reserve(q3.body.id);
    expect(r3.status, JSON.stringify(r3.body)).toBe(200);
    expect(live(r3.body)).toEqual([promoAuto, promoCode].sort());
    expect((await console_("GET", `/v1/stored-value/${giftID}`, undefined, ADMIN)).body).toMatchObject({ reserved_minor: "0" });
    expect((await internal("POST", `/internal/v1/checkouts/${checkout}/release`)).status).toBe(200);
  });

  it("lets one of two racing checkouts take a single-use code", async () => {
    expect((await console_("POST", `/v1/promotions/${promoCode}/codes`, { code: "ONCE-ONLY", single_use: true })).status).toBe(201);
    const [a, b] = [uuidv7(), uuidv7()];
    const qa = await internal("POST", "/internal/v1/quotes", cart({ checkout_id: a, codes: ["ONCE-ONLY"] }));
    const qb = await internal("POST", "/internal/v1/quotes", cart({ checkout_id: b, codes: ["ONCE-ONLY"] }));
    const out = await Promise.all([
      internal("POST", `/internal/v1/checkouts/${a}/reserve`, { quote_id: qa.body.id }),
      internal("POST", `/internal/v1/checkouts/${b}/reserve`, { quote_id: qb.body.id }),
    ]);
    expect(out.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(out.find((r) => r.status === 409)?.body.code).toBe("code_unavailable");
    // Releasing the winner frees the code.
    const winner = out[0]?.status === 200 ? a : b;
    const rel = await internal("POST", `/internal/v1/checkouts/${winner}/release`);
    expect(rel.body.redemptions.every((x: { status: string }) => x.status === "released")).toBe(true);
    const freed = await call("POST", "/v1/storefront/quotes", shop(), cart({ codes: ["ONCE-ONLY"] }));
    expect(freed.body.not_applied).not.toContainEqual(expect.objectContaining({ code: "once-only" }));
  });

  it("refuses an expired quote and another checkout's quote", async () => {
    const checkout = uuidv7();
    const q = await internal("POST", "/internal/v1/quotes", cart({ checkout_id: checkout }));
    expect((await internal("POST", `/internal/v1/checkouts/${uuidv7()}/reserve`, { quote_id: q.body.id })).status).toBe(404);
    await admin.query(`UPDATE quotes SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE id = $1`, [q.body.id]);
    expect((await internal("POST", `/internal/v1/checkouts/${checkout}/reserve`, { quote_id: q.body.id })).body.code).toBe("quote_expired");
  });

  it("replays a reserve after its quote expires, without changing anything", async () => {
    const checkout = uuidv7();
    const q = await internal("POST", "/internal/v1/quotes", cart({ checkout_id: checkout }));
    const body = { quote_id: q.body.id, gift_cards: [{ code: giftCode, amount_minor: "100" }] };
    const first = await internal("POST", `/internal/v1/checkouts/${checkout}/reserve`, body);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await admin.query(`UPDATE quotes SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE id = $1`, [q.body.id]);
    const replay = await internal("POST", `/internal/v1/checkouts/${checkout}/reserve`, body);
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body.gift_cards).toEqual(first.body.gift_cards);
    expect((await internal("POST", `/internal/v1/checkouts/${checkout}/reserve`, { ...body, gift_cards: [] })).body.code).toBe("quote_expired");
    expect((await internal("POST", `/internal/v1/checkouts/${checkout}/release`)).status).toBe(200);
  });
});

describe("store credit", () => {
  it("issues refund credit once in the tenant, whichever customer a retry names", async () => {
    const body = { customer_id: CUSTOMER, currency: "USD", amount_minor: "700", source_kind: "refund", source_id: "re_sc_42" };
    const a = await internal("POST", `/internal/v1/merchants/${M}/store-credit`, body);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    const b = await internal("POST", `/internal/v1/merchants/${M}/store-credit`, body);
    expect(b.body).toMatchObject({ id: a.body.id, replayed: true, balance_minor: "700" });
    expect((await internal("POST", `/internal/v1/merchants/${M}/store-credit`, { ...body, amount_minor: "1" })).body.code).toBe("source_already_recorded");
    expect((await internal("POST", `/internal/v1/merchants/${M}/store-credit`, { ...body, customer_id: uuidv7() })).body.code).toBe("source_already_recorded");
    // A support case may credit several customers, once each.
    const support = { ...body, source_kind: "support", source_id: "case-42" };
    expect((await internal("POST", `/internal/v1/merchants/${M}/store-credit`, { ...support, customer_id: uuidv7() })).status).toBe(200);
    expect((await internal("POST", `/internal/v1/merchants/${M}/store-credit`, { ...support, customer_id: uuidv7() })).status).toBe(200);
    // Nothing was paid with store credit, so there is nothing to refund onto it.
    const r = await internal("POST", `/internal/v1/stored-value/${a.body.id}/refund-credit`, { amount_minor: "300", refund_id: "re_1", order_id: uuidv7() });
    expect(r.body.code).toBe("refund_exceeds_redeemed");
  });
});

describe("internal routes", () => {
  it("need the service token", async () => {
    expect((await call("POST", "/internal/v1/quotes", { "x-tenant-id": T, "x-caller-service": "checkout" }, cart())).status).toBe(401);
    expect((await call("POST", "/internal/v1/quotes", { ...svc(), authorization: `Bearer ${GATEWAY}` }, cart())).status).toBe(401);
  });
});

// WF-15

/** The write routes of a controller, as "POST v1/merchants/:m/price-lists". */
function writesOf(controller: { prototype: object }): string[] {
  const base = Reflect.getMetadata("path", controller) as string;
  return Object.getOwnPropertyNames(controller.prototype).flatMap((name) => {
    const handler = (controller.prototype as Record<string, unknown>)[name];
    const method = typeof handler === "function" ? (Reflect.getMetadata("method", handler) as RequestMethod | undefined) : undefined;
    return method === undefined || method === RequestMethod.GET ? [] : [`${RequestMethod[method]} ${base}/${Reflect.getMetadata("path", handler as object) as string}`];
  });
}

describe("every write is on record (WF-15)", () => {
  const FROM = { "x-client-ip": "203.0.113.9", "x-correlation-id": uuidv7() };
  const BOT = uuidv7(); // an API key
  const TYPED = "kingfisher"; // stands in every name, note and code a person types here
  const used = new Set<string>();

  /** Every audit entry of the tenant, oldest first. */
  async function entries() {
    const r = await admin.query<{ payload: Buffer }>(`SELECT payload FROM outbox_events WHERE tenant_id = $1 AND topic = 'platform.audit.v1' ORDER BY id`, [T]);
    return r.rows.map((x) => {
      const env = fromBinary(EnvelopeSchema, x.payload);
      const rec = fromBinary(AuditRecordedSchema, env.data);
      return { ...rec, merchant: env.merchantId, correlation: env.correlationId, details: JSON.parse(rec.detailsJson) as Record<string, unknown> };
    });
  }

  const send = (route: string, id: string, body: object | undefined, who: string, extra: Record<string, string> = {}, type = "user") => {
    const [method, path] = route.split(" ") as [Method, string];
    return call(method, `/${path.replace(/:\w+/, id)}`, { ...as(who), "x-principal-type": type, ...FROM, ...extra }, body);
  };

  /** Sends one write and expects its one entry, whose subject is what the answer (or the path) names. */
  async function write(route: string, id: string, body: object | undefined, action: string, details: object, o: { who?: string; type?: string; subject?: string; extra?: Record<string, string> } = {}): Promise<Res["body"]> {
    const before = (await entries()).length;
    const who = o.who ?? MERCH;
    const r = await send(route, id, body, who, o.extra, o.type);
    expect(r.status, `${route}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
    const made = (await entries()).slice(before);
    expect(made.map((e) => e.action)).toEqual([`pricing.${action}`]);
    expect(made[0]).toMatchObject({
      actorType: o.type ?? "user",
      actorId: who,
      subjectType: action.split(".")[0],
      subjectId: o.subject ?? r.body.id,
      merchant: M,
      clientIp: FROM["x-client-ip"],
      correlation: FROM["x-correlation-id"],
      details,
    });
    used.add(route);
    return r.body;
  }
  /** Nothing changes, so nothing is recorded. */
  async function silent(status: number, fn: () => Promise<Res>): Promise<void> {
    const before = (await entries()).length;
    const r = await fn();
    expect(r.status, JSON.stringify(r.body)).toBe(status);
    expect((await entries()).length).toBe(before);
  }

  it("each once, naming who, what and from where, and nothing anybody typed", async () => {
    const start = (await entries()).length;
    await admin.query(
      `INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id, source_version, source_event_id) VALUES ($1, $2, 'api_key', $3, 'merchandiser', $4, 1, $5)`,
      [T, uuidv7(), BOT, M, uuidv7()],
    );
    const many = Array.from({ length: 120 }, () => uuidv7());
    await admin.query(
      `INSERT INTO catalog_variants (tenant_id, id, product_id, merchant_id, sku, tax_class, status) SELECT $1, v, $2, $3, 'MANY-' || v, 'standard', 'active' FROM unnest($4::uuid[]) AS v`,
      [T, PRODUCT, M, many],
    );
    const TOP = "9".repeat(18);

    // Price lists.
    const key = { "idempotency-key": uuidv7() };
    const newList = { name: `${TYPED} list`, currency: "GBP", prices_include_tax: true, priority: 3 };
    const l = await write("POST v1/merchants/:m/price-lists", M, newList, "price_list.created", { currency: "GBP", prices_include_tax: true, priority: 3 }, { extra: key });
    await silent(201, () => send("POST v1/merchants/:m/price-lists", M, newList, MERCH, key)); // a replay
    await silent(403, () => send("POST v1/merchants/:m/price-lists", M, { ...newList, name: "x" }, VIEWER));
    await silent(409, () => send("POST v1/merchants/:m/price-lists", M, newList, MERCH)); // the name is taken
    const v = await write(
      "POST v1/price-lists/:id/versions",
      l.id,
      { valid_from: "2026-01-01T00:00:00Z", prices: many.map((variant_id) => ({ variant_id, amount_minor: TOP })) },
      "price_list_version.created",
      { price_list_id: l.id, currency: "GBP", price_count: 120, variant_ids: many.slice(0, 100), valid_from: "2026-01-01T00:00:00.000Z", valid_until: null },
    );
    const prices = { prices: [{ variant_id: VA, amount_minor: "100" }, ...many.slice(1).map((variant_id) => ({ variant_id, amount_minor: TOP }))] };
    await write("PUT v1/price-list-versions/:id/prices", v.id, prices, "price_list_version.prices_set", { price_count: 120, previous_price_count: 120, changed_count: 2, variant_ids: [VA, many[0]] });
    await silent(200, () => send("PUT v1/price-list-versions/:id/prices", v.id, prices, MERCH)); // the same prices again
    await write("POST v1/price-list-versions/:id/publish", v.id, {}, "price_list_version.published", { price_list_id: l.id, price_count: 120, superseded_version_id: null });
    await silent(409, () => send("POST v1/price-list-versions/:id/publish", v.id, {}, MERCH));
    const changes = [{ variant_id: VA, amount_minor: "90" }, { variant_id: VB, amount_minor: "50" }, ...many.slice(1).map((variant_id) => ({ variant_id, amount_minor: `${TOP.slice(1)}8` }))];
    const changed = await write("POST v1/price-lists/:id/changes", l.id, { base_version_id: v.id, changes }, "price_list.prices_changed", { superseded_version_id: v.id, currency: "GBP", changed_count: 121, compare_at_changed_count: 0 }, { subject: l.id, who: BOT, type: "api_key" });
    const said = (await entries()).at(-1)?.details as { version_id: string; changes: object[] };
    expect(said.version_id).toBe(changed.id);
    expect(said.changes).toHaveLength(100);
    expect(said.changes.slice(0, 3)).toEqual([
      { variant_id: VA, amount_minor: "90", previous_minor: "100" },
      { variant_id: VB, amount_minor: "50", previous_minor: null },
      { variant_id: many[1], amount_minor: `${TOP.slice(1)}8`, previous_minor: TOP },
    ]);
    await silent(409, () => send("POST v1/price-lists/:id/changes", l.id, { base_version_id: v.id, changes }, MERCH));
    const struck = { base_version_id: changed.id, changes: [{ variant_id: VA, amount_minor: "90", compare_at_minor: "120" }] };
    await write("POST v1/price-lists/:id/changes", l.id, struck, "price_list.prices_changed", { changed_count: 1, compare_at_changed_count: 1 }, { subject: l.id });

    // Tax.
    const region = await write("POST v1/merchants/:m/tax-regions", M, { country: "GB", rounding_level: "line" }, "tax_region.created", { country: "GB", subdivision: "", rounding_level: "line", rounding_mode: "half_up" });
    const rounding = { rounding_level: "order", rounding_mode: "half_up" };
    await write("PATCH v1/tax-regions/:id", region.id, rounding, "tax_region.rounding_changed", { ...rounding, previous_rounding_level: "line", previous_rounding_mode: "half_up" });
    await silent(200, () => send("PATCH v1/tax-regions/:id", region.id, rounding, MERCH));
    const rates = [{ tax_class: "standard", rate: "0.2" }];
    const tv = await write("POST v1/tax-regions/:id/versions", region.id, { source_note: `${TYPED} told me`, rates }, "tax_rule_version.created", { tax_region_id: region.id, rates });
    await write("POST v1/tax-rule-versions/:id/publish", tv.id, {}, "tax_rule_version.published", { tax_region_id: region.id, superseded_version_id: null, rates });

    // Shipping.
    const zone = await write("POST v1/merchants/:m/shipping-zones", M, { name: `${TYPED} zone`, countries: ["GB", "IE"] }, "shipping_zone.created", { countries: ["GB", "IE"] });
    const sr = await write("POST v1/shipping-zones/:id/rates", zone.id, { name: `${TYPED} post`, currency: "GBP", amount_minor: "350" }, "shipping_rate.created", { zone_id: zone.id, currency: "GBP", amount_minor: "350" });
    await write("POST v1/shipping-rates/:id/retire", sr.id, undefined, "shipping_rate.retired", { zone_id: zone.id, amount_minor: "350" });
    await silent(200, () => send("POST v1/shipping-rates/:id/retire", sr.id, undefined, MERCH));

    // Promotions.
    const promo = await write("POST v1/merchants/:m/promotions", M, { name: `${TYPED} sale`, stacking_class: "exclusive", total_usage_limit: 5 }, "promotion.created", { stacking_class: "exclusive", priority: 0, total_usage_limit: 5, per_customer_limit: null });
    const offer = { kind: "percent_off", scope: "order", percent: "0.25" };
    const pv = await write("POST v1/promotions/:id/versions", promo.id, { ...offer, conditions: { eligibility: { signed_in: true } } }, "promotion_version.created", { promotion_id: promo.id, ...offer, conditions: ["eligibility"] });
    await write("POST v1/promotion-versions/:id/publish", pv.id, {}, "promotion_version.published", { promotion_id: promo.id, ...offer, superseded_version_id: null });
    const code = await write("POST v1/promotions/:id/codes", promo.id, { code: `${TYPED}-10`, single_use: true }, "promotion_code.created", { promotion_id: promo.id, single_use: true });
    await silent(409, () => send("POST v1/promotions/:id/codes", promo.id, { code: `${TYPED}-10` }, MERCH));
    const off = await write("POST v1/promotion-codes/:id/disable", code.id, undefined, "promotion_code.disabled", { promotion_id: promo.id, single_use: true });
    expect(off).toEqual({ id: code.id, code: `${TYPED}-10`, single_use: true, status: "disabled", promotion_id: promo.id });
    await silent(200, () => send("POST v1/promotion-codes/:id/disable", code.id, undefined, MERCH));
    await write("POST v1/promotion-versions/:id/retire", pv.id, undefined, "promotion_version.retired", { promotion_id: promo.id });
    await silent(409, () => send("POST v1/promotion-versions/:id/retire", pv.id, undefined, MERCH));

    // Gift cards.
    const gift = { "idempotency-key": uuidv7() };
    const card = await write("POST v1/merchants/:m/gift-cards", M, { currency: "GBP", amount_minor: "2500" }, "gift_card.issued", { amount_minor: "2500", currency: "GBP", expires_at: null }, { who: ADMIN, extra: gift });
    await silent(201, () => send("POST v1/merchants/:m/gift-cards", M, { currency: "GBP", amount_minor: "2500" }, ADMIN, gift));

    const all = (await entries()).slice(start);
    expect(JSON.stringify(all.map((e) => ({ ...e, $unknown: undefined }))).toLowerCase()).not.toContain(TYPED);
    const last = all.at(-1)?.detailsJson ?? "";
    expect(card.code).toBeTruthy();
    expect(last).not.toContain(card.code);
    expect(Object.keys(JSON.parse(last) as object).sort()).toEqual(["amount_minor", "currency", "expires_at"]); // nor its last four
    // A write route added without a line above fails here.
    expect([...used].sort()).toEqual([PriceListController, TaxController, ShippingController, PromotionController, StoredValueController].flatMap(writesOf).sort());
  });

  it("not what other services ask for a shopper", async () => {
    await silent(200, () => internal("POST", `/internal/v1/merchants/${M}/store-credit`, { customer_id: CUSTOMER, currency: "GBP", amount_minor: "5", source_kind: "support", source_id: "audit-1" }));
    const checkout = uuidv7();
    let quote = "";
    await silent(201, async () => {
      const q = await internal("POST", "/internal/v1/quotes", cart({ checkout_id: checkout }));
      quote = q.body.id;
      return q;
    });
    await silent(200, () => internal("POST", `/internal/v1/checkouts/${checkout}/reserve`, { quote_id: quote }));
    await silent(200, () => internal("POST", `/internal/v1/checkouts/${checkout}/release`));
  });

  it("believes an address only from the gateway", async () => {
    const open = await buildApi({ pool, cfg: { ...cfg, gatewayToken: "" }, log, ready: async () => undefined });
    try {
      const r = await open.inject({ method: "POST", url: `/v1/merchants/${M}/shipping-zones`, headers: { ...as(MERCH), ...FROM }, payload: { name: "Direct", countries: ["FR"] } });
      expect(r.statusCode).toBe(201);
      expect((await entries()).at(-1)).toMatchObject({ action: "pricing.shipping_zone.created", clientIp: "" });
    } finally {
      await open.close();
    }
  });

  it("does nothing it cannot record", async () => {
    const promo = await send("POST v1/merchants/:m/promotions", M, { name: "Unrecorded", stacking_class: "exclusive" }, MERCH);
    const draft = await send("POST v1/promotions/:id/versions", promo.body.id, { kind: "free_shipping", scope: "shipping" }, MERCH);
    const accounts = async () => (await admin.query(`SELECT count(*)::int AS n FROM stored_value_accounts`)).rows[0].n as number;
    const before = await accounts();
    await admin.query(`CREATE FUNCTION refuse_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no audit'; END $$`);
    await admin.query(`CREATE TRIGGER refuse_audit BEFORE INSERT ON outbox_events FOR EACH ROW WHEN (NEW.topic = 'platform.audit.v1') EXECUTE FUNCTION refuse_audit()`);
    try {
      expect((await send("POST v1/merchants/:m/price-lists", M, { name: "Unrecorded", currency: "GBP", prices_include_tax: false }, MERCH)).status).toBe(500);
      expect((await send("POST v1/promotion-versions/:id/publish", draft.body.id, {}, MERCH)).status).toBe(500);
      expect((await send("POST v1/merchants/:m/gift-cards", M, { currency: "GBP", amount_minor: "1" }, ADMIN, { "idempotency-key": uuidv7() })).status).toBe(500);
    } finally {
      await admin.query(`DROP FUNCTION refuse_audit() CASCADE`);
    }
    expect((await admin.query(`SELECT 1 FROM price_lists WHERE name = 'Unrecorded'`)).rowCount).toBe(0);
    expect((await admin.query(`SELECT status FROM promotion_versions WHERE id = $1`, [draft.body.id])).rows).toEqual([{ status: "draft" }]);
    expect(await accounts()).toBe(before);
  });
});
