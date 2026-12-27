package inventory

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/services/inventory/internal/store"
)

const locationCols = `id::text, merchant_id::text, code, name, kind, country, pickup_enabled, status`

func scanLocation(row pgx.Row) (Location, error) {
	var l Location
	err := row.Scan(&l.ID, &l.MerchantID, &l.Code, &l.Name, &l.Kind, &l.Country, &l.PickupEnabled, &l.Status)
	return l, err
}

// CreateLocation adds a warehouse or store to a merchant.
func (s *Service) CreateLocation(ctx context.Context, tx store.Tx, p Principal, m Meta, merchantID string, in CreateLocation) (Location, error) {
	merchant, err := canonical(merchantID, "merchant")
	if err != nil {
		return Location{}, err
	}
	if err := access(ctx, tx, p, merchant, "merchant", true); err != nil {
		return Location{}, err
	}
	switch {
	case !codeRE.MatchString(in.Code):
		return Location{}, invalid("code is 2 to 20 of A-Z, 0-9 and -")
	case in.Kind != "warehouse" && in.Kind != "store":
		return Location{}, invalid("kind must be warehouse or store")
	case !countryRE.MatchString(in.Country):
		return Location{}, invalid("country is an ISO 3166-1 alpha-2 code, upper case")
	case in.PickupEnabled && in.Kind != "store":
		return Location{}, invalid("only a store offers pickup")
	}
	if err := text(in.Name, "name", maxNameBytes, true); err != nil {
		return Location{}, err
	}
	l, err := scanLocation(tx.QueryRow(ctx, `
		INSERT INTO stock_locations (tenant_id, merchant_id, code, name, kind, country, pickup_enabled)
		VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING `+locationCols,
		tx.TenantID, merchant, in.Code, in.Name, in.Kind, in.Country, in.PickupEnabled))
	if err != nil {
		return Location{}, err
	}
	return l, audit(ctx, tx, p, m, merchant, "location.created", "location", l.ID,
		map[string]any{"kind": l.Kind, "country": l.Country, "pickup_enabled": l.PickupEnabled})
}

// ListLocations pages a merchant's locations by id.
func (s *Service) ListLocations(ctx context.Context, tx store.Tx, p Principal, merchantID, after string, limit int) ([]Location, error) {
	merchant, err := canonical(merchantID, "merchant")
	if err != nil {
		return nil, err
	}
	if err := access(ctx, tx, p, merchant, "merchant", false); err != nil {
		return nil, err
	}
	var cursor *string
	if after != "" {
		c, err := requireUUID(after, "after")
		if err != nil {
			return nil, err
		}
		cursor = &c
	}
	rows, err := tx.Query(ctx, `SELECT `+locationCols+` FROM stock_locations
		 WHERE tenant_id = $1 AND merchant_id = $2::uuid AND id > coalesce($3::uuid, '00000000-0000-0000-0000-000000000000')
		 ORDER BY id LIMIT $4`, tx.TenantID, merchant, cursor, page(limit))
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Location, error) { return scanLocation(r) })
}

// GetLocation reads a location for another service, which must know whether goods can be collected there.
func (s *Service) GetLocation(ctx context.Context, tx store.Tx, id string) (Location, error) {
	id, err := canonical(id, "location")
	if err != nil {
		return Location{}, err
	}
	l, err := scanLocation(tx.QueryRow(ctx, `SELECT `+locationCols+` FROM stock_locations WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return Location{}, notFound("location")
	}
	return l, err
}

// UpdateLocation renames a location, turns pickup on or off, or (de)activates it. An inactive location
// keeps its stock and its existing holds; new reservations stop choosing it.
func (s *Service) UpdateLocation(ctx context.Context, tx store.Tx, p Principal, m Meta, id string, in UpdateLocation) (Location, error) {
	id, err := canonical(id, "location")
	if err != nil {
		return Location{}, err
	}
	merchant, err := ownerOf(ctx, tx, `SELECT merchant_id::text FROM stock_locations WHERE id = $1::uuid`, id, "location")
	if err != nil {
		return Location{}, err
	}
	if err := access(ctx, tx, p, merchant, "location", true); err != nil {
		return Location{}, err
	}
	if in.Name != nil {
		if err := text(*in.Name, "name", maxNameBytes, true); err != nil {
			return Location{}, err
		}
	}
	if in.Status != nil && *in.Status != "active" && *in.Status != "inactive" {
		return Location{}, invalid("status must be active or inactive")
	}
	old, err := scanLocation(tx.QueryRow(ctx, `SELECT `+locationCols+` FROM stock_locations WHERE id = $1::uuid FOR NO KEY UPDATE`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return Location{}, notFound("location")
	}
	if err != nil {
		return Location{}, err
	}
	l, err := scanLocation(tx.QueryRow(ctx, `
		UPDATE stock_locations SET name = coalesce($2, name), pickup_enabled = coalesce($3, pickup_enabled),
		       status = coalesce($4, status)
		 WHERE id = $1::uuid RETURNING `+locationCols, id, in.Name, in.PickupEnabled, in.Status))
	if err != nil {
		return Location{}, err
	}
	if l.PickupEnabled && l.Kind != "store" {
		return Location{}, invalid("only a store offers pickup")
	}
	changed := []string{}
	if l.Name != old.Name {
		changed = append(changed, "name")
	}
	if l.PickupEnabled != old.PickupEnabled {
		changed = append(changed, "pickup_enabled")
	}
	if l.Status != old.Status {
		changed = append(changed, "status")
	}
	if len(changed) == 0 {
		return l, nil
	}
	return l, audit(ctx, tx, p, m, merchant, "location.updated", "location", id, map[string]any{"changed": changed,
		"pickup_enabled": l.PickupEnabled, "previous_pickup_enabled": old.PickupEnabled, "status": l.Status, "previous_status": old.Status})
}
