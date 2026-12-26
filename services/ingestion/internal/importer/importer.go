// Package importer holds the ingestion use cases: upload, dry run, commit, confirmation (Part 05
// §5.5 import lifecycle; WF-06..08). It owns the rules; store, parse, objectstore and outbox are its
// adapters.
package importer

import (
	"context"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"slices"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/libs/go/objectstore"
	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
	"github.com/majhar-nayem/commerce-os/libs/go/records/profile"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/events"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/store"
)

// Errors the API maps onto HTTP problems.
var (
	ErrForbidden = errors.New("importer: forbidden")
	ErrNotFound  = errors.New("importer: not found")
	ErrTooLarge  = objectstore.ErrTooLarge
	ErrBusy      = errors.New("importer: too many imports in progress")
)

// InvalidError is a request the service refuses with a reason (HTTP 422).
type InvalidError struct{ Code, Detail string }

func (e *InvalidError) Error() string { return e.Code + ": " + e.Detail }

// ConflictError is a request that does not fit the import's current status (HTTP 409).
type ConflictError struct{ Status string }

func (e *ConflictError) Error() string { return "import is " + e.Status }

// Roles allowed to write and read imports and profiles. [OPEN: Part 13 permission matrix.]
var (
	WriteRoles = []string{"reconciler", "integrator", "admin"}
	ReadRoles  = []string{"viewer", "reconciler", "rule_author", "approver", "integrator", "admin"}
)

// PreviewErrors is how many row errors a dry run shows (WF-06 A3).
const PreviewErrors = 50

// Principal is the authenticated caller, as asserted by the gateway.
type Principal struct {
	TenantID string
	Type     string // user | api_key
	ID       string
	// For the audit log: the request it came with, and from where (empty when not known).
	CorrelationID string
	ClientIP      string
}

// Objects is the object store port.
type Objects interface {
	PutHashed(ctx context.Context, prefix string, r io.Reader, limit int64) (objectstore.Object, error)
	Open(ctx context.Context, key string) (io.ReadCloser, error)
	Put(ctx context.Context, key string, r io.Reader) (string, error)
}

// Service runs the use cases. Create it with New.
type Service struct {
	Store          *store.Store
	Objects        Objects
	HashKey        []byte // master key; each tenant gets its own key derived from it
	MaxUploadBytes int64
	Log            *slog.Logger
	slots          chan struct{}
}

// New returns a service that runs at most maxConcurrent imports at once: each holds a database
// transaction and streams a file, so the limit bounds memory, connections and disk I/O.
func New(st *store.Store, objects Objects, hashKey []byte, maxUploadBytes int64, maxConcurrent int, log *slog.Logger) *Service {
	return &Service{Store: st, Objects: objects, HashKey: hashKey, MaxUploadBytes: maxUploadBytes, Log: log,
		slots: make(chan struct{}, max(1, maxConcurrent))}
}

// acquire takes an import slot or answers ErrBusy at once (HTTP 503 with Retry-After): queueing
// requests that hold open uploads would only move the exhaustion elsewhere.
func (s *Service) acquire() (func(), error) {
	select {
	case s.slots <- struct{}{}:
		return func() { <-s.slots }, nil
	default:
		return nil, ErrBusy
	}
}

// UploadRequest is one file upload (POST /v1/imports).
type UploadRequest struct {
	AccountID      string
	ProfileID      string
	ProfileVersion int // 0 = latest
	FileName       string
	Body           io.Reader
	DryRun         bool
	CorrelationID  string
}

// Result describes an import after a use case, plus what a dry run or a failure produced.
type Result struct {
	Import      *store.Import
	DuplicateOf string
	FileError   *parse.FileError
	DryRun      *parse.Summary
	Preview     []parse.RowError
}

// Account kinds each source kind may be imported into.
var accountKinds = map[profile.SourceKind][]string{
	profile.Orders:               {"order_source"},
	profile.ProviderTransactions: {"psp", "wallet"},
	profile.Payouts:              {"psp", "wallet"},
	profile.BankStatement:        {"bank"},
}

