// Package clients calls fulfilment's two neighbours over their internal APIs: inventory (whose stock leaves
// the shelf) and orders (for whom it is, and what counts as shipped).
//
// A call ends in one of three ways: the answer; a *Refused, when the neighbour itself said a definite no;
// or any other error, which means nobody knows whether it happened. Only the first two decide anything.
package clients

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/carrier"
)

// Refused is a definite no from the neighbour, with its problem code.
type Refused struct {
	Service, Code string
	Status        int
}

func (r *Refused) Error() string {
	return fmt.Sprintf("%s refused: %s (%d)", r.Service, r.Code, r.Status)
}

// HTTP calls one service.
type HTTP struct {
	Service, URL, Token string
	Timeout             time.Duration
	Client              *http.Client // must not follow redirects
}

const maxAnswer = 1 << 20

var codeRE = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)

// Call names whom a request is for.
type Call struct{ TenantID, MerchantID, CorrelationID string }

func (h *HTTP) do(ctx context.Context, c Call, method, path string, in, out any) error {
	ctx, cancel := context.WithTimeout(ctx, h.Timeout)
	defer cancel()
	var body io.Reader
	if in != nil {
		raw, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, h.URL+path, body)
	if err != nil {
		return err
	}
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("X-Tenant-Id", c.TenantID)
	req.Header.Set("X-Merchant-Id", c.MerchantID)
	req.Header.Set("X-Caller-Service", "fulfilment")
	req.Header.Set("X-Correlation-Id", c.CorrelationID)
	if h.Token != "" {
		req.Header.Set("Authorization", "Bearer "+h.Token)
	}
	res, err := h.Client.Do(req)
	if err != nil {
		return fmt.Errorf("%s: no answer: %w", h.Service, err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxAnswer))
	if err != nil {
		return fmt.Errorf("%s: the answer was cut off: %w", h.Service, err)
	}
	if res.StatusCode >= 200 && res.StatusCode <= 299 {
		// The decoder's error is dropped on purpose: it can quote the input, which can be an address.
		if json.Unmarshal(raw, out) != nil {
			return fmt.Errorf("%s: answered %d with something unreadable", h.Service, res.StatusCode)
		}
		return nil
	}
	// Only the service's own problem document is its word: a proxy's error page is not, and neither are
	// answers about this caller (401, 403) or the moment (429, 5xx).
	var p struct {
		Code string `json:"code"`
	}
	definite := res.StatusCode == 400 || res.StatusCode == 404 || res.StatusCode == 409 || res.StatusCode == 422
	if definite && strings.HasPrefix(res.Header.Get("Content-Type"), "application/problem+json") &&
		json.Unmarshal(raw, &p) == nil && codeRE.MatchString(p.Code) {
		return &Refused{Service: h.Service, Code: p.Code, Status: res.StatusCode}
	}
	return fmt.Errorf("%s: answered %d", h.Service, res.StatusCode)
}

// ReservationLine is what one stock item holds for the order.
type ReservationLine struct {
	StockItemID string `json:"stock_item_id"`
	VariantID   string `json:"variant_id"`
	LocationID  string `json:"location_id"`
	Quantity    int64  `json:"quantity"`
	Shipped     int64  `json:"shipped_quantity"`
}

// Reservation is the part of inventory's reservation that fulfilment uses.
type Reservation struct {
	ID         string            `json:"id"`
	MerchantID string            `json:"merchant_id"`
	Status     string            `json:"status"` // held, confirmed, fulfilled, released or expired
	OrderID    *string           `json:"order_id"`
	Lines      []ReservationLine `json:"lines"`
}

// Location is the part of inventory's stock location that fulfilment uses.
type Location struct {
	ID            string `json:"id"`
	MerchantID    string `json:"merchant_id"`
	PickupEnabled *bool  `json:"pickup_enabled"`
	Status        string `json:"status"` // active or inactive
}

// ShipLine is stock leaving for a parcel or a collection.
type ShipLine struct {
	StockItemID string `json:"stock_item_id"`
	Quantity    int64  `json:"quantity"`
}

