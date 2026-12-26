package indexer

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"sync"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	inventoryv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/inventory/v1"
	pricingv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/pricing/v1"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/search"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/store"
)

// The topics beside the catalog's own, and who may write them.
const (
	PricingTopic   = "pricing.v1"
	InventoryTopic = "inventory.stock.v1"

	pricingSource   = "pricing"
	inventorySource = "inventory"

	typePricesActivated     = "commerceos.pricing.price_list_version.activated.v1"
	typeStockReserved       = "commerceos.inventory.stock.reserved.v1"
	typeReservationReleased = "commerceos.inventory.reservation.released.v1"
	typeReservationExpired  = "commerceos.inventory.reservation.expired.v1"
	typeStockShipped        = "commerceos.inventory.stock.shipped.v1"
	typeStockAdjusted       = "commerceos.inventory.stock.adjusted.v1"
	typeStockLow            = "commerceos.inventory.stock.low.v1"
	typeAvailabilityChanged = "commerceos.inventory.stock.availability_changed.v1"
)

// Facts keeps what pricing and inventory announce, and answers with a product's prices and stock.
type Facts interface {
	SavePrices(ctx context.Context, tenant string, v store.PriceVersion) (products []string, at time.Time, err error)
	SaveStock(ctx context.Context, tenant, merchant string, levels []store.StockLevel) (products []string, err error)
	ProductFacts(ctx context.Context, tenant, productID string) (*store.ProductFacts, error)
	DuePriceVersions(ctx context.Context, limit int) ([]store.PriceVersionRef, error)
	ProductsPriced(ctx context.Context, tenant, versionID string) (products []string, at time.Time, err error)
	PricesIndexed(ctx context.Context, tenant, versionID, superseded string, at time.Time) error
}

// PriceUpdate is a decoded activation of a price-list version.
type PriceUpdate struct {
	EventID, TenantID string
	Version           store.PriceVersion
}

// StockUpdate is a decoded change of stock.
type StockUpdate struct {
	EventID, TenantID, MerchantID string
	Levels                        []store.StockLevel
}

var currencyRE = regexp.MustCompile(`^[A-Z]{3}$`)

func malformed(env *eventsv1.Envelope, why string) error {
	return fmt.Errorf("%w: %s %s: %s", errMalformed, env.GetType(), env.GetId(), why)
}

// opened reads an envelope whose type is one of those wanted (ok), checking who wrote it and for whom.
func opened(value []byte, source string, wanted func(string) proto.Message) (env *eventsv1.Envelope, msg proto.Message, tenant, merchant string, err error) {
	env = &eventsv1.Envelope{}
	if err := proto.Unmarshal(value, env); err != nil {
		return nil, nil, "", "", fmt.Errorf("%w: envelope: %v", errMalformed, err)
	}
	if msg = wanted(env.GetType()); msg == nil {
		return env, nil, "", "", nil
	}
	if env.GetSource() != source {
		return nil, nil, "", "", malformed(env, fmt.Sprintf("from source %q", env.GetSource()))
	}
	if err := proto.Unmarshal(env.GetData(), msg); err != nil {
		return nil, nil, "", "", malformed(env, err.Error())
	}
	t, terr := uuid.Parse(env.GetTenantId())
	m, merr := uuid.Parse(env.GetMerchantId())
	if terr != nil || merr != nil {
		return nil, nil, "", "", malformed(env, "invalid tenant or merchant")
	}
	return env, msg, t.String(), m.String(), nil
}

// DecodePrices turns a pricing record into an update; ok is false for what the index does not show: other
// events, and lists that are only for some customers.
func DecodePrices(value []byte) (u PriceUpdate, ok bool, err error) {
	env, msg, tenant, merchant, err := opened(value, pricingSource, func(typ string) proto.Message {
		if typ == typePricesActivated {
			return &pricingv1.PriceListVersionActivated{}
		}
		return nil
	})
	if err != nil || msg == nil {
		return u, false, err
	}
	e := msg.(*pricingv1.PriceListVersionActivated)
	if e.GetCustomerGroupId() != "" {
		return u, false, nil
	}
	version, verr := uuid.Parse(e.GetVersionId())
	list, lerr := uuid.Parse(e.GetPriceListId())
	if verr != nil || lerr != nil || !currencyRE.MatchString(e.GetCurrency()) || e.GetValidFrom().CheckValid() != nil {
		return u, false, malformed(env, "invalid fields")
	}
	v := store.PriceVersion{ID: version.String(), ListID: list.String(), MerchantID: merchant, Currency: e.GetCurrency(),
		Priority: e.GetPriority(), From: e.GetValidFrom().AsTime(), Prices: make(map[string]int64, len(e.GetPrices()))}
	if e.GetValidUntil() != nil {
		until := e.GetValidUntil().AsTime()
		if e.GetValidUntil().CheckValid() != nil || !until.After(v.From) {
			return u, false, malformed(env, "invalid window")
		}
		v.Until = &until
	}
	if s := e.GetSupersededVersionId(); s != "" {
		old, err := uuid.Parse(s)
		if err != nil {
			return u, false, malformed(env, "invalid superseded version")
		}
		v.Supersedes = old.String()
	}
	for _, p := range e.GetPrices() {
		id, err := uuid.Parse(p.GetVariantId())
		if err != nil || p.GetAmountMinor() < 0 {
			return u, false, malformed(env, "invalid price")
		}
		v.Prices[id.String()] = p.GetAmountMinor()
	}
	return PriceUpdate{EventID: env.GetId(), TenantID: tenant, Version: v}, true, nil
}

type (
	withLevels interface {
		GetLevels() []*inventoryv1.StockLevel
	}
	withLevel interface {
		GetLevel() *inventoryv1.StockLevel
	}
)

