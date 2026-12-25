package fulfilment

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/store"
)

// What callers see. No view holds an address, a collection code or a member of staff.

// ShipmentView is a parcel. Problem says why something asked for has not happened (yet).
type ShipmentView struct {
	ID                string         `json:"id"`
	FulfilmentOrderID string         `json:"fulfilment_order_id"`
	CarrierAccountID  string         `json:"carrier_account_id"`
	Carrier           string         `json:"carrier"`
	Service           string         `json:"service"`
	TrackingNumber    *string        `json:"tracking_number"`
	Status            string         `json:"status"`
	LabelStatus       string         `json:"label_status"`
	VoidRequested     bool           `json:"void_requested"`
	HandoverRequested bool           `json:"handover_requested"`
	Problem           *string        `json:"problem"`
	Lines             []Line         `json:"lines"`
	Tracking          []TrackingView `json:"tracking"`
	ShippedAt         *time.Time     `json:"shipped_at"`
	DeliveredAt       *time.Time     `json:"delivered_at"`
	CreatedAt         time.Time      `json:"created_at"`
	Version           int64          `json:"version"`
}

// TrackingView is one thing the carrier reported.
type TrackingView struct {
	Status        *string   `json:"status"` // null: it moves nothing
	CarrierStatus string    `json:"carrier_status"`
	ReasonCode    *string   `json:"reason_code"`
	OccurredAt    time.Time `json:"occurred_at"`
}

// PickupView is an order waiting at a store.
type PickupView struct {
	ID                string     `json:"id"`
	FulfilmentOrderID string     `json:"fulfilment_order_id"`
	Status            string     `json:"status"`
	ReadyAt           *time.Time `json:"ready_at"`
	CollectBy         *time.Time `json:"collect_by"`
	CollectedAt       *time.Time `json:"collected_at"`
	VerifiedBy        *string    `json:"verified_by"`
	HandoverRequested bool       `json:"handover_requested"`
	CodeLocked        bool       `json:"code_locked"`
	Problem           *string    `json:"problem"`
}

// OrderView is a fulfilment order with its parcels or its pickup.
type OrderView struct {
	ID          string         `json:"id"`
	OrderID     string         `json:"order_id"`
	OrderNumber string         `json:"order_number"`
	LocationID  string         `json:"location_id"`
	Method      string         `json:"method"`
	Status      string         `json:"status"`
	Stopping    bool           `json:"stopping"`
	Lines       []Line         `json:"lines"`
	Shipments   []ShipmentView `json:"shipments"`
	Pickup      *PickupView    `json:"pickup"`
	CreatedAt   time.Time      `json:"created_at"`
	Version     int64          `json:"version"`
}

func opt(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func viewShipment(ctx context.Context, tx store.Tx, p Shipment) (v ShipmentView, err error) {
	v = ShipmentView{ID: p.ID, FulfilmentOrderID: p.OrderID, CarrierAccountID: p.AccountID, Carrier: p.Carrier, Service: p.Service,
		TrackingNumber: opt(p.TrackingNumber), Status: p.Status, LabelStatus: p.LabelStatus, VoidRequested: p.VoidRequested,
		HandoverRequested: p.HandoverRequested, Problem: opt(p.LastError), ShippedAt: p.ShippedAt, DeliveredAt: p.DeliveredAt,
		CreatedAt: p.CreatedAt, Version: p.Version}
	if v.Lines, err = shipmentLines(ctx, tx, p.ID); err != nil {
		return v, err
	}
	rows, err := tx.Query(ctx, `SELECT mapped_status, carrier_status, reason_code, occurred_at FROM tracking_events
		 WHERE tenant_id = $1 AND shipment_id = $2::uuid ORDER BY occurred_at, carrier_event_id LIMIT 500`, tx.TenantID, p.ID)
	if err != nil {
		return v, err
	}
	v.Tracking, err = pgx.CollectRows(rows, pgx.RowToStructByPos[TrackingView])
	return v, err
}

func viewPickup(p Pickup) PickupView {
	return PickupView{ID: p.ID, FulfilmentOrderID: p.OrderID, Status: p.Status, ReadyAt: p.ReadyAt, CollectBy: p.CollectBy,
		CollectedAt: p.CollectedAt, VerifiedBy: opt(p.VerifiedBy), HandoverRequested: p.HandoverRequested,
		CodeLocked: p.CodeFailures >= maxCodeFailures, Problem: opt(p.LastError)}
}

func (s *Service) shipmentView(ctx context.Context, tenantID, id string) (v ShipmentView, err error) {
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		p, err := loadShipment(ctx, tx, id, false)
		if err != nil {
			return err
		}
		v, err = viewShipment(ctx, tx, p)
		return err
	})
	return v, err
}

func (s *Service) pickupView(ctx context.Context, tenantID, id string) (v PickupView, err error) {
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		p, err := loadPickup(ctx, tx, id, false)
		v = viewPickup(p)
		return err
	})
	return v, err
}

