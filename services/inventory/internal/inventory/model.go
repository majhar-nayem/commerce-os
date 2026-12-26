// Package inventory holds the inventory service's use cases (Part 05 §5.14.4): stock locations, stock
// items and their settings, the movement ledger (receive, adjust, return restock, transfers), the
// reservation lifecycle checkout, orders and fulfilment drive (reserve, confirm, release, cancel, ship),
// checkout-hold expiry, and the storefront's availability read. No-oversell is decided by the database
// (STK-1); this package chooses stock items, checks who may act, and announces every change on
// inventory.stock.v1 in the same transaction.
package inventory

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/majhar-nayem/commerce-os/services/inventory/internal/store"
)

// Limits.
const (
	MaxQuantity       = 1_000_000_000 // one movement or line; far below bigint, so sums cannot overflow
	MaxLines          = 100           // lines in one reservation or shipment
	MaxAvailability   = 50            // variants in one storefront availability read
	defaultListPage   = 50
	maxListPage       = 100
	DefaultHold       = 15 * time.Minute // checkout hold [TARGET, tunable] (Part 05 §5.14.4)
	MaxHold           = time.Hour
	minHold           = time.Minute
	maxReferenceBytes = 100
	maxReasonBytes    = 500
	maxNameBytes      = 200
)

