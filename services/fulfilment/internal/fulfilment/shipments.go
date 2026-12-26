package fulfilment

import (
	"bytes"
	"context"
	"errors"
	"io"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/carrier"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/clients"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/store"
)

// Shipment is a parcel.
type Shipment struct {
	ID, OrderID, AccountID, Carrier, Service string // OrderID: the fulfilment order
	TrackingNumber, LabelKey, Status         string
	LabelStatus                              string
	LabelAttempts, WeightG                   int
	VoidRequested, HandoverRequested         bool
	InventoryRef, LastError                  string
	ShippedAt, DeliveredAt                   *time.Time
	CreatedAt                                time.Time
	Version                                  int64
}

const shipmentCols = `s.id::text, s.fulfilment_order_id::text, s.carrier_account_id::text, a.carrier, s.service, coalesce(s.tracking_number, ''),
	coalesce(s.label_object_key, ''), s.status, s.label_status, s.label_attempts, coalesce(s.weight_g, 0), s.void_requested_at IS NOT NULL,
	s.handover_requested_at IS NOT NULL, coalesce(s.inventory_ship_ref, ''), coalesce(s.last_error_code, ''), s.shipped_at, s.delivered_at,
	s.created_at, s.version`

const shipmentFrom = ` FROM shipments s JOIN carrier_accounts a ON a.tenant_id = s.tenant_id AND a.id = s.carrier_account_id `

func scanShipment(r pgx.Row) (p Shipment, err error) {
	err = r.Scan(&p.ID, &p.OrderID, &p.AccountID, &p.Carrier, &p.Service, &p.TrackingNumber, &p.LabelKey, &p.Status, &p.LabelStatus,
		&p.LabelAttempts, &p.WeightG, &p.VoidRequested, &p.HandoverRequested, &p.InventoryRef, &p.LastError, &p.ShippedAt, &p.DeliveredAt,
		&p.CreatedAt, &p.Version)
	return p, err
}

func loadShipment(ctx context.Context, tx store.Tx, id string, lock bool) (Shipment, error) {
	sql := `SELECT ` + shipmentCols + shipmentFrom + `WHERE s.tenant_id = $1 AND s.id = $2::uuid`
	if lock {
		sql += ` FOR NO KEY UPDATE OF s`
	}
	p, err := scanShipment(tx.QueryRow(ctx, sql, tx.TenantID, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return p, notFound("shipment")
	}
	return p, err
}

// lockShipment locks the parcel's fulfilment order first, then the parcel.
func lockShipment(ctx context.Context, tx store.Tx, id string) (f Order, p Shipment, err error) {
	if p, err = loadShipment(ctx, tx, id, false); err != nil { // its fulfilment order never changes
		return f, p, err
	}
	if f, err = lockOrder(ctx, tx, p.OrderID); err != nil {
		return f, p, err
	}
	p, err = loadShipment(ctx, tx, id, true)
	return f, p, err
}

type step int

const (
	idle step = iota
	stepLabel
	stepVoid
	stepInventory
	stepOrders
)

// next is the outside call the parcel is owed. A void waits for a label that may exist: only a label the
// carrier was never asked for, or refused, can be dropped without asking.
func (p Shipment) next() step {
	switch {
	case p.Status != labelCreated:
		return idle
	case p.VoidRequested && p.LabelStatus == labelPending && p.LabelAttempts > 0:
		return stepLabel
	case p.VoidRequested:
		return stepVoid
	case p.LabelStatus == labelPending:
		return stepLabel
	case p.HandoverRequested && p.InventoryRef == "":
		return stepInventory
	case p.HandoverRequested:
		return stepOrders
	}
	return idle
}

// PackLine is units of one line put in a parcel.
type PackLine struct {
	OrderLineNo int `json:"order_line_no"`
	Quantity    int `json:"quantity"`
}

// Pack is a packed parcel, as staff describe it.
type Pack struct {
	CarrierAccountID string     `json:"carrier_account_id"`
	Service          string     `json:"service"`
	WeightG          int        `json:"weight_g"`
	Lines            []PackLine `json:"lines"`
}

const maxLines = 100 // inventory's limit for one shipment

// Pack makes a parcel and asks for its label. The fulfilment order's lock keeps two packers from putting
// one unit in two parcels (INV-F-1).
func (s *Service) Pack(ctx context.Context, tenantID string, p Principal, orderID string, in Pack, key string, hash []byte, correlationID string) (ShipmentView, bool, error) {
	orderID, err := canonical(orderID, "fulfilment order")
	if err != nil {
		return ShipmentView{}, false, err
	}
	account, err := canonical(in.CarrierAccountID, "carrier account")
	if err != nil {
		return ShipmentView{}, false, invalid("carrier_account_id must be a UUID")
	}
	if len(in.Lines) == 0 || len(in.Lines) > maxLines || in.WeightG < 0 || in.WeightG > 1_000_000 {
		return ShipmentView{}, false, invalid("a parcel has 1 to %d lines and weighs at most 1000000 g", maxLines)
	}
	var id string
	var replayed bool
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		f, err := lockOrder(ctx, tx, orderID)
		if err != nil {
			return err
		}
		if err := authorize(ctx, tx, p, f.MerchantID, "fulfilment order", packers); err != nil {
			return err
		}
		id, replayed, err = tx.Once(ctx, "pack "+p.ID, key, hash, func() (string, error) { return s.pack(ctx, tx, f, p, account, in) })
		return err
	})
	if err != nil {
		return ShipmentView{}, false, err
	}
	if !replayed {
		s.finishNow(ctx, store.WorkShipment, tenantID, id, correlationID)
	}
	v, err := s.shipmentView(ctx, tenantID, id)
	return v, replayed, err
}

