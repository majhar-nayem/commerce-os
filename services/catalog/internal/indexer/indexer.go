// Package indexer projects the catalog's, pricing's and inventory's events into the OpenSearch product index
// (CAT-1: search is a projection, rebuilt from events, never the source of truth). Delivery is at least once and events
// may arrive late or twice; the index's per-source version makes both harmless (product_apply).
package indexer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/twmb/franz-go/pkg/kgo"
	"google.golang.org/protobuf/proto"

	catalogv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/catalog/v1"
	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/catalog"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/search"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/store"
)

// Index is the part of the search client the indexer writes through.
type Index interface {
	EnsureTenantAlias(ctx context.Context, tenant string) error
	Apply(ctx context.Context, tenant, productID, source string, version int64, fields map[string]any, at time.Time) (string, error)
}

// Client is the part of the Kafka client the indexer uses.
type Client interface {
	PollFetches(ctx context.Context) kgo.Fetches
	CommitRecords(ctx context.Context, rs ...*kgo.Record) error
}

// Update is one decoded event, ready to apply.
type Update struct {
	EventID   string
	TenantID  string
	ProductID string
	Version   int64
	Fields    map[string]any
	At        time.Time
}

var errMalformed = errors.New("malformed event")

var types = []string{catalog.TypeProductUpdated, catalog.TypeProductPublish, catalog.TypeProductArchived,
	catalog.TypeVariantCreated, catalog.TypeVariantArchived}

type productEvent interface {
	proto.Message
	GetProduct() *catalogv1.Product
}

// Decode turns a record into an update; ok is false for event types the indexer does not handle.
func Decode(value []byte) (u Update, ok bool, err error) {
	var env eventsv1.Envelope
	if err := proto.Unmarshal(value, &env); err != nil {
		return u, false, fmt.Errorf("%w: envelope: %v", errMalformed, err)
	}
	if !slices.Contains(types, env.GetType()) {
		return u, false, nil
	}
	if env.GetSource() != catalog.Source {
		return u, false, fmt.Errorf("%w: %s from source %q", errMalformed, env.GetType(), env.GetSource())
	}
	var ev productEvent
	switch env.GetType() {
	case catalog.TypeProductUpdated:
		ev = &catalogv1.ProductUpdated{}
	case catalog.TypeProductPublish:
		ev = &catalogv1.ProductPublished{}
	case catalog.TypeProductArchived:
		ev = &catalogv1.ProductArchived{}
	case catalog.TypeVariantCreated:
		ev = &catalogv1.VariantCreated{}
	default:
		ev = &catalogv1.VariantArchived{}
	}
	if err := proto.Unmarshal(env.GetData(), ev); err != nil {
		return u, false, fmt.Errorf("%w: payload: %v", errMalformed, err)
	}
	p := ev.GetProduct()
	tenant, terr := uuid.Parse(env.GetTenantId())
	merchant, merr := uuid.Parse(p.GetMerchantId())
	envMerchant, eerr := uuid.Parse(env.GetMerchantId())
	product, perr := uuid.Parse(p.GetProductId())
	if terr != nil || merr != nil || eerr != nil || perr != nil || merchant != envMerchant || p.GetVersion() < 1 ||
		p.GetUpdatedAt() == nil {
		return u, false, fmt.Errorf("%w: %s %s has invalid fields", errMalformed, env.GetType(), env.GetId())
	}
	fields, err := Fields(p)
	if err != nil {
		return u, false, fmt.Errorf("%w: %v", errMalformed, err)
	}
	return Update{EventID: env.GetId(), TenantID: tenant.String(), ProductID: product.String(), Version: p.GetVersion(),
		Fields: fields, At: p.GetUpdatedAt().AsTime()}, true, nil
}

// Fields is the catalog's part of a product document. Only active variants are searchable; a
// category is listed with all its ancestors so that a filter on a category matches its subtree.
func Fields(p *catalogv1.Product) (map[string]any, error) {
	var attributes map[string]any
	if p.GetAttributesJson() != "" {
		if err := json.Unmarshal([]byte(p.GetAttributesJson()), &attributes); err != nil {
			return nil, fmt.Errorf("attributes: %v", err)
		}
	}
	if attributes == nil {
		attributes = map[string]any{}
	}
	var brand any
	if b, _ := attributes["brand"].(string); b != "" {
		brand = b
	}
	categories := []string{}
	for _, c := range p.GetCategories() {
		labels := strings.Split(c.GetPath(), ".")
		for i := range labels {
			if a := strings.Join(labels[:i+1], "."); !slices.Contains(categories, a) {
				categories = append(categories, a)
			}
		}
	}
	slices.Sort(categories)
	variants := []any{}
	for _, v := range p.GetVariants() {
		if v.GetStatus() != catalogv1.VariantStatus_VARIANT_STATUS_ACTIVE {
			continue
		}
		values := v.GetOptionValues()
		if values == nil {
			values = []string{}
		}
		variants = append(variants, map[string]any{"variant_id": v.GetVariantId(), "sku": v.GetSku(), "option_values": values})
	}
	return map[string]any{
		"merchant_id": p.GetMerchantId(),
		"handle":      p.GetHandle(),
		"status":      catalog.StatusName(p.GetStatus()),
		"title":       p.GetTitle(),
		"description": p.GetDescription(),
		"brand":       brand,
		"categories":  categories,
		"collections": []string{}, // [OPEN: collections]
		"attributes":  attributes,
		"variants":    variants,
	}, nil
}