// audit records what a person or a key did, in the transaction that does it (WF-15).
func audit(ctx context.Context, tx store.Tx, p Principal, merchantID, action, subject, id string, details map[string]any) error {
	row, err := events.Audit(events.Meta{TenantID: tx.TenantID, MerchantID: merchantID, CorrelationID: p.CorrelationID},
		outbox.Audit{ActorType: p.Type, ActorID: p.ID, ClientIP: p.ClientIP, Action: action, Subject: subject, SubjectID: id, Details: details})
	if err != nil {
		return err
	}
	return tx.AppendOutbox(ctx, row)
}

// auditImport records a decision about an import with where it left it.
func auditImport(ctx context.Context, tx store.Tx, p Principal, action string, imp store.Import) error {
	return audit(ctx, tx, p, imp.MerchantID, action, "import", imp.ID, map[string]any{"account_id": imp.AccountID,
		"source_kind": imp.SourceKind, "status": imp.Status, "failure_code": imp.FailureCode, "rows": imp.RowsTotal, "errors": imp.ErrorCount})
}

type loaded struct {
	account store.Account
	version store.ProfileVersion
	def     *profile.Definition
}

// load checks the account, the profile and the caller's role in one read transaction. A caller
// with no role on the account's merchant gets ErrNotFound, so other merchants' accounts do not
// reveal that they exist; a caller with a lesser role gets ErrForbidden. The account and profile
// must fit only for write, which processes a file; reading an old import must keep working after
// its account is disabled.
func (s *Service) load(ctx context.Context, p Principal, accountID, profileID string, version int, roles []string, write bool) (loaded, error) {
	if _, err := uuid.Parse(accountID); err != nil {
		return loaded{}, &InvalidError{Code: "invalid_account_id", Detail: "account_id must be a UUID"}
	}
	builtIn := profileID == "" // an import of the commerceos connector has no profile
	if _, err := uuid.Parse(profileID); err != nil && !builtIn {
		return loaded{}, &InvalidError{Code: "invalid_profile_id", Detail: "profile_id must be a UUID"}
	}
	var l loaded
	err := s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		acc, err := tx.GetAccount(ctx, accountID)
		if errors.Is(err, store.ErrNotFound) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		ok, err := tx.HasRole(ctx, p.Type, p.ID, acc.MerchantID, roles)
		if err != nil {
			return err
		}
		if !ok {
			if canRead, err := tx.HasRole(ctx, p.Type, p.ID, acc.MerchantID, ReadRoles); err != nil {
				return err
			} else if canRead {
				return ErrForbidden
			}
			return ErrNotFound
		}
		if write && !acc.Active {
			return &InvalidError{Code: "account_disabled", Detail: "the account is disabled"}
		}
		if builtIn {
			l = loaded{account: acc}
			return nil
		}
		if write && acc.Provider == StoreProvider && acc.Kind == "order_source" {
			return &InvalidError{Code: "account_is_built_in", Detail: "the store's own orders arrive by themselves; nothing can be imported into their account"}
		}
		pv, err := tx.GetProfileVersion(ctx, profileID, version)
		if errors.Is(err, store.ErrNotFound) {
			return &InvalidError{Code: "unknown_profile", Detail: "no such CSV profile version"}
		}
		if err != nil {
			return err
		}
		def, err := profile.Parse(pv.Definition)
		if err != nil { // stored profiles were validated on write; this is a corrupt row
			return fmt.Errorf("importer: stored profile %s v%d: %w", pv.ProfileID, pv.Version, err)
		}
		if write && !slices.Contains(accountKinds[def.SourceKind], acc.Kind) {
			return &InvalidError{Code: "account_kind_mismatch",
				Detail: fmt.Sprintf("a %s profile cannot import into a %s account", def.SourceKind, acc.Kind)}
		}
		l = loaded{account: acc, version: pv, def: def}
		return nil
	})
	return l, err
}

// tenantKey derives the tenant's hashing key (HKDF-SHA256), so the same customer reference hashes
// differently in different tenants and one tenant's hashes cannot be matched against another's.
func (s *Service) tenantKey(tenantID string) ([]byte, error) {
	return hkdf.Key(sha256.New, s.HashKey, nil, "commerceos/ingestion/hash/v1/"+tenantID, 32)
}

