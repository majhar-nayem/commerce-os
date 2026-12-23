// Package replica keeps the inventory service's catalog replica (db/inventory/0002_runtime.sql) from
// catalog.products.v1: which variants exist, for which merchant, and whether they are on sale. Every
// catalog event carries the whole product at one version, so applying one is "keep the highest
// version": replays and reorderings change nothing, and no inbox is needed. A record that can never
// apply is logged and skipped [OPEN: dead-letter topic]; anything else is retried with backoff, holding
// the partition, because a later version of the same product must not overtake it.
package replica

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/twmb/franz-go/pkg/kgo"
	"google.golang.org/protobuf/proto"

	catalogv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/catalog/v1"
	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/store"
)

// Topic and consumer group.
const (
	Topic = "catalog.products.v1"
	Group = "inventory.catalog-replica"
)

// Every one of these carries `Product product = 1`, so one message type decodes them all.
var types = []string{
	"commerceos.catalog.product.updated.v1",
	"commerceos.catalog.product.published.v1",
	"commerceos.catalog.product.archived.v1",
	"commerceos.catalog.variant.created.v1",
	"commerceos.catalog.variant.archived.v1",
}

var productStatus = map[catalogv1.ProductStatus]string{
	catalogv1.ProductStatus_PRODUCT_STATUS_DRAFT:     "draft",
	catalogv1.ProductStatus_PRODUCT_STATUS_SCHEDULED: "scheduled",
	catalogv1.ProductStatus_PRODUCT_STATUS_PUBLISHED: "published",
	catalogv1.ProductStatus_PRODUCT_STATUS_ARCHIVED:  "archived",
}

var variantStatus = map[catalogv1.VariantStatus]string{
	catalogv1.VariantStatus_VARIANT_STATUS_ACTIVE:   "active",
	catalogv1.VariantStatus_VARIANT_STATUS_ARCHIVED: "archived",
}

// ErrMalformed marks an event that can never apply.
var ErrMalformed = errors.New("malformed catalog event")

// Snapshot is the part of a product the replica keeps.
type Snapshot struct {
	EventID    string
	TenantID   string
	ProductID  string
	MerchantID string
	Status     string
	Version    int64
	Variants   []Variant
}

// Variant is one variant of a snapshot.
type Variant struct {
	ID, SKU, Status string
}

// Decode reads a record; ok is false for an event type the replica does not need.
func Decode(value []byte) (s Snapshot, ok bool, err error) {
	var env eventsv1.Envelope
	if err := proto.Unmarshal(value, &env); err != nil {
		return s, false, fmt.Errorf("%w: envelope: %v", ErrMalformed, err)
	}
	if !slices.Contains(types, env.GetType()) {
		return s, false, nil
	}
	if env.GetSource() != "catalog" {
		return s, false, fmt.Errorf("%w: %s from source %q", ErrMalformed, env.GetType(), env.GetSource())
	}
	// ProductUpdated, ProductPublished and ProductArchived are field-for-field the same message, and
	// VariantCreated/VariantArchived add a field this ignores: field 1 is the product in all of them.
	var ev catalogv1.ProductUpdated
	if err := (proto.UnmarshalOptions{DiscardUnknown: true}).Unmarshal(env.GetData(), &ev); err != nil {
		return s, false, fmt.Errorf("%w: payload: %v", ErrMalformed, err)
	}
	p := ev.GetProduct()
	bad := func(why string) error { return fmt.Errorf("%w: %s (event %s)", ErrMalformed, why, env.GetId()) }
	if p == nil {
		return s, false, bad("no product")
	}
	tenant, terr := uuid.Parse(env.GetTenantId())
	product, perr := uuid.Parse(p.GetProductId())
	merchant, merr := uuid.Parse(p.GetMerchantId())
	envMerchant, eerr := uuid.Parse(env.GetMerchantId())
	status, sok := productStatus[p.GetStatus()]
	switch {
	case terr != nil || perr != nil || merr != nil || eerr != nil:
		return s, false, bad("ids are not UUIDs")
	case merchant != envMerchant:
		return s, false, bad("the product's merchant is not the envelope's")
	case p.GetVersion() < 1:
		return s, false, bad("version below 1")
	case !sok:
		return s, false, bad("unknown product status")
	}
	s = Snapshot{EventID: env.GetId(), TenantID: tenant.String(), ProductID: product.String(),
		MerchantID: merchant.String(), Status: status, Version: p.GetVersion()}
	seen := map[string]bool{}
	for _, v := range p.GetVariants() {
		id, err := uuid.Parse(v.GetVariantId())
		vs, vok := variantStatus[v.GetStatus()]
		switch {
		case err != nil:
			return Snapshot{}, false, bad("a variant id is not a UUID")
		case !vok:
			return Snapshot{}, false, bad("unknown variant status")
		case v.GetSku() == "" || len(v.GetSku()) > 200:
			return Snapshot{}, false, bad("a variant has no SKU")
		case seen[id.String()]:
			return Snapshot{}, false, bad("a variant appears twice")
		}
		seen[id.String()] = true
		s.Variants = append(s.Variants, Variant{ID: id.String(), SKU: v.GetSku(), Status: vs})
	}
	return s, true, nil
}

// Result says what Apply did with a snapshot.
type Result struct {
	Applied bool
	// MerchantConflict: the replica holds this product for another merchant, so it was left alone.
	MerchantConflict bool
	// VariantConflicts counts variants the replica holds under another product (catalog never moves
	// one, INV-CAT-4); they were left alone.
	VariantConflicts int
}