// Indexer drives the loop.
type Indexer struct {
	Client Client
	Index  Index
	Facts  Facts
	Log    *slog.Logger

	aliases sync.Map // tenants whose read alias exists
}

// Run consumes until ctx ends. An event is retried until it succeeds (the cluster may be down); a
// malformed event, or one the index refuses for good, is logged and skipped [OPEN: dead-letter topic].
func (x *Indexer) Run(ctx context.Context) {
	for ctx.Err() == nil {
		fetches := x.Client.PollFetches(ctx)
		if ctx.Err() != nil {
			return
		}
		fetches.EachError(func(topic string, p int32, err error) {
			x.Log.Warn("fetch error", "topic", topic, "partition", p, "error", err)
		})
		fetches.EachRecord(func(r *kgo.Record) {
			if ctx.Err() != nil {
				return
			}
			x.handle(ctx, r)
			if ctx.Err() != nil {
				return // not processed: not committed, redelivered after restart
			}
			if err := x.Client.CommitRecords(ctx, r); err != nil {
				x.Log.Warn("offset commit failed; the record may be redelivered", "error", err)
			}
		})
	}
}

func (x *Indexer) handle(ctx context.Context, r *kgo.Record) {
	eventID, apply, err := x.decode(r)
	if err != nil {
		x.Log.Error("skipping malformed event", "topic", r.Topic, "partition", r.Partition, "offset", r.Offset, "error", err)
		return
	}
	if apply == nil {
		return
	}
	for backoff := 200 * time.Millisecond; ; backoff = min(backoff*2, 30*time.Second) {
		err := apply(ctx)
		if err == nil || ctx.Err() != nil {
			return
		}
		if permanent(err) {
			// Retrying would stall every merchant on this partition behind one event.
			x.Log.Error("skipping event that was refused", "event_id", eventID, "topic", r.Topic,
				"partition", r.Partition, "offset", r.Offset, "error", err)
			return
		}
		x.Log.Warn("indexing failed; retrying", "event_id", eventID, "error", err, "backoff", backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
	}
}

// decode reads a record by its topic; apply is nil for an event the index does not show.
func (x *Indexer) decode(r *kgo.Record) (eventID string, apply func(context.Context) error, err error) {
	switch r.Topic {
	case PricingTopic:
		if u, ok, err := DecodePrices(r.Value); err != nil || ok {
			return u.EventID, func(ctx context.Context) error { return x.ApplyPrices(ctx, u) }, err
		}
	case InventoryTopic:
		if u, ok, err := DecodeStock(r.Value); err != nil || ok {
			return u.EventID, func(ctx context.Context) error { return x.ApplyStock(ctx, u) }, err
		}
	default:
		if u, ok, err := Decode(r.Value); err != nil || ok {
			return u.EventID, func(ctx context.Context) error { return x.Apply(ctx, u) }, err
		}
	}
	return "", nil, nil
}

// permanent reports a refusal that repeating cannot change: of the document by the index, or of a value
// by the database (SQLSTATE classes 22 and 23).
func permanent(err error) bool {
	var h *search.HTTPError
	if errors.As(err, &h) {
		return h.Permanent()
	}
	state := store.SQLState(err)
	return strings.HasPrefix(state, "22") || strings.HasPrefix(state, "23")
}

// Apply writes one catalog update. The product's prices and stock go first, so that a product shown for
// the first time has them.
func (x *Indexer) Apply(ctx context.Context, u Update) error {
	if err := x.showFacts(ctx, u.TenantID, []string{u.ProductID}); err != nil {
		return err
	}
	if err := x.ensureAlias(ctx, u.TenantID); err != nil {
		return err
	}
	_, err := x.Index.Apply(ctx, u.TenantID, u.ProductID, catalog.Source, u.Version, u.Fields, u.At)
	return err
}

// ensureAlias creates the tenant's read alias the first time it sees the tenant.
func (x *Indexer) ensureAlias(ctx context.Context, tenant string) error {
	if _, ok := x.aliases.Load(tenant); !ok {
		if err := x.Index.EnsureTenantAlias(ctx, tenant); err != nil {
			return err
		}
		x.aliases.Store(tenant, true)
	}
	return nil
}