var (
	ownerRE    = regexp.MustCompile(`^(checkout|order):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	codeRE     = regexp.MustCompile(`^[A-Z0-9-]{2,20}$`)
	countryRE  = regexp.MustCompile(`^[A-Z]{2}$`)
	refRE      = regexp.MustCompile(`^[\x21-\x7e]{1,100}$`) // printable ASCII, no spaces: PO-1, return:<id>, SHP-9
	serviceRE  = regexp.MustCompile(`^[a-z_]{2,40}$`)
	writeRoles = []string{"admin", "inventory_manager"} // platform 0003: receive, adjust and transfer stock
)

// Principal is a console caller, as the gateway asserted it.
type Principal struct {
	Type string // "user" or "api_key"
	ID   string
}

func (p Principal) actor() string { return p.Type + ":" + p.ID }

// Caller is another service calling the internal API (checkout, orders, fulfilment, support).
type Caller struct {
	Service string
}

func (c Caller) actor() string { return "service:" + c.Service }

// ValidService reports whether a service name is well formed.
func ValidService(s string) bool { return serviceRE.MatchString(s) }

// Meta is request metadata copied into events and audit entries.
type Meta struct {
	CorrelationID string
	ClientIP      string // for the audit log; empty when not known
}

// Error is a refusal the caller can act on; the HTTP adapter turns it into a problem document.
type Error struct {
	Status  int
	Code    string
	Message string
	Extra   map[string]any
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

func invalid(format string, a ...any) *Error {
	return &Error{Status: 422, Code: "invalid_request", Message: fmt.Sprintf(format, a...)}
}

func notFound(what string) *Error {
	return &Error{Status: 404, Code: "not_found", Message: "no such " + what}
}

func forbidden(why string) *Error { return &Error{Status: 403, Code: "forbidden", Message: why} }

func conflict(code, format string, a ...any) *Error {
	return &Error{Status: 409, Code: code, Message: fmt.Sprintf(format, a...)}
}

// canonical parses an id from a path; anything that is not a plain UUID names nothing.
func canonical(id, what string) (string, error) {
	u, err := uuid.Parse(id)
	if err != nil || len(id) != 36 {
		return "", notFound(what)
	}
	return u.String(), nil
}

// requireUUID parses an id in a request body; a malformed one is the caller's mistake, not a lookup.
func requireUUID(id, field string) (string, error) {
	u, err := uuid.Parse(id)
	if err != nil || len(id) != 36 {
		return "", invalid("%s must be a UUID", field)
	}
	return u.String(), nil
}

// text checks a display string: well-formed UTF-8, no control characters, within max bytes.
func text(s, field string, max int, required bool) error {
	switch {
	case required && strings.TrimSpace(s) == "":
		return invalid("%s is required", field)
	case len(s) > max:
		return invalid("%s is at most %d bytes", field, max)
	case !utf8.ValidString(s):
		return invalid("%s must be UTF-8 text", field)
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return invalid("%s must not contain control characters", field)
		}
	}
	return nil
}

func reference(s, field string, required bool) error {
	if s == "" {
		if required {
			return invalid("%s is required", field)
		}
		return nil
	}
	if !refRE.MatchString(s) {
		return invalid("%s is 1 to %d printable ASCII characters without spaces", field, maxReferenceBytes)
	}
	return nil
}

func nullable(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// Location is a stock location as the API shows it.
type Location struct {
	ID            string `json:"id"`
	MerchantID    string `json:"merchant_id"`
	Code          string `json:"code"`
	Name          string `json:"name"`
	Kind          string `json:"kind"`
	Country       string `json:"country"`
	PickupEnabled bool   `json:"pickup_enabled"`
	Status        string `json:"status"`
}

// CreateLocation is the body of POST /v1/merchants/{merchant}/locations.
type CreateLocation struct {
	Code          string `json:"code"`
	Name          string `json:"name"`
	Kind          string `json:"kind"`
	Country       string `json:"country"`
	PickupEnabled bool   `json:"pickup_enabled"`
}

// UpdateLocation is the body of PATCH /v1/locations/{id}. Absent fields stay as they are; the code,
// kind and merchant are fixed.
type UpdateLocation struct {
	Name          *string `json:"name"`
	PickupEnabled *bool   `json:"pickup_enabled"`
	Status        *string `json:"status"`
}

// StockItem is a variant at a location.
type StockItem struct {
	ID                string    `json:"id"`
	MerchantID        string    `json:"merchant_id"`
	VariantID         string    `json:"variant_id"`
	LocationID        string    `json:"location_id"`
	OnHand            int64     `json:"on_hand"`
	Reserved          int64     `json:"reserved"`
	BackorderLimit    int64     `json:"backorder_limit"`
	Available         int64     `json:"available"`
	LowStockThreshold *int64    `json:"low_stock_threshold"`
	Version           int64     `json:"version"`          // every change, quantities included (the ledger's order)
	SettingsVersion   int64     `json:"settings_version"` // settings changes only: what PATCH compares
	UpdatedAt         time.Time `json:"updated_at"`
}

// NamedItem is a stock item with the variant's product, SKU and status, as catalog last said them.
type NamedItem struct {
	StockItem
	ProductID     string `json:"product_id"`
	SKU           string `json:"sku"`
	VariantStatus string `json:"variant_status"`
}

// CreateStockItem is the body of POST /v1/merchants/{merchant}/stock-items. Stock starts at zero and
// arrives through movements.
type CreateStockItem struct {
	VariantID         string `json:"variant_id"`
	LocationID        string `json:"location_id"`
	BackorderLimit    int64  `json:"backorder_limit"`
	LowStockThreshold *int64 `json:"low_stock_threshold"`
}

// UpdateStockItem is the body of PATCH /v1/stock-items/{id}: settings only, from the settings version
// read. Stock moving meanwhile is not a conflict: the database still checks the result.
type UpdateStockItem struct {
	SettingsVersion   int64  `json:"settings_version"`
	BackorderLimit    *int64 `json:"backorder_limit"`
	LowStockThreshold *int64 `json:"low_stock_threshold"`
	ClearLowStock     bool   `json:"clear_low_stock_threshold"`
}

// RecordMovement is the body of POST /v1/stock-items/{id}/movements.
type RecordMovement struct {
	Kind      string `json:"kind"`     // receive, adjust or return_restock
	Quantity  int64  `json:"quantity"` // signed for adjust
	Reference string `json:"reference"`
	Reason    string `json:"reason"`
}

// Restock is the body of POST /internal/v1/stock-items/{id}/restock: returned goods put back on the
// shelf (the orders service's restock decision). Applied once per reference.
type Restock struct {
	Quantity  int64  `json:"quantity"`
	Reference string `json:"reference"`
}

// Transfer is the body of POST /v1/merchants/{merchant}/transfers: the same variant moves between two
// of the merchant's locations.
type Transfer struct {
	FromStockItemID string `json:"from_stock_item_id"`
	ToStockItemID   string `json:"to_stock_item_id"`
	Quantity        int64  `json:"quantity"`
	Reference       string `json:"reference"`
}

// Movement is one ledger row.
type Movement struct {
	ID            string    `json:"id"`
	StockItemID   string    `json:"stock_item_id"`
	Kind          string    `json:"kind"`
	Quantity      int64     `json:"quantity"`
	DeltaOnHand   int64     `json:"delta_on_hand"`
	DeltaReserved int64     `json:"delta_reserved"`
	OnHandAfter   int64     `json:"on_hand_after"`
	ReservedAfter int64     `json:"reserved_after"`
	ReservationID *string   `json:"reservation_id"`
	Reference     *string   `json:"reference"`
	Reason        *string   `json:"reason"`
	Actor         string    `json:"actor"`
	RecordedAt    time.Time `json:"recorded_at"`
}

// MovementResult answers a recorded movement or transfer: the rows written and the items after them.
type MovementResult struct {
	Movements  []Movement  `json:"movements"`
	StockItems []StockItem `json:"stock_items"`
}

// LineInput is one line of a reservation request. Name a stock item, or a variant (and optionally the
// location to take it from); a variant alone is taken from one active location that can cover it.
type LineInput struct {
	StockItemID string `json:"stock_item_id,omitempty"`
	VariantID   string `json:"variant_id,omitempty"`
	LocationID  string `json:"location_id,omitempty"`
	Quantity    int64  `json:"quantity"`
}

// Reserve is the body of POST /internal/v1/reservations.
type Reserve struct {
	MerchantID  string      `json:"merchant_id"`
	Owner       string      `json:"owner"`
	Lines       []LineInput `json:"lines"`
	HoldSeconds int64       `json:"hold_seconds"` // checkout holds only; default 15 minutes
}

// OrderRef is the body of confirm and cancel.
type OrderRef struct {
	OrderID string `json:"order_id"`
}

// ShipLine is one stock item of a shipment.
type ShipLine struct {
	StockItemID string `json:"stock_item_id"`
	Quantity    int64  `json:"quantity"`
}

// Ship is the body of POST /internal/v1/reservations/{id}/ship.
type Ship struct {
	OrderID     string     `json:"order_id"`
	ShipmentRef string     `json:"shipment_ref"`
	Lines       []ShipLine `json:"lines"`
}

// ReservationLine is one held stock item.
type ReservationLine struct {
	StockItemID     string `json:"stock_item_id"`
	VariantID       string `json:"variant_id"`
	LocationID      string `json:"location_id"`
	Quantity        int64  `json:"quantity"`
	ShippedQuantity int64  `json:"shipped_quantity"`
}

// Reservation is a hold as the API shows it.
type Reservation struct {
	ID         string            `json:"id"`
	MerchantID string            `json:"merchant_id"`
	Owner      string            `json:"owner"`
	Status     string            `json:"status"`
	OrderID    *string           `json:"order_id"`
	ExpiresAt  *time.Time        `json:"expires_at"`
	Lines      []ReservationLine `json:"lines"`
	CreatedAt  time.Time         `json:"created_at"`
	UpdatedAt  time.Time         `json:"updated_at"`

	pastExpiry bool // expires_at has passed by the database's clock (a held checkout hold the sweeper has not reached)
}

// Availability is what a shopper may know about one variant: whether it can be bought, and where it
// can be collected. Quantities stay private.
type Availability struct {
	VariantID string         `json:"variant_id"`
	InStock   bool           `json:"in_stock"`
	Pickup    []PickupOption `json:"pickup"`
}

// PickupOption is a store that has the variant for collection.
type PickupOption struct {
	LocationID string `json:"location_id"`
	Name       string `json:"name"`
}

// Classify turns a database refusal into the caller's error. Anything else is returned unchanged (an
// internal error).
func Classify(err error) error {
	var e *Error
	if err == nil || errors.As(err, &e) {
		return err
	}
	if errors.Is(err, store.ErrKeyReused) {
		return &Error{Status: 422, Code: "idempotency_key_reused",
			Message: "this Idempotency-Key was used for a different request"}
	}
	var pg *pgconn.PgError
	if !errors.As(err, &pg) {
		return err
	}
	switch pg.ConstraintName {
	case "stock_locations_tenant_id_merchant_id_code_key":
		return conflict("location_code_taken", "another location of this merchant has that code")
	case "stock_items_tenant_id_variant_id_location_id_key":
		return conflict("stock_item_exists", "this variant already has a stock item at that location")
	case "stock_items_no_oversell":
		return conflict("stock_reserved", "units are reserved against this stock: the change would leave "+
			"less than is reserved (release or ship them first, or keep the backorder limit)")
	case "stock_items_on_hand_check":
		return conflict("insufficient_stock", "on hand would fall below zero")
	case "shipped_within_reserved":
		return conflict("exceeds_reserved", "the shipment is more than the reservation holds for that item")
	}
	switch pg.Code {
	case "CO001":
		return conflict("out_of_stock", "not enough stock to reserve")
	case "55P03", "57014": // lock_timeout, statement_timeout: contention, not a fault
		return &Error{Status: 503, Code: "busy", Message: "the stock is busy right now; it is safe to retry"}
	}
	if pg.Code == "23503" && strings.Contains(pg.Message, "does not belong to") {
		return invalid("every stock item must belong to the merchant")
	}
	return err
}
