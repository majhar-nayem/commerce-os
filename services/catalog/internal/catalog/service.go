package catalog

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/store"
)

// Service runs the catalog use cases.
type Service struct {
	Store *store.Store
	Log   *slog.Logger
}

// Roles that may change the catalog (platform migration 0003: merchandiser manages catalog, prices and
// promotions). Reading needs any role on the merchant.
var writeRoles = []string{"admin", "merchandiser"}

// access checks what the principal may do with a merchant's catalog. Someone with no role on the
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
		return forbidden("changing the catalog needs the merchandiser or admin role for this merchant")
	}
	switch status, err := tx.MerchantStatus(ctx, merchantID); {
	case err != nil:
		return err
	case status == "":
		return notFound("merchant")
	case status != "active":
		return conflict("merchant_inactive", "the merchant is %s: its catalog cannot change", status)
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

// changedColumns makes an UPDATE return the names of those columns that it gave another value. The audit
// log says which fields an edit changed, never what somebody wrote in them.
func changedColumns(columns ...string) string {
	cases := make([]string, len(columns))
	for i, c := range columns {
		cases[i] = fmt.Sprintf("CASE WHEN old.%[1]s::text IS DISTINCT FROM new.%[1]s::text THEN '%[1]s' END", c)
	}
	return " RETURNING array_remove(ARRAY[" + strings.Join(cases, ", ") + "], NULL)"
}

// canonical parses an id the caller sent; anything that is not a UUID names nothing.
func canonical(id, what string) (string, error) {
	u, err := uuid.Parse(id)
	if err != nil {
		return "", notFound(what)
	}
	return u.String(), nil
}

// productMerchant returns the merchant of a product, or 404.
func productMerchant(ctx context.Context, tx store.Tx, id string) (string, error) {
	var merchant string
	err := tx.QueryRow(ctx, `SELECT merchant_id::text FROM products WHERE id = $1::uuid`, id).Scan(&merchant)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", notFound("product")
	}
	return merchant, err
}

// begin opens a change to a product: it checks the caller may change the product's catalog, then
// locks the product and moves it to the next version, but only from the version the caller read
// (optimistic concurrency). It returns the product's status before the change.
//
// what names the resource the caller addressed, so a refusal never says more than the caller asked about.
func begin(ctx context.Context, tx store.Tx, p Principal, id string, version int64, what string) (merchant, status string, err error) {
	if merchant, err = productMerchant(ctx, tx, id); err != nil {
		var e *Error
		if errors.As(err, &e) {
			err = notFound(what)
		}
		return "", "", err
	}
	if err = access(ctx, tx, p, merchant, what, true); err != nil {
		return "", "", err
	}
	if version < 1 {
		return "", "", invalid("version is required: send the version you last read")
	}
	err = tx.QueryRow(ctx, `
		UPDATE products SET version = version + 1, updated_at = now()
		 WHERE id = $1::uuid AND version = $2
		RETURNING status`, id, version).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		var current int64
		if err := tx.QueryRow(ctx, `SELECT version FROM products WHERE id = $1::uuid`, id).Scan(&current); err != nil {
			return "", "", err
		}
		e := conflict("version_conflict", "the product changed since version %d: read it again", version)
		e.Extra = map[string]any{"current_version": current}
		return "", "", e
	}
	return merchant, status, err
}

// lockProducts moves products to their next version, in id order so that two changes touching the
// same products cannot deadlock. Used when a category change alters products the caller did not name.
func lockProducts(ctx context.Context, tx store.Tx, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := tx.Exec(ctx, `
		WITH locked AS (SELECT id FROM products WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE)
		UPDATE products p SET version = p.version + 1, updated_at = now() FROM locked WHERE p.id = locked.id`, ids)
	return err
}

// Classify turns a database refusal into the caller's error. Deferred checks (INV-CAT-3, category
// parents and children) fail at commit, so this applies to the whole transaction's error, not only to
// the statement that caused it. Anything else is returned unchanged (an internal error).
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
	case "variants_tenant_id_merchant_id_sku_key":
		return conflict("sku_taken", "another variant of this merchant has that SKU (SKUs ignore letter case)")
	case "variants_tenant_id_product_id_option_key_key":
		return conflict("duplicate_options", "another variant of this product has the same option values")
	case "products_tenant_id_merchant_id_handle_key", "products_handle_key":
		return conflict("handle_taken", "another product of this merchant has that handle")
	case "categories_path_check":
		return invalid("a category path has at most 8 levels")
	case "categories_tenant_id_merchant_id_path_key":
		return conflict("category_path_taken", "another category of this merchant has that path")
	case "product_categories_tenant_id_category_id_fkey":
		return invalid("unknown category")
	case "media_tenant_id_product_id_position_key":
		return invalid("media positions must be unique")
	}
	switch msg := pg.Message; {
	case strings.Contains(msg, "must have at least one active variant"):
		return conflict("no_active_variant", "a published product needs at least one active variant: "+
			"add or reactivate one, or archive the product first")
	case strings.Contains(msg, "has no parent"):
		return invalid("the parent category does not exist")
	case strings.Contains(msg, "still has children"):
		return conflict("category_has_children", "move or delete the category's children first")
	case strings.Contains(msg, "does not belong to the merchant"):
		return invalid("unknown category")
	case strings.Contains(msg, "is not a variant of product"):
		return invalid("media can only belong to a variant of the same product")
	case strings.Contains(msg, "option values; its product has"):
		return invalid("a variant needs one value per product option")
	}
	return err
}
