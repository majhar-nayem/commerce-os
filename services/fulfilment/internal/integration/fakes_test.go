//go:build integration

package integration

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"testing"

	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/carrier"
)

// Faults, used up in order per operation.
const (
	drop = "drop" // done, and the answer is lost
	down = "down" // not done, and nobody says so clearly
)

// script counts an outside service's calls and makes them go wrong on purpose.
type script struct {
	mu     sync.Mutex
	faults map[string][]string
	calls  map[string]int
	held   map[string]hold // the next answer of an operation is computed, then waits
}

type hold struct{ arrived, release chan struct{} }

func newScript() *script {
	return &script{faults: map[string][]string{}, calls: map[string]int{}, held: map[string]hold{}}
}

func (s *script) fault(op string, faults ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.faults[op] = append(s.faults[op], faults...)
}

func (s *script) hold(op string) hold {
	h := hold{make(chan struct{}), make(chan struct{})}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.held[op] = h
	return h
}

func (s *script) count(op string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls[op]
}

// run does one operation under the lock, unless it is down. ok is false when the caller must get no answer.
func (s *script) run(op string, do func()) (ok bool) {
	s.mu.Lock()
	s.calls[op]++
	fault := ""
	if q := s.faults[op]; len(q) > 0 {
		fault, s.faults[op] = q[0], q[1:]
	}
	if fault != down {
		do()
	}
	h, held := s.held[op]
	delete(s.held, op)
	s.mu.Unlock()
	if held {
		close(h.arrived)
		<-h.release
	}
	return fault == ""
}

type answer struct {
	status int
	body   any
}

func no(status int, code string) answer { return answer{status, map[string]string{"code": code}} }

func (s *script) serve(w http.ResponseWriter, op string, do func() answer) {
	var a answer
	if !s.run(op, func() { a = do() }) {
		if c, _, err := w.(http.Hijacker).Hijack(); err == nil {
			_ = c.Close()
		}
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if a.status >= 400 {
		w.Header().Set("Content-Type", "application/problem+json")
	}
	w.WriteHeader(a.status)
	_ = json.NewEncoder(w).Encode(a.body)
}

// fromUs checks the headers both neighbours insist on.
func fromUs(t *testing.T, r *http.Request, token string) {
	if r.Header.Get("Authorization") != "Bearer "+token || r.Header.Get("X-Caller-Service") != "fulfilment" || r.Header.Get("X-Tenant-Id") == "" {
		t.Errorf("%s %s: headers %v", r.Method, r.URL.Path, r.Header)
	}
}

func strict(t *testing.T, r *http.Request, v any) {
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		t.Errorf("%s %s: %v", r.Method, r.URL.Path, err)
	}
}

// fakeInventory keeps inventory's rules for reservations (services/inventory/internal/inventory/reservations.go):
// shipping under one reference happens once, only from a confirmed reservation, and never beyond it.
type fakeInventory struct {
	*script
	t            *testing.T
	srv          *httptest.Server
	reservations map[string]*reservation
	stores       map[string]string // where shoppers can collect: the location's status
}

type reservation struct {
	ID         string             `json:"id"`
	MerchantID string             `json:"merchant_id"`
	Owner      string             `json:"owner"`
	Status     string             `json:"status"`
	OrderID    *string            `json:"order_id"`
	Lines      []*reservationLine `json:"lines"`
	refs       map[string][]shipLine
}

type reservationLine struct {
	StockItemID     string `json:"stock_item_id"`
	VariantID       string `json:"variant_id"`
	LocationID      string `json:"location_id"`
	Quantity        int64  `json:"quantity"`
	ShippedQuantity int64  `json:"shipped_quantity"`
}

type shipLine struct {
	StockItemID string `json:"stock_item_id"`
	Quantity    int64  `json:"quantity"`
}

func newInventory(t *testing.T) *fakeInventory {
	f := &fakeInventory{script: newScript(), t: t, reservations: map[string]*reservation{}, stores: map[string]string{}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /internal/v1/reservations/{id}", func(w http.ResponseWriter, r *http.Request) {
		fromUs(t, r, inventoryToken)
		f.serve(w, "read", func() answer {
			if res := f.reservations[r.PathValue("id")]; res != nil {
				return answer{200, res.copy()}
			}
			return no(404, "not_found")
		})
	})
	mux.HandleFunc("GET /internal/v1/locations/{id}", func(w http.ResponseWriter, r *http.Request) {
		fromUs(t, r, inventoryToken)
		f.serve(w, "location", func() answer {
			status, store := f.stores[r.PathValue("id")]
			return answer{200, map[string]any{"id": r.PathValue("id"), "merchant_id": r.Header.Get("X-Merchant-Id"), "kind": "store",
				"pickup_enabled": store, "status": cmp.Or(status, "active")}}
		})
	})
	mux.HandleFunc("POST /internal/v1/reservations/{id}/ship", func(w http.ResponseWriter, r *http.Request) {
		fromUs(t, r, inventoryToken)
		var b struct {
			OrderID     string     `json:"order_id"`
			ShipmentRef string     `json:"shipment_ref"`
			Lines       []shipLine `json:"lines"`
		}
		strict(t, r, &b)
		f.serve(w, "ship", func() answer { return f.ship(r.PathValue("id"), b.OrderID, b.ShipmentRef, b.Lines) })
	})
	f.srv = httptest.NewServer(mux)
	t.Cleanup(f.srv.Close)
	return f
}

func (r *reservation) copy() reservation {
	c := *r
	c.Lines = nil
	for _, l := range r.Lines {
		line := *l
		c.Lines = append(c.Lines, &line)
	}
	return c
}

