package store

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// Account is a provider, order-source or bank account from the tenancy replica (db/shared 0001).
type Account struct {
	ID         string
	MerchantID string
	Provider   string
	Kind       string // psp | wallet | bank | order_source
	Currency   string // empty when the account is not single-currency
	Active     bool
}

// GetAccount reads an account visible to the tenant.
func (tx Tx) GetAccount(ctx context.Context, id string) (Account, error) {
	var a Account
	var currency *string
	var status string
	err := tx.QueryRow(ctx, `
		SELECT id::text, merchant_id::text, provider, account_kind, currency, status
		  FROM replica_provider_accounts WHERE id = $1`, id).
		Scan(&a.ID, &a.MerchantID, &a.Provider, &a.Kind, &currency, &status)
	if err != nil {
		return Account{}, notFound(err)
	}
	if currency != nil {
		a.Currency = *currency
	}
	a.Active = status == "active"
	return a, nil
}

// HasRole reports whether a principal holds one of the roles, tenant-wide or for the merchant
// (replica of platform role bindings; revoked bindings never count).
func (tx Tx) HasRole(ctx context.Context, principalType, principalID, merchantID string, roles []string) (bool, error) {
	var ok bool
	err := tx.QueryRow(ctx, `
		SELECT EXISTS (
		  SELECT 1 FROM replica_role_bindings
		   WHERE principal_type = $1 AND principal_id = $2::uuid AND NOT revoked
		     AND role = ANY($3) AND (merchant_id IS NULL OR merchant_id = $4::uuid))`,
		principalType, principalID, roles, nullIfEmpty(merchantID)).Scan(&ok)
	return ok, err
}

// HasAnyRole reports whether a principal holds one of the roles anywhere in the tenant.
func (tx Tx) HasAnyRole(ctx context.Context, principalType, principalID string, roles []string) (bool, error) {
	var ok bool
	err := tx.QueryRow(ctx, `
		SELECT EXISTS (
		  SELECT 1 FROM replica_role_bindings
		   WHERE principal_type = $1 AND principal_id = $2::uuid AND NOT revoked AND role = ANY($3))`,
		principalType, principalID, roles).Scan(&ok)
	return ok, err
}

// ProfileVersion is one immutable version of a CSV profile, built-in (TenantOwned false) or the
// tenant's own.
type ProfileVersion struct {
	ProfileID   string
	Version     int
	Name        string
	Provider    string
	SourceKind  string
	TenantOwned bool
	Definition  []byte
	Hash        []byte
}

// GetProfileVersion reads a profile version; version 0 means the latest.
func (tx Tx) GetProfileVersion(ctx context.Context, profileID string, version int) (ProfileVersion, error) {
	var p ProfileVersion
	err := tx.QueryRow(ctx, `
		SELECT p.id::text, v.version, p.name, p.provider, p.source_kind, p.tenant_id IS NOT NULL,
		       v.definition::text, v.definition_hash
		  FROM csv_profiles p JOIN csv_profile_versions v ON v.profile_id = p.id
		 WHERE p.id = $1 AND ($2 = 0 OR v.version = $2)
		 ORDER BY v.version DESC LIMIT 1`, profileID, version).
		Scan(&p.ProfileID, &p.Version, &p.Name, &p.Provider, &p.SourceKind, &p.TenantOwned, &p.Definition, &p.Hash)
	return p, notFound(err)
}

// ListProfiles returns the latest version of every profile the tenant can use.
func (tx Tx) ListProfiles(ctx context.Context) ([]ProfileVersion, error) {
	rows, err := tx.Query(ctx, `
		SELECT DISTINCT ON (p.id) p.id::text, v.version, p.name, p.provider, p.source_kind,
		       p.tenant_id IS NOT NULL, v.definition::text, v.definition_hash
		  FROM csv_profiles p JOIN csv_profile_versions v ON v.profile_id = p.id
		 ORDER BY p.id, v.version DESC`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (ProfileVersion, error) {
		var p ProfileVersion
		err := r.Scan(&p.ProfileID, &p.Version, &p.Name, &p.Provider, &p.SourceKind, &p.TenantOwned, &p.Definition, &p.Hash)
		return p, err
	})
}

// ErrConflict is returned when a name or version is already taken.
var ErrConflict = errorString("store: conflict")

type errorString string

func (e errorString) Error() string { return string(e) }

// CreateProfile stores a tenant profile with its first version. The definition hash is computed in
// SQL from the jsonb text, exactly as for built-in profiles (migration 0002).
func (tx Tx) CreateProfile(ctx context.Context, id, name, provider, sourceKind string, definition []byte, createdBy string) error {
	if _, err := tx.Exec(ctx, `
		INSERT INTO csv_profiles (id, tenant_id, name, provider, source_kind)
		VALUES ($1, app_current_tenant(), $2, $3, $4)`, id, name, provider, sourceKind); err != nil {
		if isUniqueViolation(err, "") {
			return ErrConflict
		}
		return err
	}
	_, err := tx.Exec(ctx, `
		INSERT INTO csv_profile_versions (profile_id, version, tenant_id, definition, definition_hash, created_by)
		VALUES ($1, 1, app_current_tenant(), $2::jsonb, sha256(convert_to($2::jsonb::text, 'UTF8')), $3)`,
		id, string(definition), createdBy)
	return err
}

// AddProfileVersion stores the next version of a tenant profile. Two writers racing for the same
// version number collide on the primary key and one gets ErrConflict.
func (tx Tx) AddProfileVersion(ctx context.Context, profileID string, definition []byte, createdBy string) (int, error) {
	var version int
	err := tx.QueryRow(ctx, `
		INSERT INTO csv_profile_versions (profile_id, version, tenant_id, definition, definition_hash, created_by)
		SELECT p.id, coalesce((SELECT max(version) FROM csv_profile_versions WHERE profile_id = p.id), 0) + 1,
		       p.tenant_id, $2::jsonb, sha256(convert_to($2::jsonb::text, 'UTF8')), $3
		  FROM csv_profiles p WHERE p.id = $1 AND p.tenant_id = app_current_tenant()
		RETURNING version`, profileID, string(definition), createdBy).Scan(&version)
	if isUniqueViolation(err, "") {
		return 0, ErrConflict
	}
	return version, notFound(err)
}

func nullIfEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}
