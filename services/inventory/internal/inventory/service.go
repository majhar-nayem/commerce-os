package inventory

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/store"
)

// Service runs the inventory use cases.
type Service struct {
	Store *store.Store
	Log   *slog.Logger
	Hold  time.Duration // a checkout hold's default length; DefaultHold when zero
}

func (s *Service) hold() time.Duration {
	if s.Hold <= 0 {
		return DefaultHold
	}
	return s.Hold
}

// access checks what a console principal may do with a merchant's stock. Someone with no role on the
// merchant learns nothing about it (404, named after what they asked for); someone who may read but
// not write is refused (403). Writes also need the merchant to be active.
func access(ctx context.Context, tx store.Tx, p Principal, merchantID, what string, write bool) error {
	read, err := tx.HasRole(ctx, p.Type, p.ID, merchantID, nil)
	if err != nil {
		return err
	}
	if !read {
		return notFound(what)
	}
	if !write {
		return nil
	}
	ok, err := tx.HasRole(ctx, p.Type, p.ID, merchantID, writeRoles)
	if err != nil {
		return err
	}
	if !ok {
		return forbidden("changing stock needs the inventory_manager or admin role for this merchant")
	}
	return merchantActive(ctx, tx, merchantID)
}

// merchantActive refuses work for a merchant that is unknown, suspended or archived.
func merchantActive(ctx context.Context, tx store.Tx, merchantID string) error {
	switch status, err := tx.MerchantStatus(ctx, merchantID); {
	case err != nil:
		return err
	case status == "":
		return notFound("merchant")
	case status != "active":
		return conflict("merchant_inactive", "the merchant is %s: its stock cannot change", status)
	}
	return nil
}

// audit records what a person or a key did, in the transaction that does it (WF-15).
func audit(ctx context.Context, tx store.Tx, p Principal, m Meta, merchantID, action, subject, id string, details map[string]any) error {
	row, err := outbox.AuditEvent(Source, outbox.Meta{TenantID: tx.TenantID, MerchantID: merchantID, CorrelationID: m.CorrelationID},
		outbox.Audit{ActorType: p.Type, ActorID: p.ID, ClientIP: m.ClientIP, Action: action, Subject: subject, SubjectID: id, Details: details})
	if err != nil {
		return err
	}
	return tx.AppendOutbox(ctx, row)
}

// ownerOf returns the merchant of a row, or 404 named after what the caller asked for.
func ownerOf(ctx context.Context, tx store.Tx, query, id, what string) (string, error) {
	var merchant string
	err := tx.QueryRow(ctx, query, id).Scan(&merchant)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", notFound(what)
	}
	return merchant, err
}

func page(limit int) int {
	switch {
	case limit <= 0:
		return defaultListPage
	case limit > maxListPage:
		return maxListPage
	}
	return limit
}
