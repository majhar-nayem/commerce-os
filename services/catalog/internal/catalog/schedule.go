package catalog

import (
	"context"
	"errors"

	"github.com/majhar-nayem/commerce-os/services/catalog/internal/store"
)

const dueBatch = 100

// scheduleMeta marks events the schedule caused rather than a request.
var scheduleMeta = Meta{CorrelationID: "catalog-schedule"}

// PublishDue publishes scheduled products whose time has come (WF-28 A5), and returns how many it
// handled. Each is published in its own tenant transaction as app_rw, with the same checks as a
// publish request; a product that no longer has an active variant goes back to draft instead, with an
// event saying so. Several instances may run: a product another instance handled first is skipped.
func (s *Service) PublishDue(ctx context.Context) (int, error) {
	due, err := s.Store.DueToPublish(ctx, dueBatch)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, d := range due {
		if ctx.Err() != nil {
			return n, ctx.Err()
		}
		err := s.Store.InTenant(ctx, d.TenantID, func(tx store.Tx) error {
			return publishScheduled(ctx, tx, d.ProductID, "published", TypeProductPublish)
		})
		var refusal *Error
		if errors.As(Classify(err), &refusal) && refusal.Code == "no_active_variant" {
			s.Log.Warn("scheduled product has no active variant; returned to draft",
				"tenant_id", d.TenantID, "product_id", d.ProductID)
			err = s.Store.InTenant(ctx, d.TenantID, func(tx store.Tx) error {
				return publishScheduled(ctx, tx, d.ProductID, "draft", TypeProductUpdated)
			})
		}
		if err != nil {
			s.Log.Error("publishing a scheduled product failed", "tenant_id", d.TenantID, "product_id", d.ProductID, "error", err)
			continue
		}
		n++
	}
	return n, nil
}

func publishScheduled(ctx context.Context, tx store.Tx, id, to, typ string) error {
	// The due list joins active merchants; a merchant suspended since then is skipped here without a
	// write, and its products wait for it to become active again.
	merchant, err := productMerchant(ctx, tx, id)
	var gone *Error
	if errors.As(err, &gone) {
		return nil
	}
	if err != nil {
		return err
	}
	if status, err := tx.MerchantStatus(ctx, merchant); err != nil || status != "active" {
		return err
	}
	tag, err := tx.Exec(ctx, `
		UPDATE products SET status = $2, publish_at = NULL, version = version + 1, updated_at = now()
		 WHERE id = $1::uuid AND status = 'scheduled' AND publish_at <= now()`, id, to)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return nil // handled by another instance, or rescheduled meanwhile
	}
	_, err = reload(ctx, tx, scheduleMeta, id, event{typ: typ})
	return err
}
