//go:build integration

package integration

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/twmb/franz-go/pkg/kgo"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	inventoryv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/inventory/v1"
	pricingv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/pricing/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/catalog"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/indexer"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/search"
)

// shop drives the indexer as Kafka does: records in, offsets out.
type shop struct {
	*fixture
	x   *indexer.Indexer
	url string
}

func openShop(t *testing.T) *shop {
	t.Helper()
	url := os.Getenv("CATALOG_TEST_OPENSEARCH_URL")
	if url == "" {
		t.Skip("CATALOG_TEST_OPENSEARCH_URL is not set; run scripts/integration.sh")
	}
	client := search.New(url)
	if err := client.EnsureSetup(context.Background()); err != nil {
		t.Fatal(err)
	}
	f := setup(t, client)
	return &shop{fixture: f, url: url, x: &indexer.Indexer{Index: client, Facts: f.svc.Store, Log: slog.New(slog.NewTextHandler(testLog{t}, nil))}}
}

// batch is a broker with one poll in it: once that is committed there is nothing more to do.
type batch struct {
	fetches kgo.Fetches
	done    context.CancelFunc
	once    sync.Once
	commits int
}

func (b *batch) PollFetches(ctx context.Context) (out kgo.Fetches) {
	b.once.Do(func() { out = b.fetches })
	if out == nil {
		b.done()
	}
	return out
}

func (b *batch) CommitRecords(_ context.Context, rs ...*kgo.Record) error {
	b.commits += len(rs)
	return nil
}

// feed handles records in order and fails if one of them wedges its partition.
func (s *shop) feed(topic string, values ...[]byte) {
	s.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	p := kgo.FetchPartition{}
	for i, v := range values {
		p.Records = append(p.Records, &kgo.Record{Topic: topic, Value: v, Offset: int64(i)})
	}
	b := &batch{fetches: kgo.Fetches{{Topics: []kgo.FetchTopic{{Topic: topic, Partitions: []kgo.FetchPartition{p}}}}}, done: cancel}
	s.x.Client = b
	s.x.Run(ctx)
	if b.commits != len(values) {
		s.t.Fatalf("%s: %d of %d records committed", topic, b.commits, len(values))
	}
}

func (s *shop) envelope(source, typ string, msg proto.Message) []byte {
	s.t.Helper()
	row, err := outbox.Event(source, outbox.Meta{TenantID: s.tenant, MerchantID: s.merchant, OccurredAt: time.Now()}, "t", typ, msg)
	if err != nil {
		s.t.Fatal(err)
	}
	return row.Payload
}

type priceEvent = pricingv1.PriceListVersionActivated

func (s *shop) prices(e *priceEvent, byVariant map[string]int64) []byte {
	for id, n := range byVariant {
		e.Prices = append(e.Prices, &pricingv1.VariantPrice{VariantId: id, AmountMinor: n})
	}
	if e.PriceListId == "" {
		e.PriceListId = uuid.NewString()
	}
	if e.VersionId == "" {
		e.VersionId = uuid.NewString()
	}
	if e.Currency == "" {
		e.Currency = "BDT"
	}
	if e.ValidFrom == nil {
		e.ValidFrom = timestamppb.New(time.Now().Add(-time.Hour))
	}
	return s.envelope("pricing", "commerceos.pricing.price_list_version.activated.v1", e)
}

func (s *shop) stock(item, variant string, available, version int64) []byte {
	return s.envelope("inventory", "commerceos.inventory.stock.adjusted.v1", &inventoryv1.StockAdjusted{
		Level: &inventoryv1.StockLevel{StockItemId: item, VariantId: variant, Available: available, Version: version}})
}

// catalogEvents replays everything the API has announced for the tenant.
func (s *shop) catalogEvents() {
	s.t.Helper()
	rows, err := s.admin.Query(context.Background(), `SELECT payload FROM outbox_events WHERE tenant_id = $1 AND topic = $2 ORDER BY id`, s.tenant, catalog.Topic)
	if err != nil {
		s.t.Fatal(err)
	}
	payloads, err := pgx.CollectRows(rows, pgx.RowTo[[]byte])
	if err != nil {
		s.t.Fatal(err)
	}
	s.feed(catalog.Topic, payloads...)
}

