package importer

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/libs/go/records/profile"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/store"
)

// ProfileRoles may create and version tenant CSV profiles: they change how money is read.
var ProfileRoles = []string{"integrator", "admin"}

var (
	profileName     = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{1,79}$`)
	profileProvider = regexp.MustCompile(`^[a-z0-9_]{2,40}$`)
)

// maxProfileBytes bounds a profile definition; real ones are a few hundred bytes.
const maxProfileBytes = 64 << 10

func (s *Service) requireTenantRole(ctx context.Context, tx store.Tx, p Principal, roles []string) error {
	ok, err := tx.HasRole(ctx, p.Type, p.ID, "", roles) // tenant-wide bindings only
	if err != nil {
		return err
	}
	if !ok {
		return ErrForbidden
	}
	return nil
}

// ListProfiles returns the built-in and tenant profiles, latest versions.
func (s *Service) ListProfiles(ctx context.Context, p Principal) ([]store.ProfileVersion, error) {
	var out []store.ProfileVersion
	err := s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		ok, err := tx.HasAnyRole(ctx, p.Type, p.ID, ReadRoles)
		if err != nil {
			return err
		}
		if !ok {
			return ErrForbidden
		}
		out, err = tx.ListProfiles(ctx)
		return err
	})
	return out, err
}

// validateDefinition parses a definition and returns it re-encoded, so only known fields are stored.
func validateDefinition(raw []byte) (*profile.Definition, []byte, error) {
	if len(raw) > maxProfileBytes {
		return nil, nil, &InvalidError{Code: "profile_too_large", Detail: "a profile definition is at most 64 KiB"}
	}
	def, err := profile.Parse(raw)
	if err != nil {
		return nil, nil, &InvalidError{Code: "invalid_profile", Detail: err.Error()}
	}
	canonical, err := json.Marshal(def)
	if err != nil {
		return nil, nil, err
	}
	return def, canonical, nil
}

// auditProfile records a change of how files are read. Profiles belong to the tenant, not to a merchant.
func auditProfile(ctx context.Context, tx store.Tx, p Principal, action string, v store.ProfileVersion) error {
	return audit(ctx, tx, p, "", action, "csv_profile", v.ProfileID, map[string]any{"version": v.Version, "source_kind": v.SourceKind,
		"definition_sha256": hex.EncodeToString(v.Hash)})
}

// CreateProfile stores a new tenant profile at version 1.
func (s *Service) CreateProfile(ctx context.Context, p Principal, name, provider string, definition []byte) (store.ProfileVersion, error) {
	if !profileName.MatchString(name) {
		return store.ProfileVersion{}, &InvalidError{Code: "invalid_name", Detail: "name must match ^[a-z0-9][a-z0-9_-]{1,79}$"}
	}
	if !profileProvider.MatchString(provider) {
		return store.ProfileVersion{}, &InvalidError{Code: "invalid_provider", Detail: "provider must match ^[a-z0-9_]{2,40}$"}
	}
	def, canonical, err := validateDefinition(definition)
	if err != nil {
		return store.ProfileVersion{}, err
	}
	id, err := uuid.NewV7()
	if err != nil {
		return store.ProfileVersion{}, err
	}
	var out store.ProfileVersion
	err = s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		if err := s.requireTenantRole(ctx, tx, p, ProfileRoles); err != nil {
			return err
		}
		if err := tx.CreateProfile(ctx, id.String(), name, provider, string(def.SourceKind), canonical, p.Type+":"+p.ID); err != nil {
			if errors.Is(err, store.ErrConflict) {
				return &ConflictError{Status: "a profile with this name exists"}
			}
			return err
		}
		if out, err = tx.GetProfileVersion(ctx, id.String(), 1); err != nil {
			return err
		}
		return auditProfile(ctx, tx, p, "csv_profile.created", out)
	})
	return out, err
}

// AddProfileVersion stores the next version of a tenant profile. Imports keep the version they
// were parsed with, so a new version never changes committed data.
func (s *Service) AddProfileVersion(ctx context.Context, p Principal, profileID string, definition []byte) (store.ProfileVersion, error) {
	if _, err := uuid.Parse(profileID); err != nil {
		return store.ProfileVersion{}, ErrNotFound
	}
	def, canonical, err := validateDefinition(definition)
	if err != nil {
		return store.ProfileVersion{}, err
	}
	var out store.ProfileVersion
	err = s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		if err := s.requireTenantRole(ctx, tx, p, ProfileRoles); err != nil {
			return err
		}
		cur, err := tx.GetProfileVersion(ctx, profileID, 0)
		if errors.Is(err, store.ErrNotFound) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if !cur.TenantOwned {
			return &InvalidError{Code: "builtin_profile", Detail: "built-in profiles cannot be changed; create a tenant profile"}
		}
		if cur.SourceKind != string(def.SourceKind) {
			return &InvalidError{Code: "source_kind_changed", Detail: "a new version must keep the profile's source kind"}
		}
		v, err := tx.AddProfileVersion(ctx, profileID, canonical, p.Type+":"+p.ID)
		if errors.Is(err, store.ErrConflict) {
			return &ConflictError{Status: "another version was added concurrently"}
		}
		if err != nil {
			return err
		}
		if out, err = tx.GetProfileVersion(ctx, profileID, v); err != nil {
			return err
		}
		return auditProfile(ctx, tx, p, "csv_profile.version_added", out)
	})
	return out, err
}
