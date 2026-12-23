// The catalog replica (0002): which variants are on sale, with their tax class and weight, from
// catalog.products.v1. Every catalog event carries the whole product at one version, so applying
// one is "keep the highest version": replays and reorderings change nothing, and no inbox is needed.
// A record that can never apply (malformed, or a variant that moved product) is logged and
// skipped; anything else is retried with backoff, holding the partition, because a later version of
// the same product must not overtake it.
import { fromBinary } from "@bufbuild/protobuf";
import { ProductStatus, ProductUpdatedSchema, VariantStatus, type Product } from "@commerceos/contracts/catalog/v1/events";
import { EnvelopeSchema, type Envelope } from "@commerceos/contracts/events/v1/envelope";
import { inTenant, sleep, sqlState, type Pool } from "@commerceos/runtime";
import type { Logger } from "pino";
import { UUID_RE } from "./model.js";

export const CATALOG_TOPIC = "catalog.products.v1";
export const REPLICA_GROUP = "pricing-catalog-replica";

// Every one of these carries `Product product = 1`, so one schema decodes them all.
const TYPES = new Set([
  "commerceos.catalog.product.updated.v1",
  "commerceos.catalog.product.published.v1",
  "commerceos.catalog.product.archived.v1",
  "commerceos.catalog.variant.created.v1",
  "commerceos.catalog.variant.archived.v1",
]);

const PRODUCT_STATUS: Partial<Record<ProductStatus, string>> = {
  [ProductStatus.DRAFT]: "draft",
  [ProductStatus.SCHEDULED]: "scheduled",
  [ProductStatus.PUBLISHED]: "published",
  [ProductStatus.ARCHIVED]: "archived",
};
const VARIANT_STATUS: Partial<Record<VariantStatus, string>> = {
  [VariantStatus.ACTIVE]: "active",
  [VariantStatus.ARCHIVED]: "archived",
};

export class Poison extends Error {}

export interface Snapshot {
  tenantID: string;
  eventID: string;
  product: { id: string; merchant_id: string; status: string; version: bigint };
  variants: { id: string; sku: string; tax_class: string; weight_grams: number | null; status: string }[];
}

/** The product snapshot in a catalog event; null for an event type pricing does not need. */
export function decode(value: Uint8Array): Snapshot | null {
  let env: Envelope;
  let p: Product | undefined;
  try {
    env = fromBinary(EnvelopeSchema, value);
    if (!TYPES.has(env.type)) {
      return null;
    }
    p = fromBinary(ProductUpdatedSchema, env.data).product;
  } catch {
    throw new Poison("not a catalog product envelope");
  }
  const bad = (why: string) => new Poison(`${why} (event ${env.id})`);
  if (p === undefined) {
    throw bad("no product");
  }
  if (!UUID_RE.test(env.tenantId) || !UUID_RE.test(p.productId) || !UUID_RE.test(p.merchantId)) {
    throw bad("ids must be lowercase UUIDs");
  }
  if (env.merchantId !== "" && env.merchantId !== p.merchantId) {
    throw bad("the envelope and the product name different merchants");
  }
  const status = PRODUCT_STATUS[p.status];
  if (status === undefined || p.version < 1n) {
    throw bad("product status or version is missing");
  }
  const variants = p.variants.map((v) => {
    const vs = VARIANT_STATUS[v.status];
    if (!UUID_RE.test(v.variantId) || vs === undefined || !/^[a-z_]{2,40}$/.test(v.taxClass) || (v.weightGrams !== undefined && v.weightGrams < 0) || v.sku === "") {
      throw bad(`variant ${v.variantId} is malformed`);
    }
    return { id: v.variantId, sku: v.sku, tax_class: v.taxClass, weight_grams: v.weightGrams ?? null, status: vs };
  });
  return { tenantID: env.tenantId, eventID: env.id, product: { id: p.productId, merchant_id: p.merchantId, status, version: p.version }, variants };
}