func (s *shop) published(handle string) (product, variant string) {
	s.t.Helper()
	r := s.product(handle, map[string]any{"variants": []map[string]any{{"sku": strings.ToUpper(handle)}}})
	s.want(s.call(&s.merch, "POST", "/v1/products/"+r.str("id")+"/publish", map[string]any{"version": 1}), 200, "")
	return r.str("id"), variants(r)[0]["id"].(string)
}

// found lists what a search answers as "handle price in-stock", in its order.
func (s *shop) found(query string) []string {
	s.t.Helper()
	res, err := http.Post(s.url+"/"+search.Alias+"/_refresh", "application/json", nil)
	if err != nil {
		s.t.Fatal(err)
	}
	res.Body.Close()
	r := s.call(nil, "GET", "/v1/storefront/search?merchant_id="+s.merchant+"&"+query, nil)
	s.want(r, 200, "")
	out := []string{}
	for _, p := range r.body["products"].([]any) {
		m := p.(map[string]any)
		price := "-"
		if n, ok := m["price_min_minor"].(float64); ok {
			price = fmt.Sprintf("%.0f", n)
		}
		out = append(out, fmt.Sprintf("%s %s %v", m["handle"], price, m["in_stock"]))
	}
	return out
}

func (s *shop) expect(why, query string, want ...string) {
	s.t.Helper()
	if got := s.found(query); !slices.Equal(got, want) {
		s.t.Fatalf("%s: want %q, got %q", why, want, got)
	}
}

func TestPricesAndStockInSearch(t *testing.T) {
	s := openShop(t)
	_, mug := s.published("mug")
	_, bowl := s.published("bowl")
	list, v1 := uuid.NewString(), uuid.NewString()
	first := s.prices(&priceEvent{PriceListId: list, VersionId: v1}, map[string]int64{mug: 900, bowl: 2500})
	item := uuid.NewString()

	// The topics are independent: prices and stock may arrive before the catalog's own event.
	s.feed(indexer.PricingTopic, first)
	s.feed(indexer.InventoryTopic, s.stock(item, mug, 4, 2))
	s.expect("not in the catalog's topic yet", "")
	s.catalogEvents()
	s.expect("price sort", "sort=price_asc", "mug 900 true", "bowl 2500 false")
	s.expect("price sort", "sort=price_desc", "bowl 2500 false", "mug 900 true")
	s.expect("price filter", "price_max_minor=1000", "mug 900 true")
	s.expect("stock filter", "in_stock=true", "mug 900 true")

	// Redelivery changes nothing.
	s.feed(indexer.PricingTopic, first, first)
	s.feed(indexer.InventoryTopic, s.stock(item, mug, 4, 2))
	s.catalogEvents()
	s.expect("redelivery", "sort=price_asc", "mug 900 true", "bowl 2500 false")

	// Sold out, then a late older level, then another location that has some.
	s.feed(indexer.InventoryTopic, s.stock(item, mug, 0, 5))
	s.expect("sold out", "q=mug", "mug 900 false")
	s.feed(indexer.InventoryTopic, s.stock(item, mug, 4, 3))
	s.expect("an older level does not bring stock back", "q=mug", "mug 900 false")
	s.feed(indexer.InventoryTopic, s.stock(uuid.NewString(), mug, 1, 1))
	s.expect("any location counts", "q=mug", "mug 900 true")

	// A new version replaces the first; the first delivered again does not come back.
	second := s.prices(&priceEvent{PriceListId: list, SupersededVersionId: v1}, map[string]int64{mug: 1100})
	s.feed(indexer.PricingTopic, second)
	s.expect("superseded, and bowl is no longer priced", "sort=price_asc", "mug 1100 true", "bowl - false")
	s.feed(indexer.PricingTopic, first)
	s.expect("a superseded version stays so", "sort=price_asc", "mug 1100 true", "bowl - false")
	if n := s.count(`SELECT count(*) FROM replica_prices WHERE tenant_id = $1 AND version_id = $2`, s.tenant, v1); n != 0 {
		t.Fatalf("a superseded version's prices are gone once the index moved on: %d", n)
	}

	// Lists that do not count: another currency, only for some customers, a lower priority.
	s.feed(indexer.PricingTopic,
		s.prices(&priceEvent{Currency: "USD", Priority: 9}, map[string]int64{mug: 1}),
		s.prices(&priceEvent{CustomerGroupId: uuid.NewString(), Priority: 9}, map[string]int64{mug: 2}),
		s.prices(&priceEvent{Priority: -1}, map[string]int64{mug: 3, bowl: 3}))
	s.expect("one list applies to the whole shop", "sort=price_asc", "mug 1100 true", "bowl - false")
	s.feed(indexer.PricingTopic, s.prices(&priceEvent{Priority: 5}, map[string]int64{bowl: 2000}))
	s.expect("a higher priority takes over, also for what it leaves out", "sort=price_asc", "bowl 2000 false", "mug - true")
}