func viewOrder(ctx context.Context, tx store.Tx, f Order) (v OrderView, err error) {
	v = OrderView{ID: f.ID, OrderID: f.OrderID, OrderNumber: f.OrderNumber, LocationID: f.LocationID, Method: f.Method, Status: f.Status,
		Stopping: f.Stopped, Shipments: []ShipmentView{}, CreatedAt: f.CreatedAt, Version: f.Version}
	if v.Lines, err = orderLines(ctx, tx, f.ID); err != nil {
		return v, err
	}
	ids, err := idsOf(tx.Query(ctx, `SELECT id::text FROM shipments WHERE tenant_id = $1 AND fulfilment_order_id = $2::uuid ORDER BY id`, tx.TenantID, f.ID))
	if err != nil {
		return v, err
	}
	for _, id := range ids {
		p, err := loadShipment(ctx, tx, id, false)
		if err != nil {
			return v, err
		}
		sv, err := viewShipment(ctx, tx, p)
		if err != nil {
			return v, err
		}
		v.Shipments = append(v.Shipments, sv)
	}
	if f.Method == methodPickup {
		ids, err := idsOf(tx.Query(ctx, `SELECT id::text FROM pickups WHERE tenant_id = $1 AND fulfilment_order_id = $2::uuid`, tx.TenantID, f.ID))
		if err != nil {
			return v, err
		}
		for _, id := range ids {
			p, err := loadPickup(ctx, tx, id, false)
			if err != nil {
				return v, err
			}
			pv := viewPickup(p)
			v.Pickup = &pv
		}
	}
	return v, nil
}

func idsOf(rows pgx.Rows, err error) ([]string, error) {
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

func ordersWhere(ctx context.Context, tx store.Tx, where string, args ...any) ([]Order, error) {
	rows, err := tx.Query(ctx, `SELECT `+orderCols+orderFrom+`WHERE f.tenant_id = $1 AND `+where, append([]any{tx.TenantID}, args...)...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Order, error) { return scanOrder(r) })
}

// GetOrder reads one fulfilment order for the console.
func (s *Service) GetOrder(ctx context.Context, tenantID string, p Principal, id string) (v OrderView, err error) {
	if id, err = canonical(id, "fulfilment order"); err != nil {
		return v, err
	}
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		found, err := ordersWhere(ctx, tx, `f.id = $2::uuid`, id)
		if err != nil {
			return err
		}
		if len(found) == 0 {
			return notFound("fulfilment order")
		}
		if err := authorize(ctx, tx, p, found[0].MerchantID, "fulfilment order", anyRole); err != nil {
			return err
		}
		v, err = viewOrder(ctx, tx, found[0])
		return err
	})
	return v, err
}

// Filter narrows a list of fulfilment orders.
type Filter struct {
	Status, LocationID, After string
	Limit                     int
}

// OrderSummary is a fulfilment order in a list.
type OrderSummary struct {
	ID          string    `json:"id"`
	OrderID     string    `json:"order_id"`
	OrderNumber string    `json:"order_number"`
	LocationID  string    `json:"location_id"`
	Method      string    `json:"method"`
	Status      string    `json:"status"`
	Stopping    bool      `json:"stopping"`
	CreatedAt   time.Time `json:"created_at"`
}

// ListOrders pages through a merchant's fulfilment orders, oldest first: the picking queue.
func (s *Service) ListOrders(ctx context.Context, tenantID string, p Principal, merchantID string, q Filter) (list []OrderSummary, err error) {
	if merchantID, err = canonical(merchantID, "merchant"); err != nil {
		return nil, err
	}
	switch q.Status {
	case "", open, inProgress, fulfilled, cancelled:
	default:
		return nil, invalid("status is open, in_progress, fulfilled or cancelled")
	}
	for _, id := range []*string{&q.LocationID, &q.After} {
		if *id != "" {
			if *id, err = canonical(*id, ""); err != nil {
				return nil, invalid("location_id and after must be UUIDs")
			}
		}
	}
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		if err := authorize(ctx, tx, p, merchantID, "merchant", anyRole); err != nil {
			return err
		}
		current := `` // the queue's own index: a merchant's finished orders are never read for it
		if q.Status == open || q.Status == inProgress {
			current = ` AND f.status IN ('open', 'in_progress')`
		}
		found, err := ordersWhere(ctx, tx, `f.merchant_id = $2::uuid`+current+` AND ($3 = '' OR f.status = $3) AND ($4 = '' OR f.location_id = nullif($4, '')::uuid)
			   AND ($5 = '' OR f.id > nullif($5, '')::uuid) ORDER BY f.id LIMIT $6`, merchantID, q.Status, q.LocationID, q.After, q.Limit)
		list = make([]OrderSummary, 0, len(found))
		for _, f := range found {
			list = append(list, OrderSummary{ID: f.ID, OrderID: f.OrderID, OrderNumber: f.OrderNumber, LocationID: f.LocationID, Method: f.Method,
				Status: f.Status, Stopping: f.Stopped, CreatedAt: f.CreatedAt})
		}
		return err
	})
	return list, err
}