func (s *Service) pack(ctx context.Context, tx store.Tx, f Order, p Principal, account string, in Pack) (string, error) {
	switch {
	case f.Method != methodShip:
		return "", conflict("wrong_method", "this order is collected, not shipped")
	case !f.live():
		return "", conflict("not_open", "the fulfilment order is %s", f.statusWord())
	}
	var key, status string
	err := tx.QueryRow(ctx, `SELECT carrier, status FROM carrier_accounts WHERE tenant_id = $1 AND id = $2::uuid AND merchant_id = $3::uuid`,
		tx.TenantID, account, f.MerchantID).Scan(&key, &status)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", invalid("no such carrier account")
	}
	if err != nil {
		return "", err
	}
	adapter, ok := s.Carriers[key]
	if !ok || status != "active" {
		return "", conflict("carrier_unavailable", "the carrier account is not in use")
	}
	if !slices.Contains(adapter.Services(), in.Service) {
		return "", invalid("service must be one of %v", adapter.Services())
	}
	left, err := unpacked(ctx, tx, f.ID)
	if err != nil {
		return "", err
	}
	seen := map[int]bool{}
	for _, l := range in.Lines {
		n, known := left[l.OrderLineNo]
		switch {
		case !known || seen[l.OrderLineNo] || l.Quantity < 1:
			return "", invalid("name each line of this fulfilment order at most once, with at least one unit")
		case l.Quantity > n:
			return "", conflict("over_packed", "line %d has %d unit(s) left to pack (INV-F-1)", l.OrderLineNo, n)
		}
		seen[l.OrderLineNo] = true
	}
	var id string
	if err := tx.QueryRow(ctx, `INSERT INTO shipments (tenant_id, fulfilment_order_id, carrier_account_id, service, weight_g, created_by, next_attempt_at)
		VALUES ($1, $2, $3, $4, nullif($5, 0), $6, now() + $7::interval) RETURNING id::text`,
		tx.TenantID, f.ID, account, in.Service, in.WeightG, p.ID, claimFor.String()).Scan(&id); err != nil {
		return "", err
	}
	b := &pgx.Batch{}
	for _, l := range in.Lines {
		b.Queue(`INSERT INTO shipment_lines (tenant_id, shipment_id, fulfilment_order_id, order_line_no, quantity) VALUES ($1, $2, $3, $4, $5)`,
			tx.TenantID, id, f.ID, l.OrderLineNo, l.Quantity)
	}
	if err := tx.SendBatch(ctx, b).Close(); err != nil {
		return "", err
	}
	if err := start(ctx, tx, f); err != nil {
		return "", err
	}
	return id, audit(ctx, tx, p, f.MerchantID, "shipment.packed", "shipment", id, map[string]any{"order_id": f.OrderID, "fulfilment_order_id": f.ID,
		"location_id": f.LocationID, "carrier_account_id": account, "service": in.Service, "weight_g": in.WeightG, "lines": in.Lines})
}

