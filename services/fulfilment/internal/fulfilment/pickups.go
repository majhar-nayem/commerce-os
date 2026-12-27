package fulfilment

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	fulfilmentv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/fulfilment/v1"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/clients"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/store"
)

// stepExpire ends a pickup nobody came for.
const stepExpire step = 100

const (
	maxCodeFailures = 5 // then only an ID check hands the goods over
	maxCollectFor   = 60 * 24 * time.Hour
)

// Pickup is an order waiting at a store.
type Pickup struct {
	ID, OrderID, Status             string // OrderID: the fulfilment order
	CodeHash                        []byte
	ReadyAt, CollectBy, CollectedAt *time.Time
	VerifiedBy                      string
	HandoverRequested, PastDeadline bool
	InventoryRef, LastError         string
	CodeFailures                    int
}

func loadPickup(ctx context.Context, tx store.Tx, id string, lock bool) (p Pickup, err error) {
	sql := `SELECT id::text, fulfilment_order_id::text, status, code_hash, ready_at, collect_by, collected_at, coalesce(verified_by, ''),
		       handover_requested_at IS NOT NULL, coalesce(collect_by <= now(), false), coalesce(inventory_ship_ref, ''), coalesce(last_error_code, ''),
		       code_failures
		  FROM pickups WHERE tenant_id = $1 AND id = $2::uuid`
	if lock {
		sql += ` FOR NO KEY UPDATE`
	}
	err = tx.QueryRow(ctx, sql, tx.TenantID, id).Scan(&p.ID, &p.OrderID, &p.Status, &p.CodeHash, &p.ReadyAt, &p.CollectBy, &p.CollectedAt,
		&p.VerifiedBy, &p.HandoverRequested, &p.PastDeadline, &p.InventoryRef, &p.LastError, &p.CodeFailures)
	if errors.Is(err, pgx.ErrNoRows) {
		return p, notFound("pickup")
	}
	return p, err
}

func lockPickup(ctx context.Context, tx store.Tx, id string) (f Order, p Pickup, err error) {
	if p, err = loadPickup(ctx, tx, id, false); err != nil {
		return f, p, err
	}
	if f, err = lockOrder(ctx, tx, p.OrderID); err != nil {
		return f, p, err
	}
	p, err = loadPickup(ctx, tx, id, true)
	return f, p, err
}

func (p Pickup) next() step {
	switch {
	case p.Status != ready:
		return idle
	case p.HandoverRequested && p.InventoryRef == "":
		return stepInventory
	case p.HandoverRequested:
		return stepOrders
	case p.PastDeadline:
		return stepExpire
	}
	return idle
}

// Ready says the goods wait at the counter. The shopper's code reaches them through dispatcher, which asks
// for it when it writes the message; staff are never shown it.
func (s *Service) Ready(ctx context.Context, tenantID string, p Principal, id string, collectBy *time.Time, correlationID string) (PickupView, error) {
	by := time.Now().Add(s.CollectFor)
	if collectBy != nil {
		by = *collectBy
	}
	if in := time.Until(by); in < time.Hour || in > maxCollectFor {
		return PickupView{}, invalid("collect_by is one hour to %d days from now", int(maxCollectFor/(24*time.Hour)))
	}
	return s.atCounter(ctx, tenantID, p, id, func(tx store.Tx, f Order, pk Pickup) (*Error, error) {
		switch {
		case pk.Status == ready:
			return nil, nil
		case pk.Status != preparing || !f.live():
			return conflict("wrong_status", "the pickup is %s", pk.Status), nil
		}
		if _, err := tx.Exec(ctx, `UPDATE pickups SET status = 'ready', ready_at = now(), collect_by = $3, code_hash = $4, next_attempt_at = $3
			 WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, pk.ID, by, s.Codes.Hash(tenantID, pk.ID, s.Codes.For(tenantID, pk.ID))); err != nil {
			return nil, err
		}
		if err := start(ctx, tx, f); err != nil {
			return nil, err
		}
		msg, err := pickupMsg(ctx, tx, f, pk.ID)
		if err != nil {
			return nil, err
		}
		if err := emit(ctx, tx, f, correlationID, TypePickupReady, &fulfilmentv1.PickupReady{Pickup: msg}); err != nil {
			return nil, err
		}
		return nil, audit(ctx, tx, p, f.MerchantID, "pickup.made_ready", "pickup", pk.ID, map[string]any{"order_id": f.OrderID,
			"fulfilment_order_id": f.ID, "location_id": f.LocationID, "collect_by": by.UTC().Format(time.RFC3339)})
	})
}

// Collect hands the goods to the shopper, who showed the code or an ID. Guessing is limited: a wrong code
// is counted even though the request is refused.
func (s *Service) Collect(ctx context.Context, tenantID string, p Principal, id, verifiedBy, code, correlationID string) (PickupView, error) {
	if verifiedBy != "code" && verifiedBy != "id_check" || (verifiedBy == "code") != (code != "") {
		return PickupView{}, invalid("verified_by is code, with the shopper's code, or id_check, without one")
	}
	v, err := s.atCounter(ctx, tenantID, p, id, func(tx store.Tx, f Order, pk Pickup) (*Error, error) {
		done := pk.Status == collected || pk.Status == ready && pk.HandoverRequested
		switch {
		case !done && (pk.Status != ready || pk.PastDeadline || !f.live()):
			return conflict("wrong_status", "the pickup is not waiting to be collected"), nil
		case verifiedBy == "code" && pk.CodeFailures >= maxCodeFailures:
			return conflict("code_locked", "too many wrong codes: check the shopper's ID instead"), nil
		case verifiedBy == "code" && !s.Codes.Matches(tenantID, pk.ID, code, pk.CodeHash):
			_, err := tx.Exec(ctx, `UPDATE pickups SET code_failures = code_failures + 1 WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, pk.ID)
			return refuse(http.StatusUnprocessableEntity, "wrong_code", "that is not this order's code"), err
		case done: // or on its way: a repeat learns how far it is, but only with the right code
			return nil, nil
		}
		if _, err := tx.Exec(ctx, `UPDATE pickups SET handover_requested_at = now(), verified_by = $3, verified_by_staff = $4, last_error_code = NULL,
			       attempts = 0, next_attempt_at = now() + $5::interval WHERE tenant_id = $1 AND id = $2::uuid`,
			tx.TenantID, pk.ID, verifiedBy, p.ID, claimFor.String()); err != nil {
			return nil, err
		}
		return nil, audit(ctx, tx, p, f.MerchantID, "pickup.collect_requested", "pickup", pk.ID, map[string]any{"order_id": f.OrderID,
			"fulfilment_order_id": f.ID, "location_id": f.LocationID, "verified_by": verifiedBy})
	})
	if err != nil {
		return v, err
	}
	s.finishNow(ctx, store.WorkPickup, tenantID, v.ID, correlationID)
	return s.pickupView(ctx, tenantID, v.ID)
}