func (s *Service) parseOptions(tenantID string, l loaded) (parse.Options, error) {
	key, err := s.tenantKey(tenantID)
	if err != nil {
		return parse.Options{}, err
	}
	return parse.Options{Profile: l.def, AccountID: l.account.ID, AccountCurrency: l.account.Currency,
		HashKey: key}, nil
}

// Upload stores the raw file, records the import and processes it (WF-06 steps 1-4). A dry run
// parses the body without storing or committing anything (WF-06 A3).
func (s *Service) Upload(ctx context.Context, p Principal, req UploadRequest) (Result, error) {
	if req.ProfileID == "" {
		return Result{}, &InvalidError{Code: "invalid_profile_id", Detail: "profile_id must be a UUID"}
	}
	l, err := s.load(ctx, p, req.AccountID, req.ProfileID, req.ProfileVersion, WriteRoles, true)
	if err != nil {
		return Result{}, err
	}
	if req.DryRun { // parses while receiving, so it holds a slot for the whole upload
		release, err := s.acquire()
		if err != nil {
			return Result{}, err
		}
		defer release()
		return s.dryRun(p.TenantID, req.Body, l)
	}
	// Receive the whole file before taking an import slot: a slow client then holds a connection
	// and a temporary file (bounded by the HTTP layer's rate floor), never a slot.
	obj, err := s.Objects.PutHashed(ctx, "raw/"+p.TenantID, req.Body, s.MaxUploadBytes)
	if err != nil {
		return Result{}, err
	}
	release, err := s.acquire()
	if err != nil {
		return Result{}, err
	}
	defer release()
	id, err := uuid.NewV7()
	if err != nil {
		return Result{}, err
	}
	imp := store.Import{
		ID: id.String(), MerchantID: l.account.MerchantID, AccountID: l.account.ID, Source: "file_upload",
		SourceKind: string(l.def.SourceKind), Status: "received", FileSHA256: obj.SHA256, FileName: req.FileName,
		FileSize: obj.Size, RawObjectURI: obj.Key, ProfileID: l.version.ProfileID,
		ProfileVersion: l.version.Version, RequestedBy: p.Type + ":" + p.ID,
	}
	var duplicateOf string
	err = s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		dup, found, err := tx.CommittedDuplicate(ctx, imp.AccountID, imp.SourceKind, imp.FileSHA256)
		if err != nil {
			return err
		}
		if found { // the same file is committed once; re-uploading it is a no-op (WF-06)
			imp.Status, duplicateOf = "rejected_duplicate", dup
		}
		if err := tx.InsertImport(ctx, imp); err != nil {
			return err
		}
		return audit(ctx, tx, p, imp.MerchantID, "import.uploaded", "import", imp.ID, map[string]any{"account_id": imp.AccountID,
			"source_kind": imp.SourceKind, "file_sha256": hex.EncodeToString(imp.FileSHA256), "profile_id": imp.ProfileID,
			"profile_version": imp.ProfileVersion, "status": imp.Status})
	})
	if err != nil {
		return Result{}, err
	}
	if duplicateOf != "" {
		return Result{Import: &imp, DuplicateOf: duplicateOf}, nil
	}
	return s.process(ctx, p, imp.ID, l, uploaded, req.CorrelationID)
}

func (s *Service) dryRun(tenantID string, body io.Reader, l loaded) (Result, error) {
	var preview []parse.RowError
	if s.MaxUploadBytes > 0 { // the same limit as a real upload: never report on a truncated file
		body = &capped{r: body, left: s.MaxUploadBytes}
	}
	opts, err := s.parseOptions(tenantID, l)
	if err != nil {
		return Result{}, err
	}
	sum, err := parse.Read(body, opts,
		func(*parse.Record) error { return nil },
		func(e parse.RowError) error {
			if len(preview) < PreviewErrors {
				preview = append(preview, e)
			}
			return nil
		})
	var fe *parse.FileError
	if errors.As(err, &fe) {
		return Result{FileError: fe}, nil
	}
	if err != nil {
		return Result{}, err
	}
	return Result{DryRun: &sum, Preview: preview}, nil
}