func (f Order) statusWord() string {
	if f.Stopped && f.Status != cancelled {
		return "being cancelled"
	}
	return f.Status
}

// start marks the first work on a fulfilment order.
func start(ctx context.Context, tx store.Tx, f Order) error {
	_, err := tx.Exec(ctx, `UPDATE fulfilment_orders SET status = 'in_progress' WHERE tenant_id = $1 AND id = $2::uuid AND status = 'open'`, tx.TenantID, f.ID)
	return err
}

// unpacked is what each line still has outside a live parcel.
func unpacked(ctx context.Context, tx store.Tx, orderID string) (map[int]int, error) {
	rows, err := tx.Query(ctx, `
		SELECT fl.order_line_no, fl.quantity - fl.cancelled_qty - coalesce(sum(sl.quantity) FILTER (WHERE s.status <> 'voided'), 0)::int
		  FROM fulfilment_order_lines fl
		  LEFT JOIN shipment_lines sl ON sl.tenant_id = fl.tenant_id AND sl.fulfilment_order_id = fl.fulfilment_order_id AND sl.order_line_no = fl.order_line_no
		  LEFT JOIN shipments s ON s.tenant_id = sl.tenant_id AND s.id = sl.shipment_id
		 WHERE fl.tenant_id = $1 AND fl.fulfilment_order_id = $2::uuid
		 GROUP BY fl.order_line_no, fl.quantity, fl.cancelled_qty`, tx.TenantID, orderID)
	if err != nil {
		return nil, err
	}
	left := map[int]int{}
	var no, n int
	_, err = pgx.ForEachRow(rows, []any{&no, &n}, func() error { left[no] = n; return nil })
	return left, err
}

// Void gives a label back. The parcel's lines can be packed again once the carrier agreed.
func (s *Service) Void(ctx context.Context, tenantID string, p Principal, id, correlationID string) (ShipmentView, error) {
	return s.ask(ctx, tenantID, p, id, correlationID, func(tx store.Tx, f Order, sh Shipment) error {
		switch {
		case sh.Status == voided || sh.VoidRequested:
			return nil
		case sh.Status != labelCreated || sh.HandoverRequested || sh.InventoryRef != "":
			return conflict("already_handed_over", "the parcel has left, or is being handed over")
		}
		if _, err := tx.Exec(ctx, `UPDATE shipments SET void_requested_at = now(), last_error_code = NULL, attempts = 0, next_attempt_at = now() + $3::interval
			 WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, id, claimFor.String()); err != nil {
			return err
		}
		return audit(ctx, tx, p, f.MerchantID, "shipment.void_requested", "shipment", sh.ID, map[string]any{"order_id": f.OrderID, "fulfilment_order_id": f.ID})
	})
}

// Ship hands a parcel over: inventory first, then orders, then the announcement (S7).
func (s *Service) Ship(ctx context.Context, tenantID string, p Principal, id, correlationID string) (ShipmentView, error) {
	return s.ask(ctx, tenantID, p, id, correlationID, func(tx store.Tx, f Order, sh Shipment) error {
		switch {
		case sh.Status == voided || sh.VoidRequested:
			return conflict("voided", "the label was voided")
		case sh.Status != labelCreated || sh.HandoverRequested:
			return nil // done, or on its way: a repeat learns how far it is
		case sh.LabelStatus != labelReady:
			return conflict("no_label", "the parcel has no label yet")
		case !f.live():
			return conflict("not_open", "the fulfilment order is %s", f.statusWord())
		}
		if _, err := tx.Exec(ctx, `UPDATE shipments SET handover_requested_at = now(), handover_requested_by = $3, last_error_code = NULL, attempts = 0,
			       next_attempt_at = now() + $4::interval WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, id, p.ID, claimFor.String()); err != nil {
			return err
		}
		return audit(ctx, tx, p, f.MerchantID, "shipment.ship_requested", "shipment", sh.ID, map[string]any{"order_id": f.OrderID, "fulfilment_order_id": f.ID})
	})
}