/** Applies a snapshot unless a newer version is already here. */
export async function apply(pool: Pool, s: Snapshot): Promise<"applied" | "stale"> {
  return inTenant(pool, s.tenantID, async (tx) => {
    const res = await tx.query(
      `INSERT INTO catalog_products (tenant_id, id, merchant_id, status, version) VALUES (app_current_tenant(), $1, $2, $3, $4)
       ON CONFLICT (tenant_id, id) DO UPDATE SET status = EXCLUDED.status, version = EXCLUDED.version, updated_at = now()
        WHERE catalog_products.version < EXCLUDED.version`,
      [s.product.id, s.product.merchant_id, s.product.status, s.product.version],
    );
    if (res.rowCount === 0) {
      return "stale";
    }
    if (s.variants.length > 0) {
      await tx.query(
        `INSERT INTO catalog_variants (tenant_id, id, product_id, merchant_id, sku, tax_class, weight_grams, status)
         SELECT app_current_tenant(), v, $1::uuid, $2::uuid, k, c, w, st FROM unnest($3::uuid[], $4::text[], $5::text[], $6::int[], $7::text[]) AS x (v, k, c, w, st)
         ON CONFLICT (tenant_id, id) DO UPDATE SET sku = EXCLUDED.sku, tax_class = EXCLUDED.tax_class, weight_grams = EXCLUDED.weight_grams,
                                                  status = EXCLUDED.status, product_id = EXCLUDED.product_id, merchant_id = EXCLUDED.merchant_id`,
        [
          s.product.id,
          s.product.merchant_id,
          s.variants.map((v) => v.id),
          s.variants.map((v) => v.sku),
          s.variants.map((v) => v.tax_class),
          s.variants.map((v) => v.weight_grams),
          s.variants.map((v) => v.status),
        ],
      );
    }
    // A snapshot is the product whole: a variant it no longer lists was removed upstream and must
    // stop being priceable here.
    await tx.query(`UPDATE catalog_variants SET status = 'archived' WHERE product_id = $1::uuid AND status <> 'archived' AND id <> ALL ($2::uuid[])`, [
      s.product.id,
      s.variants.map((v) => v.id),
    ]);
    return "applied";
  });
}

export function isPoison(err: unknown): boolean {
  // Class 22 (bad data) and 23 (a variant or product changing hands, which INV-CAT-4 forbids)
  // will fail the same way every time.
  const st = sqlState(err);
  return err instanceof Poison || st.startsWith("22") || st.startsWith("23");
}

export interface CatalogRecord {
  value: Buffer;
  topic: string;
  partition: number;
  offset: bigint;
}

/** Handles one record until applied, skipped, or the signal aborted (false). */
export async function handleCatalogRecord(pool: Pool, log: Logger, rec: CatalogRecord, signal: AbortSignal): Promise<boolean> {
  const where = { topic: rec.topic, partition: rec.partition, offset: rec.offset.toString() };
  for (let attempt = 1; !signal.aborted; attempt++) {
    try {
      const s = decode(rec.value);
      if (s !== null) {
        const out = await apply(pool, s);
        log.debug({ ...where, event_id: s.eventID, product_id: s.product.id, version: s.product.version.toString(), outcome: out }, "catalog replica");
      }
      return true;
    } catch (err) {
      if (isPoison(err)) {
        log.error({ ...where, err }, "skipping a catalog event that can never apply");
        return true;
      }
      const delay = Math.min(1_000 * 2 ** Math.min(attempt - 1, 6), 60_000);
      const fields = { ...where, err, attempt, retry_in_ms: delay };
      if (attempt >= 5) {
        log.error(fields, "catalog replica keeps failing; the partition is held");
      } else {
        log.warn(fields, "catalog replica failed; retrying");
      }
      await sleep(delay, signal);
    }
  }
  return false;
}