// atCounter runs a decision about a pickup. A refusal returned beside a nil error keeps what was written.
func (s *Service) atCounter(ctx context.Context, tenantID string, p Principal, id string, decide func(store.Tx, Order, Pickup) (*Error, error)) (PickupView, error) {
	id, err := canonical(id, "pickup")
	if err != nil {
		return PickupView{}, err
	}
	var no *Error
	if err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		f, pk, err := lockPickup(ctx, tx, id)
		if err != nil {
			return err
		}
		if err := authorize(ctx, tx, p, f.MerchantID, "pickup", packers); err != nil {
			return err
		}
		no, err = decide(tx, f, pk)
		return err
	}); err != nil {
		return PickupView{}, err
	}
	if no != nil {
		return PickupView{}, no
	}
	return s.pickupView(ctx, tenantID, id)
}

// Code tells dispatcher the code to put in the shopper's message, while there is something to collect.
func (s *Service) Code(ctx context.Context, tenantID, merchantID, id string) (string, error) {
	id, err := canonical(id, "pickup")
	if err != nil {
		return "", err
	}
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		p, err := loadPickup(ctx, tx, id, false)
		if err != nil {
			return err
		}
		m, err := merchantOf(ctx, tx, p.OrderID)
		switch {
		case err != nil:
			return err
		case merchantID != "" && m != merchantID:
			return notFound("pickup")
		case p.Status != ready || p.PastDeadline || p.HandoverRequested:
			return conflict("wrong_status", "the pickup is not waiting to be collected")
		}
		if !s.Codes.Matches(tenantID, id, s.Codes.For(tenantID, id), p.CodeHash) { // the key changed since
			return conflict("code_unknown", "this code can no longer be told: staff check the shopper's ID")
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	return s.Codes.For(tenantID, id), nil
}

// drivePickup finishes a handover, or ends a pickup past its deadline.
func (s *Service) drivePickup(ctx context.Context, tenantID, id, correlationID string) error {
	for range 4 {
		var f Order
		var p Pickup
		var ls []Line
		err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) (err error) {
			if f, p, err = lockPickup(ctx, tx, id); err != nil {
				return err
			}
			switch p.next() {
			case idle: // a ready one is due again at its deadline
				_, err = tx.Exec(ctx, `UPDATE pickups SET next_attempt_at = CASE WHEN status = 'ready' THEN collect_by END, attempts = 0
					 WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, id)
				return err
			case stepExpire:
				if _, err := tx.Exec(ctx, `UPDATE pickups SET status = 'expired', next_attempt_at = NULL WHERE tenant_id = $1 AND id = $2::uuid`,
					tx.TenantID, id); err != nil {
					return err
				}
				msg, err := pickupMsg(ctx, tx, f, id)
				if err != nil {
					return err
				}
				return emit(ctx, tx, f, correlationID, TypePickupExpired, &fulfilmentv1.PickupExpired{Pickup: msg})
			}
			ls, err = orderLines(ctx, tx, f.ID)
			return err
		})
		if err != nil {
			return err
		}
		call := clients.Call{TenantID: tenantID, MerchantID: f.MerchantID, CorrelationID: correlationID}
		switch p.next() {
		case stepInventory:
			err = s.shipStock(ctx, call, f, pickupHandover(id), ls)
		case stepOrders:
			err = s.tellOrders(ctx, call, f, pickupHandover(id), ls)
		default:
			return nil
		}
		if err != nil {
			return err
		}
	}
	return nil
}