// ask records a decision about a parcel, then carries it out as far as it goes right now.
func (s *Service) ask(ctx context.Context, tenantID string, p Principal, id, correlationID string, decide func(store.Tx, Order, Shipment) error) (ShipmentView, error) {
	id, err := canonical(id, "shipment")
	if err != nil {
		return ShipmentView{}, err
	}
	if err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		f, sh, err := lockShipment(ctx, tx, id)
		if err != nil {
			return err
		}
		if err := authorize(ctx, tx, p, f.MerchantID, "shipment", packers); err != nil {
			return err
		}
		return decide(tx, f, sh)
	}); err != nil {
		return ShipmentView{}, err
	}
	s.finishNow(ctx, store.WorkShipment, tenantID, id, correlationID)
	return s.shipmentView(ctx, tenantID, id)
}

// driveShipment makes the calls the parcel is owed, one after the other, until none is left.
func (s *Service) driveShipment(ctx context.Context, tenantID, id, correlationID string) error {
	for range 5 { // label, void, inventory, orders, and a look that finds nothing
		var f Order
		var p Shipment
		var ls []Line
		err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) (err error) {
			if f, p, err = lockShipment(ctx, tx, id); err != nil {
				return err
			}
			if p.next() == idle {
				_, err = tx.Exec(ctx, `UPDATE shipments SET next_attempt_at = NULL, attempts = 0
					 WHERE tenant_id = $1 AND id = $2::uuid AND next_attempt_at IS NOT NULL`, tx.TenantID, id)
				return err
			}
			ls, err = shipmentLines(ctx, tx, id)
			return err
		})
		if err != nil {
			return err
		}
		call := clients.Call{TenantID: tenantID, MerchantID: f.MerchantID, CorrelationID: correlationID}
		switch p.next() {
		case idle:
			return nil
		case stepLabel:
			err = s.makeLabel(ctx, call, f, p)
		case stepVoid:
			err = s.voidLabel(ctx, call, f, p)
		case stepInventory:
			err = s.shipStock(ctx, call, f, parcelHandover(p.ID), ls)
		case stepOrders:
			err = s.tellOrders(ctx, call, f, parcelHandover(p.ID), ls)
		}
		if err != nil {
			return err
		}
	}
	return nil // still due: the claim runs out and the worker comes back
}

// account loads the parcel's carrier connection and its credentials.
func (s *Service) account(ctx context.Context, call clients.Call, p Shipment) (carrier.Adapter, carrier.Account, error) {
	a := carrier.Account{ID: p.AccountID}
	var ref string
	if err := s.Store.InTenant(ctx, call.TenantID, func(tx store.Tx) error {
		return tx.QueryRow(ctx, `SELECT mode, credentials_ref FROM carrier_accounts WHERE tenant_id = $1 AND id = $2::uuid`,
			tx.TenantID, p.AccountID).Scan(&a.Mode, &ref)
	}); err != nil {
		return nil, a, err
	}
	adapter, ok := s.Carriers[p.Carrier]
	if !ok {
		return nil, a, &problem{code: "carrier.not_supported"}
	}
	if a.Credentials, ok = s.Secrets.Resolve(call.TenantID, call.MerchantID, ref); !ok {
		return nil, a, &problem{code: "carrier.credentials_missing"}
	}
	return adapter, a, nil
}