func TestPriceWindows(t *testing.T) {
	s := openShop(t)
	ctx := context.Background()
	_, mug := s.published("mug")
	_, bowl := s.published("bowl")
	sale := uuid.NewString()
	s.catalogEvents()
	s.feed(indexer.PricingTopic, s.prices(&priceEvent{}, map[string]int64{mug: 900, bowl: 2500}),
		s.prices(&priceEvent{VersionId: sale, Priority: 5, ValidFrom: timestamppb.New(time.Now().Add(time.Hour)),
			ValidUntil: timestamppb.New(time.Now().Add(2 * time.Hour))}, map[string]int64{mug: 700}))
	s.expect("not yet", "sort=price_asc", "mug 900 false", "bowl 2500 false")
	state := func(cond string) int {
		return s.count(`SELECT count(*) FROM replica_price_list_versions WHERE tenant_id = $1 AND id = $2 AND `+cond, s.tenant, sale)
	}
	tick := func() {
		t.Helper()
		if _, err := s.x.Tick(ctx); err != nil {
			t.Fatal(err)
		}
	}
	tick()
	s.expect("still not", "q=mug", "mug 900 false")

	s.exec(`UPDATE replica_price_list_versions SET valid_from = now() - interval '1 second' WHERE tenant_id = $1 AND id = $2`, s.tenant, sale)
	// An index that is down leaves the window due.
	down := &indexer.Indexer{Index: search.New("http://127.0.0.1:1"), Facts: s.x.Facts, Log: s.x.Log}
	if _, err := down.Tick(ctx); err == nil || state("in_force") != 0 {
		t.Fatalf("want an error and the window still due: %v", err)
	}
	tick()
	s.expect("the sale opened", "sort=price_asc", "mug 700 false", "bowl - false")
	if state("in_force") != 1 {
		t.Fatal("the opened window is no longer due")
	}

	s.exec(`UPDATE replica_price_list_versions SET valid_until = now() WHERE tenant_id = $1 AND id = $2`, s.tenant, sale)
	tick()
	s.expect("the sale closed", "sort=price_asc", "mug 900 false", "bowl 2500 false")
	if state("true") != 0 {
		t.Fatal("a version that is over is removed")
	}
}

func TestForeignFactsAreHarmless(t *testing.T) {
	s := openShop(t)
	_, mug := s.published("mug")
	s.catalogEvents()

	// Another tenant, and another merchant of this tenant, naming this shop's variant.
	for _, o := range []*fixture{
		{t: t, admin: s.admin, srv: s.srv, tenant: uuid.NewString(), merchant: s.merchant},
		{t: t, admin: s.admin, srv: s.srv, tenant: s.tenant, merchant: uuid.NewString()},
	} {
		o.addMerchant(o.merchant, "active")
		other := &shop{fixture: o, x: s.x, url: s.url}
		other.feed(indexer.PricingTopic, other.prices(&priceEvent{Priority: 99}, map[string]int64{mug: 1}))
		other.feed(indexer.InventoryTopic, other.stock(uuid.NewString(), mug, 50, 1))
		other.expect("nothing of the first shop", "")
	}
	s.expect("not this shop's facts", "", "mug - false")

	// Variants nobody knows, garbage and bad ids are passed over; what follows counts.
	item := uuid.NewString()
	s.feed(indexer.PricingTopic, []byte("{not proto"), s.prices(&priceEvent{}, map[string]int64{uuid.NewString(): 5}),
		s.prices(&priceEvent{Priority: 1, ValidFrom: timestamppb.New(time.Date(1, 1, 1, 0, 0, 0, 0, time.UTC))}, map[string]int64{mug: 950}))
	s.feed(indexer.InventoryTopic, s.stock(uuid.NewString(), uuid.NewString(), 5, 1), s.stock("x", mug, 5, 1), s.stock(item, mug, 5, 1))
	s.expect("the partition moved on", "", "mug 950 true")

	// Stock of a variant that is known only later is there when its product arrives.
	early := s.stock(uuid.NewString(), mug, 0, 1)
	s.feed(indexer.InventoryTopic, early)
	s.expect("one empty location does not hide another", "in_stock=true", "mug 950 true")
}

