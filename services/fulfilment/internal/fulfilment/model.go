// Package fulfilment holds the fulfilment service's use cases (Part 05 §5.14.8, WF-31): what each stock
// location must send or hand over for an order, parcels and their labels, handovers, click and collect,
// and tracking.
//
// Every outside call follows from a row written before it, is repeated under the same key until there is a
// definite answer, and is recorded together with its effect. So a crash between two steps is picked up
// by the worker (worker.go), and an unknown outcome is never read as a refusal.
//
// Locks are taken in one order: the order seen, the fulfilment order, then its parcels or pickup.
package fulfilment

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/carrier"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/clients"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/pii"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/store"
)

// Error is a refusal the caller is told about.
type Error struct {
	Status        int
	Code, Message string
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

func refuse(status int, code, format string, args ...any) *Error {
	return &Error{Status: status, Code: code, Message: fmt.Sprintf(format, args...)}
}

func notFound(what string) *Error {
	return refuse(http.StatusNotFound, "not_found", "no such %s", what)
}
func invalid(format string, args ...any) *Error {
	return refuse(http.StatusUnprocessableEntity, "invalid_request", format, args...)
}
func conflict(code, format string, args ...any) *Error {
	return refuse(http.StatusConflict, code, format, args...)
}

// Inventory is what fulfilment asks of inventory.
type Inventory interface {
	Reservation(ctx context.Context, c clients.Call, id string) (clients.Reservation, error)
	OffersPickup(ctx context.Context, c clients.Call, locationID string) (bool, error)
	Ship(ctx context.Context, c clients.Call, reservationID, orderID, ref string, lines []clients.ShipLine) error
}

// Orders is what fulfilment asks of orders.
type Orders interface {
	Contact(ctx context.Context, c clients.Call, orderID string) (clients.Contact, error)
	RecordShipment(ctx context.Context, c clients.Call, orderID, shipmentID string, lines []clients.OrderLine) error
}

// Objects keeps sealed labels and webhook bodies.
type Objects interface {
	Put(ctx context.Context, key string, r io.Reader) (string, error)
	Open(ctx context.Context, key string) (io.ReadCloser, error)
}

// Secrets resolves a secret-store reference, only for the merchant it was issued to.
type Secrets interface {
	Resolve(tenantID, merchantID, ref string) (string, bool)
}

// Service runs the use cases.
type Service struct {
	Store          *store.Store
	Inventory      Inventory
	Orders         Orders
	Carriers       map[string]carrier.Adapter
	Secrets        Secrets
	Objects        Objects
	Sealer         *pii.Sealer
	Codes          *pii.Codes
	CarrierTimeout time.Duration
	CollectFor     time.Duration // how long a ready order waits for its shopper
	Log            *slog.Logger
	wake           chan struct{}
}

// New readies a service.
func New(s Service) *Service {
	s.wake = make(chan struct{}, 1)
	return &s
}

// Wake makes the worker look for due work now.
func (s *Service) Wake() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// Principal is a console caller, as the gateway asserted it.
type Principal struct {
	Type, ID string
	// For the audit log: the request it came with, and from where (empty when not known).
	CorrelationID, ClientIP string
}

// Roles (platform 0003).
var (
	packers = []string{"admin", "fulfilment_operator"} // pack, ship, hand over, and see an address label
	admins  = []string{"admin"}                        // connect carriers
	anyRole []string
)

// authorize checks the caller against the tenancy replica. Without a role over the merchant the thing does
// not exist (404); with one that does not reach this far, 403. Only people act: API keys, and so agents,
// read. A suspended merchant's parcels stay workable, since its shoppers are still owed their goods.
func authorize(ctx context.Context, tx store.Tx, p Principal, merchantID, what string, roles []string) error {
	held, err := tx.Roles(ctx, p.Type, p.ID, merchantID)
	switch {
	case err != nil:
		return err
	case len(held) == 0:
		return notFound(what)
	case roles == nil:
		return nil
	case p.Type != "user":
		return refuse(http.StatusForbidden, "forbidden", "a person does this: API keys and agents may only read")
	case !slices.ContainsFunc(held, func(r string) bool { return slices.Contains(roles, r) }):
		return refuse(http.StatusForbidden, "forbidden", "this needs one of %v for this merchant", roles)
	}
	return nil
}

func canonical(id, what string) (string, error) {
	u, err := uuid.Parse(id)
	if err != nil || len(id) != 36 {
		return "", notFound(what)
	}
	return u.String(), nil
}

// Statuses.
const (
	placed              = "placed"
	cancellationPending = "cancellation_pending"
	cancelled           = "cancelled"

	open       = "open"
	inProgress = "in_progress"
	fulfilled  = "fulfilled"

	methodShip   = "ship"
	methodPickup = "pickup"

	labelCreated = "label_created"
	shipped      = "shipped"
	inTransit    = "in_transit"
	delivered    = "delivered"
	exception    = "exception"
	returned     = "returned_to_sender"
	voided       = "voided"

	labelPending = "pending"
	labelReady   = "ready"

	preparing = "preparing"
	ready     = "ready"
	collected = "collected"
)

// Order is a fulfilment order: what one location must send or hand over.
type Order struct {
	ID, MerchantID, OrderID, LocationID, Method, Status string
	Stopped                                             bool
	OrderNumber, ReservationID                          string
	CreatedAt                                           time.Time
	Version                                             int64
}

func (f Order) live() bool { return (f.Status == open || f.Status == inProgress) && !f.Stopped }

const orderCols = `f.id::text, f.merchant_id::text, f.order_id::text, f.location_id::text, f.method, f.status,
	f.stop_requested_at IS NOT NULL, o.order_number, o.reservation_id::text, f.created_at, f.version`

const orderFrom = ` FROM fulfilment_orders f JOIN orders_seen o ON o.tenant_id = f.tenant_id AND o.order_id = f.order_id `

func scanOrder(r pgx.Row) (f Order, err error) {
	err = r.Scan(&f.ID, &f.MerchantID, &f.OrderID, &f.LocationID, &f.Method, &f.Status, &f.Stopped, &f.OrderNumber, &f.ReservationID,
		&f.CreatedAt, &f.Version)
	return f, err
}

// lockOrder takes the fulfilment order's lock, which comes before those of its parcels and pickup.
func lockOrder(ctx context.Context, tx store.Tx, id string) (Order, error) {
	f, err := scanOrder(tx.QueryRow(ctx, `SELECT `+orderCols+orderFrom+`WHERE f.tenant_id = $1 AND f.id = $2::uuid FOR NO KEY UPDATE OF f`,
		tx.TenantID, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return f, notFound("fulfilment order")
	}
	return f, err
}

// Line is a line of a fulfilment order, or the part of one in a parcel.
type Line struct {
	OrderLineNo int    `json:"order_line_no"`
	VariantID   string `json:"variant_id"`
	SKU         string `json:"sku"`
	Title       string `json:"title"`
	Quantity    int    `json:"quantity"`
	stockItemID string
}

// orderLines reads what is to be fulfilled: the assigned units less the cancelled ones.
func orderLines(ctx context.Context, tx store.Tx, id string) ([]Line, error) {
	return lines(tx.Query(ctx, `SELECT order_line_no, variant_id::text, sku, title, quantity - cancelled_qty, coalesce(stock_item_id::text, '')
		  FROM fulfilment_order_lines WHERE tenant_id = $1 AND fulfilment_order_id = $2::uuid AND quantity > cancelled_qty
		 ORDER BY order_line_no`, tx.TenantID, id))
}

func shipmentLines(ctx context.Context, tx store.Tx, id string) ([]Line, error) {
	return lines(tx.Query(ctx, `SELECT l.order_line_no, f.variant_id::text, f.sku, f.title, l.quantity, coalesce(f.stock_item_id::text, '')
		  FROM shipment_lines l JOIN fulfilment_order_lines f ON f.tenant_id = l.tenant_id
		       AND f.fulfilment_order_id = l.fulfilment_order_id AND f.order_line_no = l.order_line_no
		 WHERE l.tenant_id = $1 AND l.shipment_id = $2::uuid ORDER BY l.order_line_no`, tx.TenantID, id))
}

func lines(rows pgx.Rows, err error) ([]Line, error) {
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (l Line, err error) {
		err = r.Scan(&l.OrderLineNo, &l.VariantID, &l.SKU, &l.Title, &l.Quantity, &l.stockItemID)
		return l, err
	})
}