// carrierError keeps a carrier's error out of logs and rows: it can quote the address it was given.
func carrierError(ctx context.Context) *problem {
	if ctx.Err() != nil {
		return &problem{code: "carrier.timeout"}
	}
	return &problem{code: "carrier.no_answer"}
}

func labelPurposeKey(tenantID, shipmentID string) string {
	return "labels/" + tenantID + "/" + shipmentID
}

// makeLabel buys the label under the shipment's ID. The address is read for this one call.
func (s *Service) makeLabel(ctx context.Context, call clients.Call, f Order, p Shipment) error {
	adapter, account, err := s.account(ctx, call, p)
	if err != nil {
		return err
	}
	to, err := s.Orders.Contact(ctx, call, f.OrderID)
	if err != nil {
		return stuck("orders", err)
	}
	if to.Erased || !to.HasAddress {
		if p.LabelAttempts == 0 {
			return s.refuseLabel(ctx, call, p.ID, "orders.no_address")
		}
		if p.VoidRequested { // the label can no longer be found by asking for it again
			var asking bool // a label made after the void would be nobody's
			if err := s.Store.InTenant(ctx, call.TenantID, func(tx store.Tx) error {
				return tx.QueryRow(ctx, `SELECT label_asked_at > now() - $3::interval FROM shipments WHERE tenant_id = $1 AND id = $2::uuid`,
					tx.TenantID, p.ID, (2 * s.CarrierTimeout).String()).Scan(&asking)
			}); err != nil {
				return err
			}
			if asking {
				return &problem{code: "carrier.no_answer"}
			}
			return s.voidLabel(ctx, call, f, p)
		}
		return &problem{code: "orders.no_address"} // there may be a label: staff can void it
	}
	asked := false
	if err := s.Store.InTenant(ctx, call.TenantID, func(tx store.Tx) error { // before the call: from here on a label may exist
		_, now, err := lockShipment(ctx, tx, p.ID)
		if err != nil || now.next() != stepLabel {
			return err
		}
		asked = true
		_, err = tx.Exec(ctx, `UPDATE shipments SET label_attempts = label_attempts + 1, label_asked_at = now() WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, p.ID)
		return err
	}); err != nil || !asked {
		return err
	}
	cctx, cancel := context.WithTimeout(ctx, s.CarrierTimeout)
	defer cancel()
	label, err := adapter.CreateLabel(cctx, account, carrier.LabelRequest{ShipmentID: p.ID, OrderNumber: f.OrderNumber, Service: p.Service,
		WeightG: p.WeightG, To: to.Address})
	var no *carrier.Refused
	switch {
	case errors.As(err, &no):
		return s.refuseLabel(ctx, call, p.ID, "carrier."+no.Code)
	case err != nil:
		return carrierError(cctx)
	case label.TrackingNumber == "" || len(label.Data) == 0:
		return &problem{code: "carrier.unreadable_label"}
	}
	sealed, err := s.Sealer.Seal(call.TenantID, "label", p.ID, append([]byte(label.ContentType+"\n"), label.Data...))
	if err != nil {
		return err
	}
	key := labelPurposeKey(call.TenantID, p.ID)
	if _, err := s.Objects.Put(ctx, key, bytes.NewReader(sealed)); err != nil {
		return &problem{code: "internal.object_store", cause: err}
	}
	return s.Store.InTenant(ctx, call.TenantID, func(tx store.Tx) error {
		_, now, err := lockShipment(ctx, tx, p.ID)
		if err != nil || now.next() != stepLabel {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE shipments SET label_status = 'ready', tracking_number = $3, label_object_key = $4, last_error_code = NULL, attempts = 0
			 WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, p.ID, label.TrackingNumber, key)
		return err
	})
}

func (s *Service) refuseLabel(ctx context.Context, call clients.Call, id, code string) error {
	return s.Store.InTenant(ctx, call.TenantID, func(tx store.Tx) error {
		_, now, err := lockShipment(ctx, tx, id)
		if err != nil || now.next() != stepLabel {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE shipments SET label_status = 'refused', last_error_code = $3, attempts = 0 WHERE tenant_id = $1 AND id = $2::uuid`,
			tx.TenantID, id, code)
		return err
	})
}