func TestStorefrontVariants(t *testing.T) {
	f := setup(t, nil)
	shirt := f.product("linen-shirt", f.shirt())
	red, blue := variants(shirt)[0]["id"].(string), variants(shirt)[1]["id"].(string)
	get := func(o *fixture, merchant string, ids ...string) response {
		return o.call(nil, "GET", "/v1/storefront/variants?"+url.Values{"merchant_id": {merchant}, "variant_id": ids}.Encode(), nil)
	}
	r := get(f, f.merchant, red)
	f.want(r, 200, "")
	if len(variants(r)) != 0 {
		t.Fatalf("a draft is not for sale: %s", r.raw)
	}
	f.want(f.call(&f.merch, "POST", "/v1/products/"+shirt.str("id")+"/publish", map[string]any{"version": 1}), 200, "")
	r = get(f, f.merchant, red, strings.ToUpper(red), blue, uuid.NewString())
	f.want(r, 200, "")
	vs := variants(r)
	if len(vs) != 2 {
		t.Fatalf("want each known variant once: %s", r.raw)
	}
	keys := []string{}
	for k := range vs[0] {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	if !slices.Equal(keys, []string{"attributes", "handle", "id", "option_values", "options", "sku", "title", "weight_grams"}) {
		t.Fatalf("the answer is an allow-list: %v", keys)
	}
	i := slices.IndexFunc(vs, func(v map[string]any) bool { return v["id"] == red })
	if i < 0 || vs[i]["sku"] != "LS-RED-M" || fmt.Sprint(vs[i]["options"], vs[i]["option_values"]) != "[Colour Size] [Red M]" ||
		vs[i]["weight_grams"] != nil || vs[1-i]["weight_grams"] != 210.0 || vs[i]["handle"] != "linen-shirt" || vs[i]["title"] != "Linen shirt" || vs[i]["attributes"].(map[string]any)["brand"] != "Acme" {
		t.Fatalf("variant: %s", r.raw)
	}

	f.want(f.call(&f.merch, "POST", "/v1/variants/"+blue+"/archive", map[string]any{"version": 2}), 200, "")
	if r = get(f, f.merchant, blue, red); len(variants(r)) != 1 || variants(r)[0]["id"] != red {
		t.Fatalf("an archived variant is not for sale: %s", r.raw)
	}
	second, closed := uuid.NewString(), uuid.NewString()
	f.addMerchant(second, "active")
	f.addMerchant(closed, "suspended")
	if r = get(f, second, red); r.status != 200 || len(variants(r)) != 0 {
		t.Fatalf("another merchant's: %s", r.raw)
	}
	f.want(get(f, closed, red), 404, "")
	other := &fixture{t: t, admin: f.admin, srv: f.srv, tenant: uuid.NewString(), merchant: f.merchant}
	other.addMerchant(f.merchant, "active")
	if r = get(other, f.merchant, red); r.status != 200 || len(variants(r)) != 0 {
		t.Fatalf("another tenant's: %s", r.raw)
	}
	f.want(get(f, f.merchant), 422, "")
	f.want(get(f, f.merchant, red, "x"), 422, "")
	f.want(get(f, f.merchant, slices.Repeat([]string{red}, 50)...), 200, "")
	f.want(get(f, f.merchant, slices.Repeat([]string{red}, 51)...), 422, "")
}