// Inventory calls the inventory service.
type Inventory struct{ HTTP }

// Reservation reads a reservation.
func (i *Inventory) Reservation(ctx context.Context, c Call, id string) (Reservation, error) {
	var r Reservation
	if err := i.do(ctx, c, http.MethodGet, "/internal/v1/reservations/"+id, nil, &r); err != nil {
		return r, err
	}
	if r.ID != id {
		return r, fmt.Errorf("inventory: answered about another reservation")
	}
	return r, nil
}

// OffersPickup says whether shoppers of this merchant can collect goods at a location now.
func (i *Inventory) OffersPickup(ctx context.Context, c Call, id string) (bool, error) {
	var l Location
	if err := i.do(ctx, c, http.MethodGet, "/internal/v1/locations/"+id, nil, &l); err != nil {
		return false, err
	}
	if l.ID != id || l.MerchantID != c.MerchantID || l.PickupEnabled == nil {
		return false, fmt.Errorf("inventory: unexpected answer about a location")
	}
	return *l.PickupEnabled && l.Status == "active", nil
}

// Ship takes units off the shelf, once per reference however often it is called.
func (i *Inventory) Ship(ctx context.Context, c Call, reservationID, orderID, ref string, lines []ShipLine) error {
	var r Reservation
	err := i.do(ctx, c, http.MethodPost, "/internal/v1/reservations/"+reservationID+"/ship",
		map[string]any{"order_id": orderID, "shipment_ref": ref, "lines": lines}, &r)
	if err == nil && r.ID != reservationID {
		return fmt.Errorf("inventory: answered about another reservation")
	}
	return err
}

// OrderLine is a shipped line, by its number on the order.
type OrderLine struct {
	LineNo   int `json:"line_no"`
	Quantity int `json:"quantity"`
}

// Orders calls the orders service.
type Orders struct{ HTTP }

// Contact is whom an order goes to.
type Contact struct {
	Erased     bool
	HasAddress bool
	Address    carrier.Address
}

// Contact reads the order's contact. The caller uses it and lets it go: it is never stored or logged.
func (o *Orders) Contact(ctx context.Context, c Call, orderID string) (Contact, error) {
	var b struct {
		Erased  *bool `json:"erased"`
		Contact *struct {
			Name    string `json:"name"`
			Phone   string `json:"phone"`
			Address *struct {
				Line1      string `json:"line1"`
				Line2      string `json:"line2"`
				City       string `json:"city"`
				Region     string `json:"region"`
				PostalCode string `json:"postal_code"`
				Country    string `json:"country"`
			} `json:"address"`
		} `json:"contact"`
	}
	if err := o.do(ctx, c, http.MethodGet, "/internal/v1/orders/"+orderID+"/contact", nil, &b); err != nil {
		return Contact{}, err
	}
	switch {
	case b.Erased == nil, !*b.Erased && b.Contact == nil:
		return Contact{}, fmt.Errorf("orders: unexpected answer about a contact")
	case *b.Erased:
		return Contact{Erased: true}, nil
	case b.Contact.Address == nil:
		return Contact{}, nil
	}
	a := b.Contact.Address
	return Contact{HasAddress: true, Address: carrier.Address{Name: b.Contact.Name, Phone: b.Contact.Phone, Line1: a.Line1, Line2: a.Line2,
		City: a.City, Region: a.Region, PostalCode: a.PostalCode, Country: a.Country}}, nil
}

// RecordShipment tells orders what left, once per shipment ID. Orders counts the units and charges for
// them (S7).
func (o *Orders) RecordShipment(ctx context.Context, c Call, orderID, shipmentID string, lines []OrderLine) error {
	var b struct {
		ID string `json:"id"`
	}
	err := o.do(ctx, c, http.MethodPost, "/internal/v1/orders/"+orderID+"/shipments",
		map[string]any{"shipment_id": shipmentID, "lines": lines}, &b)
	if err == nil && b.ID != orderID {
		return fmt.Errorf("orders: answered about another order")
	}
	return err
}