// voidLabel gives the label back, if there is one, and frees the parcel's lines.
func (s *Service) voidLabel(ctx context.Context, call clients.Call, f Order, p Shipment) error {
	set, code := `status = 'voided', last_error_code = NULL`, ""
	if p.LabelStatus == labelReady || p.LabelStatus == labelPending && p.LabelAttempts > 0 {
		adapter, account, err := s.account(ctx, call, p)
		if err != nil {
			return err
		}
		cctx, cancel := context.WithTimeout(ctx, s.CarrierTimeout)
		defer cancel()
		err = adapter.VoidLabel(cctx, account, p.ID, p.TrackingNumber)
		var no *carrier.Refused
		switch {
		case errors.As(err, &no): // still a good label, and still this parcel's
			set, code = `void_requested_at = NULL, last_error_code = $3`, "carrier."+no.Code
			if f.Stopped { // the goods may be travelling although the order is cancelled
				s.Log.Error("the carrier refused to void a label of a cancelled order", "shipment_id", p.ID, "order_id", f.OrderID, "code", no.Code)
			} else {
				s.Log.Warn("the carrier refused to void a label", "shipment_id", p.ID, "code", no.Code)
			}
		case err != nil:
			return carrierError(cctx)
		}
	}
	return s.Store.InTenant(ctx, call.TenantID, func(tx store.Tx) error {
		_, now, err := lockShipment(ctx, tx, p.ID)
		if err != nil || now.next() != p.next() {
			return err
		}
		args := []any{tx.TenantID, p.ID}
		if code != "" {
			args = append(args, code)
		}
		_, err = tx.Exec(ctx, `UPDATE shipments SET attempts = 0, `+set+` WHERE tenant_id = $1 AND id = $2::uuid`, args...)
		return err
	})
}

// Label opens a parcel's label for the member of staff who prints it. It shows where a shopper lives, so each
// look is in the audit log, before the label is opened.
func (s *Service) Label(ctx context.Context, tenantID string, p Principal, id string) (contentType string, data []byte, err error) {
	if id, err = canonical(id, "shipment"); err != nil {
		return "", nil, err
	}
	var sh Shipment
	if err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		if sh, err = loadShipment(ctx, tx, id, false); err != nil {
			return err
		}
		merchant, err := merchantOf(ctx, tx, sh.OrderID)
		if err != nil {
			return err
		}
		if err := authorize(ctx, tx, p, merchant, "shipment", packers); err != nil {
			return err
		}
		if sh.LabelStatus != labelReady || sh.Status == voided {
			return conflict("no_label", "the parcel has no label")
		}
		return audit(ctx, tx, p, merchant, "shipment.label_opened", "shipment", sh.ID, map[string]any{"fulfilment_order_id": sh.OrderID})
	}); err != nil {
		return "", nil, err
	}
	r, err := s.Objects.Open(ctx, sh.LabelKey)
	if err != nil {
		return "", nil, err
	}
	defer r.Close()
	blob, err := io.ReadAll(io.LimitReader(r, 16<<20))
	if err != nil {
		return "", nil, err
	}
	plain, err := s.Sealer.Open(tenantID, "label", id, blob)
	if err != nil {
		return "", nil, err
	}
	typ, body, _ := bytes.Cut(plain, []byte("\n"))
	return string(typ), body, nil
}

func merchantOf(ctx context.Context, tx store.Tx, orderID string) (string, error) {
	var m string
	err := tx.QueryRow(ctx, `SELECT merchant_id::text FROM fulfilment_orders WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, orderID).Scan(&m)
	return m, err
}