func (f *fakeInventory) ship(id, order, ref string, lines []shipLine) answer {
	res := f.reservations[id]
	switch {
	case res == nil:
		return no(404, "not_found")
	case res.OrderID == nil || *res.OrderID != order:
		return no(409, "order_mismatch")
	}
	if was, done := res.refs[ref]; done {
		if !reflect.DeepEqual(was, lines) {
			return no(409, "shipment_reused")
		}
		return answer{200, res.copy()}
	}
	if res.Status != "confirmed" {
		return no(409, "reservation_not_confirmed")
	}
	at := map[string]*reservationLine{}
	for _, l := range res.Lines {
		at[l.StockItemID] = l
	}
	seen := map[string]bool{}
	for _, l := range lines {
		if at[l.StockItemID] == nil || seen[l.StockItemID] || l.Quantity < 1 {
			return no(422, "invalid_request")
		}
		seen[l.StockItemID] = true
		if at[l.StockItemID].ShippedQuantity+l.Quantity > at[l.StockItemID].Quantity {
			return no(409, "exceeds_reserved")
		}
	}
	res.refs[ref] = lines
	full := true
	for _, l := range lines {
		at[l.StockItemID].ShippedQuantity += l.Quantity
	}
	for _, l := range res.Lines {
		full = full && l.ShippedQuantity == l.Quantity
	}
	if full {
		res.Status = "fulfilled"
	}
	return answer{200, res.copy()}
}

// cancel is what orders does first when an order is cancelled: refused once anything has shipped (INV-O-4).
func (f *fakeInventory) cancel(id string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	res := f.reservations[id]
	if len(res.refs) > 0 {
		return false
	}
	res.Status = "released"
	return true
}

func (f *fakeInventory) set(id, status string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reservations[id].Status = status
}

func (f *fakeInventory) shipped(id string) (n int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, l := range f.reservations[id].Lines {
		n += l.ShippedQuantity
	}
	return n
}

// fakeOrders keeps contacts and counts shipments, each once (services/orders).
type fakeOrders struct {
	*script
	t      *testing.T
	srv    *httptest.Server
	orders map[string]*fakeOrder
}

type fakeOrder struct {
	contact   map[string]any // nil: erased
	shipments map[string][]orderLine
	refuse    string
}

type orderLine struct {
	LineNo   int `json:"line_no"`
	Quantity int `json:"quantity"`
}

func newOrders(t *testing.T) *fakeOrders {
	f := &fakeOrders{script: newScript(), t: t, orders: map[string]*fakeOrder{}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /internal/v1/orders/{id}/contact", func(w http.ResponseWriter, r *http.Request) {
		fromUs(t, r, ordersToken)
		f.serve(w, "contact", func() answer {
			o := f.orders[r.PathValue("id")]
			switch {
			case o == nil:
				return no(404, "not_found")
			case o.contact == nil:
				return answer{200, map[string]any{"erased": true}}
			}
			return answer{200, map[string]any{"erased": false, "contact": o.contact}}
		})
	})
	mux.HandleFunc("POST /internal/v1/orders/{id}/shipments", func(w http.ResponseWriter, r *http.Request) {
		fromUs(t, r, ordersToken)
		var b struct {
			ShipmentID string      `json:"shipment_id"`
			Lines      []orderLine `json:"lines"`
		}
		strict(t, r, &b)
		f.serve(w, "record", func() answer {
			o := f.orders[r.PathValue("id")]
			switch {
			case o == nil:
				return no(404, "not_found")
			case o.refuse != "":
				return no(409, o.refuse)
			case o.shipments[b.ShipmentID] != nil && !reflect.DeepEqual(o.shipments[b.ShipmentID], b.Lines):
				return no(409, "shipment_mismatch")
			}
			o.shipments[b.ShipmentID] = b.Lines
			return answer{200, map[string]any{"id": r.PathValue("id")}}
		})
	})
	f.srv = httptest.NewServer(mux)
	t.Cleanup(f.srv.Close)
	return f
}

// units is what orders has counted as shipped.
func (f *fakeOrders) units(id string) (n int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, ls := range f.orders[id].shipments {
		for _, l := range ls {
			n += l.Quantity
		}
	}
	return n
}

func (f *fakeOrders) change(id string, fn func(*fakeOrder)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	fn(f.orders[id])
}

// fakeCarrier is the sandbox with faults. Its errors quote the address, as a careless SDK's would.
type fakeCarrier struct {
	*script
	carrier.Sandbox
	refuseVoid bool
	voided     map[string]bool
}

func newCarrier() *fakeCarrier { return &fakeCarrier{script: newScript(), voided: map[string]bool{}} }

func (f *fakeCarrier) CreateLabel(ctx context.Context, a carrier.Account, r carrier.LabelRequest) (l carrier.Label, err error) {
	if a.Credentials != carrierKey {
		return l, errors.New("wrong credentials")
	}
	if !f.run("label", func() { l, err = f.Sandbox.CreateLabel(ctx, a, r) }) {
		return carrier.Label{}, fmt.Errorf("502 from the carrier for %s, %s", r.To.Name, r.To.Line1)
	}
	return l, err
}

func (f *fakeCarrier) VoidLabel(_ context.Context, a carrier.Account, shipmentID, tracking string) (err error) {
	if !f.run("void", func() {
		if f.refuseVoid {
			err = &carrier.Refused{Code: "already_scanned"}
			return
		}
		if tracking == "" { // whatever was made under the shipment's ID
			l, _ := f.Sandbox.CreateLabel(context.Background(), a, carrier.LabelRequest{ShipmentID: shipmentID})
			tracking = l.TrackingNumber
		}
		f.voided[tracking] = true
	}) {
		return errors.New("timeout")
	}
	return err
}