// Problem is something that did not go through and that staff should know about.
type Problem struct {
	Kind        string     `json:"kind"` // order (not planned yet), shipment or pickup
	ID          string     `json:"id"`
	OrderID     string     `json:"order_id"`
	OrderNumber string     `json:"order_number"`
	Problem     string     `json:"problem"`
	RetryAt     *time.Time `json:"retry_at"` // null: it waits for a person
}

// Problems lists what is stuck or was refused, at most 200 of each kind.
func (s *Service) Problems(ctx context.Context, tenantID string, p Principal, merchantID string) (list []Problem, err error) {
	if merchantID, err = canonical(merchantID, "merchant"); err != nil {
		return nil, err
	}
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		if err := authorize(ctx, tx, p, merchantID, "merchant", anyRole); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `
			(SELECT 'order', order_id::text, order_id::text, order_number, last_error_code, next_attempt_at FROM orders_seen
			  WHERE tenant_id = $1 AND merchant_id = $2::uuid AND last_error_code IS NOT NULL ORDER BY order_id LIMIT 200)
			UNION ALL
			(SELECT 'shipment', s.id::text, f.order_id::text, o.order_number, s.last_error_code, s.next_attempt_at
			   FROM shipments s JOIN fulfilment_orders f ON f.tenant_id = s.tenant_id AND f.id = s.fulfilment_order_id
			   JOIN orders_seen o ON o.tenant_id = f.tenant_id AND o.order_id = f.order_id
			  WHERE s.tenant_id = $1 AND f.merchant_id = $2::uuid AND s.last_error_code IS NOT NULL AND s.status = 'label_created' ORDER BY s.id LIMIT 200)
			UNION ALL
			(SELECT 'pickup', p.id::text, f.order_id::text, o.order_number, p.last_error_code,
			        CASE WHEN p.handover_requested_at IS NOT NULL THEN p.next_attempt_at END
			   FROM pickups p JOIN fulfilment_orders f ON f.tenant_id = p.tenant_id AND f.id = p.fulfilment_order_id
			   JOIN orders_seen o ON o.tenant_id = f.tenant_id AND o.order_id = f.order_id
			  WHERE p.tenant_id = $1 AND f.merchant_id = $2::uuid AND p.last_error_code IS NOT NULL AND p.status IN ('preparing', 'ready') ORDER BY p.id LIMIT 200)`,
			tx.TenantID, merchantID)
		if err != nil {
			return err
		}
		list, err = pgx.CollectRows(rows, pgx.RowToStructByPos[Problem])
		return err
	})
	return list, err
}

// ForOrder reads everything being fulfilled for an order, for support and dispatcher. merchantID "" is a
// caller that does not act for one merchant. An order without fulfilment orders yet is an empty list.
func (s *Service) ForOrder(ctx context.Context, tenantID, merchantID, orderID string) (list []OrderView, err error) {
	if orderID, err = canonical(orderID, "order"); err != nil {
		return nil, err
	}
	list = []OrderView{}
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		var known bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM orders_seen WHERE tenant_id = $1 AND order_id = $2::uuid
			   AND ($3 = '' OR merchant_id = nullif($3, '')::uuid))`, tx.TenantID, orderID, merchantID).Scan(&known); err != nil {
			return err
		}
		if !known {
			return notFound("order")
		}
		found, err := ordersWhere(ctx, tx, `f.order_id = $2::uuid ORDER BY f.id`, orderID)
		if err != nil {
			return err
		}
		for _, f := range found {
			v, err := viewOrder(ctx, tx, f)
			if err != nil {
				return err
			}
			list = append(list, v)
		}
		return nil
	})
	return list, err
}

// ShipmentFor reads one parcel with its tracking, for another service.
func (s *Service) ShipmentFor(ctx context.Context, tenantID, merchantID, id string) (v ShipmentView, err error) {
	return s.readShipment(ctx, tenantID, id, func(_ store.Tx, merchant string) error {
		if merchantID != "" && merchant != merchantID {
			return notFound("shipment")
		}
		return nil
	})
}

// GetShipment reads one parcel with its tracking, for the console.
func (s *Service) GetShipment(ctx context.Context, tenantID string, p Principal, id string) (ShipmentView, error) {
	return s.readShipment(ctx, tenantID, id, func(tx store.Tx, merchant string) error {
		return authorize(ctx, tx, p, merchant, "shipment", anyRole)
	})
}

func (s *Service) readShipment(ctx context.Context, tenantID, id string, may func(store.Tx, string) error) (v ShipmentView, err error) {
	if id, err = canonical(id, "shipment"); err != nil {
		return v, err
	}
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		p, err := loadShipment(ctx, tx, id, false)
		if err != nil {
			return err
		}
		merchant, err := merchantOf(ctx, tx, p.OrderID)
		if err != nil {
			return err
		}
		if err := may(tx, merchant); err != nil {
			return err
		}
		v, err = viewShipment(ctx, tx, p)
		return err
	})
	return v, err
}