// Confirm commits an import that waits because its error rate exceeded the profile threshold.
func (s *Service) Confirm(ctx context.Context, p Principal, importID, correlationID string) (Result, error) {
	imp, l, err := s.forImport(ctx, p, importID, WriteRoles, true)
	if err != nil {
		return Result{}, err
	}
	release, err := s.acquire()
	if err != nil {
		return Result{}, err
	}
	defer release()
	if imp.Status != "awaiting_confirmation" {
		return Result{}, &ConflictError{Status: imp.Status}
	}
	return s.process(ctx, p, importID, l, confirmed, correlationID)
}

// Retry processes an import left in "received": its request ended before the commit (a crash or a
// lost connection rolls the commit back, so nothing is half-written).
func (s *Service) Retry(ctx context.Context, p Principal, importID, correlationID string) (Result, error) {
	imp, l, err := s.forImport(ctx, p, importID, WriteRoles, true)
	if err != nil {
		return Result{}, err
	}
	release, err := s.acquire()
	if err != nil {
		return Result{}, err
	}
	defer release()
	if imp.Status != "received" {
		return Result{}, &ConflictError{Status: imp.Status}
	}
	return s.process(ctx, p, importID, l, retried, correlationID)
}

// Reject ends a waiting import as failed, at the user's request.
func (s *Service) Reject(ctx context.Context, p Principal, importID, correlationID string) (Result, error) {
	if _, _, err := s.forImport(ctx, p, importID, WriteRoles, false); err != nil {
		return Result{}, err
	}
	var out store.Import
	err := s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		cur, err := tx.GetImport(ctx, importID, true)
		if err != nil {
			return err
		}
		if cur.Status != "awaiting_confirmation" {
			return &ConflictError{Status: cur.Status}
		}
		counts := store.Counts{Rows: cur.RowsTotal, Errors: cur.ErrorCount}
		if err := s.fail(ctx, tx, cur, "rejected_by_user", counts, correlationID); err != nil {
			return err
		}
		if out, err = tx.GetImport(ctx, importID, false); err != nil {
			return err
		}
		return auditImport(ctx, tx, p, "import.rejected", out)
	})
	if err != nil {
		return Result{}, err
	}
	return Result{Import: &out}, nil
}

// Get returns an import the caller may read.
func (s *Service) Get(ctx context.Context, p Principal, importID string) (store.Import, error) {
	imp, _, err := s.forImport(ctx, p, importID, ReadRoles, false)
	return imp, err
}

// Errors pages through an import's row errors.
func (s *Service) Errors(ctx context.Context, p Principal, importID string, afterRow, limit int) ([]store.StoredError, error) {
	if _, _, err := s.forImport(ctx, p, importID, ReadRoles, false); err != nil {
		return nil, err
	}
	var out []store.StoredError
	err := s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		var err error
		out, err = tx.ListErrors(ctx, importID, afterRow, limit)
		return err
	})
	return out, err
}

// forImport loads an import with its account and profile version, checking the caller's role as
// load does.
func (s *Service) forImport(ctx context.Context, p Principal, importID string, roles []string, write bool) (store.Import, loaded, error) {
	if _, err := uuid.Parse(importID); err != nil {
		return store.Import{}, loaded{}, ErrNotFound
	}
	var imp store.Import
	err := s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		var err error
		imp, err = tx.GetImport(ctx, importID, false)
		if errors.Is(err, store.ErrNotFound) {
			return ErrNotFound
		}
		return err
	})
	if err != nil {
		return store.Import{}, loaded{}, err
	}
	l, err := s.load(ctx, p, imp.AccountID, imp.ProfileID, imp.ProfileVersion, roles, write)
	return imp, l, err
}

// capped reads at most left bytes and fails with ErrTooLarge if there is more.
type capped struct {
	r    io.Reader
	left int64
}

func (c *capped) Read(p []byte) (int, error) {
	if c.left < 0 {
		return 0, ErrTooLarge
	}
	if int64(len(p)) > c.left+1 {
		p = p[:c.left+1]
	}
	n, err := c.r.Read(p)
	if c.left -= int64(n); c.left < 0 {
		return 0, ErrTooLarge
	}
	return n, err
}