// DecodeStock turns an inventory record into an update; ok is false for events that change no quantity.
func DecodeStock(value []byte) (u StockUpdate, ok bool, err error) {
	env, msg, tenant, merchant, err := opened(value, inventorySource, func(typ string) proto.Message {
		switch typ {
		case typeStockReserved:
			return &inventoryv1.StockReserved{}
		case typeReservationReleased:
			return &inventoryv1.ReservationReleased{}
		case typeReservationExpired:
			return &inventoryv1.ReservationExpired{}
		case typeStockShipped:
			return &inventoryv1.StockShipped{}
		case typeStockAdjusted:
			return &inventoryv1.StockAdjusted{}
		case typeStockLow:
			return &inventoryv1.StockLow{}
		case typeAvailabilityChanged:
			return &inventoryv1.StockAvailabilityChanged{}
		}
		return nil
	})
	if err != nil || msg == nil {
		return u, false, err
	}
	var levels []*inventoryv1.StockLevel
	switch m := msg.(type) {
	case withLevels:
		levels = m.GetLevels()
	case withLevel:
		levels = []*inventoryv1.StockLevel{m.GetLevel()}
	}
	u = StockUpdate{EventID: env.GetId(), TenantID: tenant, MerchantID: merchant}
	at := map[string]int{} // one row per stock item: its latest
	for _, l := range levels {
		item, ierr := uuid.Parse(l.GetStockItemId())
		variant, verr := uuid.Parse(l.GetVariantId())
		if ierr != nil || verr != nil || l.GetVersion() < 1 {
			return StockUpdate{}, false, malformed(env, "invalid stock level")
		}
		level := store.StockLevel{StockItemID: item.String(), VariantID: variant.String(), Available: l.GetAvailable(), Version: l.GetVersion()}
		if i, seen := at[level.StockItemID]; !seen {
			at[level.StockItemID] = len(u.Levels)
			u.Levels = append(u.Levels, level)
		} else if u.Levels[i].Version < level.Version {
			u.Levels[i] = level
		}
	}
	return u, len(u.Levels) > 0, nil
}

// ApplyPrices keeps a price-list version and shows it on every product it touches.
func (x *Indexer) ApplyPrices(ctx context.Context, u PriceUpdate) error {
	products, at, err := x.Facts.SavePrices(ctx, u.TenantID, u.Version)
	if err != nil {
		return err
	}
	if err := x.showFacts(ctx, u.TenantID, products); err != nil {
		return err
	}
	return x.Facts.PricesIndexed(ctx, u.TenantID, u.Version.ID, u.Version.Supersedes, at)
}

// ApplyStock keeps stock levels and shows them on their products.
func (x *Indexer) ApplyStock(ctx context.Context, u StockUpdate) error {
	products, err := x.Facts.SaveStock(ctx, u.TenantID, u.MerchantID, u.Levels)
	if err != nil {
		return err
	}
	return x.showFacts(ctx, u.TenantID, products)
}

const dueBatch = 100

// Tick shows the price windows that opened or closed since the last one, which no event announces. A
// version is marked only after its products are written, so one that was interrupted is found again. It
// returns how many it handled.
func (x *Indexer) Tick(ctx context.Context) (int, error) {
	due, err := x.Facts.DuePriceVersions(ctx, dueBatch)
	if err != nil {
		return 0, err
	}
	n := 0
	var failed error
	for _, d := range due {
		if ctx.Err() != nil {
			return n, ctx.Err()
		}
		products, at, err := x.Facts.ProductsPriced(ctx, d.TenantID, d.VersionID)
		if err == nil {
			err = x.showFacts(ctx, d.TenantID, products)
		}
		if err == nil {
			err = x.Facts.PricesIndexed(ctx, d.TenantID, d.VersionID, "", at)
		}
		if err != nil { // the others do not wait for it
			failed = errors.Join(failed, fmt.Errorf("price version %s: %w", d.VersionID, err))
			continue
		}
		n++
	}
	return n, failed
}

// parallel is how many products of one event are written at a time: a price list may touch thousands.
const parallel = 8

func (x *Indexer) showFacts(ctx context.Context, tenant string, products []string) error {
	if len(products) == 0 {
		return nil
	}
	if err := x.ensureAlias(ctx, tenant); err != nil {
		return err
	}
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	var wg sync.WaitGroup
	slots := make(chan struct{}, parallel)
	for _, id := range products {
		slots <- struct{}{}
		if ctx.Err() != nil {
			break
		}
		wg.Go(func() {
			defer func() { <-slots }()
			if err := x.showProduct(ctx, tenant, id); err != nil {
				stop(err)
			}
		})
	}
	wg.Wait()
	return context.Cause(ctx)
}

// showProduct writes a product's prices and stock as they are now. A product the index refuses for good is
// skipped alone.
func (x *Indexer) showProduct(ctx context.Context, tenant, productID string) error {
	f, err := x.Facts.ProductFacts(ctx, tenant, productID)
	if err != nil || f == nil {
		return err
	}
	for _, part := range []struct {
		source string
		fields map[string]any
	}{
		{pricingSource, map[string]any{"prices": f.Prices, "currency": f.Currency}},
		{inventorySource, map[string]any{"stock": f.InStock}},
	} {
		_, err := x.Index.Apply(ctx, tenant, productID, part.source, f.Version, part.fields, f.UpdatedAt)
		var h *search.HTTPError
		if errors.As(err, &h) && h.Permanent() {
			x.Log.Error("the index refused a product's facts", "tenant_id", tenant, "product_id", productID, "source", part.source, "error", err)
			continue
		}
		if err != nil {
			return err
		}
	}
	return nil
}