// Apply writes a snapshot if it is newer than what the replica holds. Conflicts are reported in the
// result for the caller to log: they never change the replica.
func Apply(ctx context.Context, st *store.Store, s Snapshot) (Result, error) {
	var res Result
	err := st.InTenant(ctx, s.TenantID, func(tx store.Tx) error {
		res = Result{} // InTenant does not retry, but keep the result honest if it ever does
		tag, err := tx.Exec(ctx, `
			INSERT INTO catalog_products (tenant_id, id, merchant_id, status, version) VALUES ($1, $2, $3, $4, $5)
			ON CONFLICT (tenant_id, id) DO UPDATE SET status = EXCLUDED.status, version = EXCLUDED.version, updated_at = now()
			 WHERE catalog_products.version < EXCLUDED.version AND catalog_products.merchant_id = EXCLUDED.merchant_id`,
			s.TenantID, s.ProductID, s.MerchantID, s.Status, s.Version)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 { // stale, a replay, or a product the replica holds for another merchant
			var stored string
			err := tx.QueryRow(ctx, `SELECT merchant_id::text FROM catalog_products WHERE tenant_id = $1 AND id = $2::uuid`,
				tx.TenantID, s.ProductID).Scan(&stored)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil // nothing to compare with: not applied, no conflict
			}
			res.MerchantConflict = err == nil && stored != s.MerchantID
			return err
		}
		res.Applied = true
		ids := make([]string, 0, len(s.Variants))
		b := &pgx.Batch{}
		for _, v := range s.Variants {
			ids = append(ids, v.ID)
			b.Queue(`
				INSERT INTO catalog_variants (tenant_id, id, product_id, merchant_id, sku, status) VALUES ($1, $2, $3, $4, $5, $6)
				ON CONFLICT (tenant_id, id) DO UPDATE SET sku = EXCLUDED.sku, status = EXCLUDED.status
				 WHERE catalog_variants.product_id = EXCLUDED.product_id`,
				s.TenantID, v.ID, s.ProductID, s.MerchantID, v.SKU, v.Status)
		}
		// A variant that is no longer in the snapshot is no longer on sale.
		b.Queue(`UPDATE catalog_variants SET status = 'archived'
			 WHERE tenant_id = $1 AND product_id = $2 AND status = 'active' AND NOT (id = ANY($3::uuid[]))`,
			s.TenantID, s.ProductID, ids)
		br := tx.SendBatch(ctx, b)
		for range s.Variants {
			tag, err := br.Exec()
			if err != nil {
				_ = br.Close()
				return err
			}
			if tag.RowsAffected() == 0 {
				res.VariantConflicts++
			}
		}
		if _, err := br.Exec(); err != nil {
			_ = br.Close()
			return err
		}
		return br.Close()
	})
	return res, err
}

// Client is the part of the Kafka client the consumer uses.
type Client interface {
	PollFetches(ctx context.Context) kgo.Fetches
	CommitRecords(ctx context.Context, rs ...*kgo.Record) error
}

// Consumer drives the loop.
type Consumer struct {
	Client Client
	Store  *store.Store
	Log    *slog.Logger
}

// Run consumes until ctx ends. A record is committed once it is applied or skipped for good.
func (c *Consumer) Run(ctx context.Context) {
	for ctx.Err() == nil {
		fetches := c.Client.PollFetches(ctx)
		if ctx.Err() != nil {
			return
		}
		fetches.EachError(func(topic string, p int32, err error) {
			c.Log.Warn("fetch error", "topic", topic, "partition", p, "error", err)
		})
		fetches.EachRecord(func(r *kgo.Record) {
			if ctx.Err() != nil {
				return
			}
			c.handle(ctx, r)
			if ctx.Err() != nil {
				return // not processed: not committed, redelivered after restart
			}
			if err := c.Client.CommitRecords(ctx, r); err != nil {
				c.Log.Warn("offset commit failed; the record may be redelivered", "error", err)
			}
		})
	}
}

func (c *Consumer) handle(ctx context.Context, r *kgo.Record) {
	s, ok, err := Decode(r.Value)
	if err != nil {
		c.Log.Error("skipping malformed catalog event", "partition", r.Partition, "offset", r.Offset, "error", err)
		return
	}
	if !ok {
		return
	}
	for backoff := 200 * time.Millisecond; ; backoff = min(backoff*2, 30*time.Second) {
		res, err := Apply(ctx, c.Store, s)
		if err == nil {
			if res.MerchantConflict {
				c.Log.Error("catalog event names a product the replica holds for another merchant; it was left alone",
					"event_id", s.EventID, "product_id", s.ProductID)
			}
			if res.VariantConflicts > 0 {
				c.Log.Error("catalog event names variants the replica holds under another product; they were left alone",
					"event_id", s.EventID, "product_id", s.ProductID, "variants", res.VariantConflicts)
			}
			return
		}
		if ctx.Err() != nil {
			return
		}
		// Data errors (class 22) and integrity refusals (class 23) will not pass on a retry.
		if st := store.SQLState(err); strings.HasPrefix(st, "22") || strings.HasPrefix(st, "23") {
			c.Log.Error("skipping catalog event the replica refused", "event_id", s.EventID, "sqlstate", st)
			return
		}
		c.Log.Warn("applying a catalog event failed; retrying", "event_id", s.EventID, "error", err, "backoff", backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
	}
}
