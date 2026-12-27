// Package httpapi is the ingestion service's HTTP adapter (Part 06 §6.3 Ingestion API). Identity is
// asserted by the API gateway in headers until the platform service exists [OPEN: verify a signed
// gateway assertion or mTLS]; a shared gateway token keeps the service from trusting a direct caller.
package httpapi

import (
	"context"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/importer"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/store"
)

// Readiness reports whether dependencies are up.
type Readiness func(ctx context.Context) error

// API serves the ingestion endpoints.
type API struct {
	Service      *importer.Service
	GatewayToken string // required in X-Gateway-Token when set
	Ready        Readiness
	Log          *slog.Logger
}

// Handler returns the routes.
func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("GET /readyz", a.readyz)
	mux.Handle("POST /v1/imports", a.auth(a.upload))
	mux.Handle("GET /v1/imports/{id}", a.auth(a.getImport))
	mux.Handle("GET /v1/imports/{id}/errors", a.auth(a.listErrors))
	mux.Handle("POST /v1/imports/{id}/confirm", a.auth(a.transition(a.Service.Confirm)))
	mux.Handle("POST /v1/imports/{id}/reject", a.auth(a.transition(a.Service.Reject)))
	mux.Handle("POST /v1/imports/{id}/retry", a.auth(a.transition(a.Service.Retry)))
	mux.Handle("GET /v1/records/{id}", a.auth(a.getRecord))
	mux.Handle("GET /v1/csv-profiles", a.auth(a.listProfiles))
	mux.Handle("POST /v1/csv-profiles", a.auth(a.createProfile))
	mux.Handle("POST /v1/csv-profiles/{id}/versions", a.auth(a.addProfileVersion))
	return mux
}

func (a *API) readyz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := a.Ready(ctx); err != nil {
		a.Log.Warn("not ready", "error", err)
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type call struct {
	principal   importer.Principal
	correlation string
}

type handler func(w http.ResponseWriter, r *http.Request, c call)

// auth reads the gateway-asserted identity. Every value must be well formed; nothing defaults.
func (a *API) auth(h handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a.GatewayToken != "" &&
			subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Gateway-Token")), []byte(a.GatewayToken)) != 1 {
			problem(w, http.StatusUnauthorized, "unauthenticated", "the request did not come through the gateway")
			return
		}
		p := importer.Principal{
			TenantID: r.Header.Get("X-Tenant-Id"),
			Type:     r.Header.Get("X-Principal-Type"),
			ID:       r.Header.Get("X-Principal-Id"),
		}
		tenant, terr := uuid.Parse(p.TenantID)
		principal, perr := uuid.Parse(p.ID)
		if terr != nil || perr != nil || (p.Type != "user" && p.Type != "api_key") {
			problem(w, http.StatusUnauthorized, "unauthenticated", "missing or malformed identity headers")
			return
		}
		// Canonical form: the tenant id keys hashes and object paths, so "ABC…", "{abc…}" and
		// "urn:uuid:abc…" must all be the same tenant.
		p.TenantID, p.ID = tenant.String(), principal.String()
		corr := r.Header.Get("X-Correlation-Id")
		if u, err := uuid.Parse(corr); err != nil || len(corr) != 36 {
			corr = uuid.NewString()
		} else {
			corr = u.String()
		}
		w.Header().Set("X-Correlation-Id", corr)
		p.CorrelationID = corr
		if a.GatewayToken != "" { // only the gateway can say where a request came from
			p.ClientIP = outbox.AuditIP(r.Header.Get("X-Client-Ip"))
		}
		h(w, r, call{principal: p, correlation: corr})
	})
}

// problem writes an RFC 9457 problem document.
func problem(w http.ResponseWriter, status int, code, detail string, extra ...map[string]any) {
	body := map[string]any{"type": "https://commerceos.dev/problems/" + code, "title": http.StatusText(status),
		"status": status, "code": code, "detail": detail}
	for _, e := range extra {
		for k, v := range e {
			body[k] = v
		}
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// fail maps use-case errors onto problems; anything unexpected is logged and hidden.
func (a *API) fail(w http.ResponseWriter, r *http.Request, err error) {
	var inv *importer.InvalidError
	var conflict *importer.ConflictError
	var maxBytes *http.MaxBytesError
	switch {
	case errors.As(err, &inv):
		problem(w, http.StatusUnprocessableEntity, inv.Code, inv.Detail)
	case errors.As(err, &conflict):
		problem(w, http.StatusConflict, "conflict", conflict.Error())
	case errors.Is(err, importer.ErrNotFound):
		problem(w, http.StatusNotFound, "not_found", "no such resource")
	case errors.Is(err, importer.ErrForbidden):
		problem(w, http.StatusForbidden, "forbidden", "the caller lacks the role for this action")
	case errors.Is(err, importer.ErrTooLarge), errors.As(err, &maxBytes):
		problem(w, http.StatusRequestEntityTooLarge, "file_too_large",
			"the file exceeds the upload limit; split it by date range and upload the parts")
	case errors.Is(err, importer.ErrBusy):
		w.Header().Set("Retry-After", "5")
		problem(w, http.StatusServiceUnavailable, "busy", "too many imports are in progress; retry shortly")
	case errors.Is(err, errIdle):
		problem(w, http.StatusRequestTimeout, "upload_stalled", "the upload stopped sending data")
	case errors.Is(err, context.Canceled):
		// the client went away; the transaction rolled back and the import can be retried
	default:
		// Database errors can quote row values (a unique violation's key); log only their codes.
		var pg *pgconn.PgError
		if errors.As(err, &pg) {
			a.Log.Error("request failed", "method", r.Method, "path", r.URL.Path,
				"sqlstate", pg.Code, "constraint", pg.ConstraintName, "table", pg.TableName)
		} else {
			a.Log.Error("request failed", "method", r.Method, "path", r.URL.Path, "error", err)
		}
		problem(w, http.StatusInternalServerError, "internal", "the request failed; it is safe to retry")
	}
}

// importView is an import as the API returns it.
type importView struct {
	ID               string     `json:"id"`
	MerchantID       string     `json:"merchant_id"`
	AccountID        string     `json:"account_id"`
	Source           string     `json:"source"`
	SourceKind       string     `json:"source_kind"`
	Status           string     `json:"status"`
	FileName         string     `json:"file_name,omitempty"`
	FileSHA256       string     `json:"file_sha256,omitempty"`
	FileSizeBytes    int64      `json:"file_size_bytes"`
	ProfileID        string     `json:"profile_id,omitempty"`
	ProfileVersion   int        `json:"profile_version,omitempty"`
	RowsTotal        int        `json:"rows_total"`
	RecordsCreated   int        `json:"records_created"`
	RecordsUnchanged int        `json:"records_unchanged"`
	RecordsRevised   int        `json:"records_revised"`
	ErrorCount       int        `json:"error_count"`
	SnapshotHash     string     `json:"snapshot_hash,omitempty"`
	CommitSeq        *string    `json:"commit_seq,omitempty"` // int64 as a string, like money
	FailureCode      string     `json:"failure_code,omitempty"`
	DuplicateOf      string     `json:"duplicate_of,omitempty"`
	CreatedAt        time.Time  `json:"created_at"`
	CommittedAt      *time.Time `json:"committed_at,omitempty"`
}

func view(i store.Import) importView {
	v := importView{ID: i.ID, MerchantID: i.MerchantID, AccountID: i.AccountID, Source: i.Source,
		SourceKind: i.SourceKind, Status: i.Status, FileName: i.FileName, FileSHA256: hex.EncodeToString(i.FileSHA256),
		FileSizeBytes: i.FileSize, ProfileID: i.ProfileID, ProfileVersion: i.ProfileVersion,
		RowsTotal: i.RowsTotal, RecordsCreated: i.RecordsCreated, RecordsUnchanged: i.RecordsUnchanged,
		RecordsRevised: i.RecordsRevised, ErrorCount: i.ErrorCount, SnapshotHash: hex.EncodeToString(i.SnapshotHash),
		FailureCode: i.FailureCode, CreatedAt: i.CreatedAt, CommittedAt: i.CommittedAt}
	if i.CommitSeq != nil {
		s := strconv.FormatInt(*i.CommitSeq, 10)
		v.CommitSeq = &s
	}
	return v
}

type rowErrorView struct {
	Row        int               `json:"row"`
	ReasonCode string            `json:"reason_code"`
	Column     string            `json:"column,omitempty"`
	Detail     map[string]string `json:"detail,omitempty"`
}

func rowErrors(errs []parse.RowError) []rowErrorView {
	out := make([]rowErrorView, len(errs))
	for i, e := range errs {
		out[i] = rowErrorView{Row: e.Row, ReasonCode: e.ReasonCode, Column: e.Column, Detail: e.Detail}
	}
	return out
}

// upload reads a multipart form whose text fields come before the file part, so the file streams
// straight to the object store and is never buffered whole.
func (a *API) upload(w http.ResponseWriter, r *http.Request, c call) {
	if max := a.Service.MaxUploadBytes; max > 0 {
		r.Body = http.MaxBytesReader(w, r.Body, max+1<<20) // the form fields and part headers ride on top
	}
	r.Body = &idleReader{r: r.Body, rc: http.NewResponseController(w), idle: uploadIdle}
	mr, err := r.MultipartReader()
	if err != nil {
		problem(w, http.StatusBadRequest, "invalid_form", "expected multipart/form-data")
		return
	}
	req := importer.UploadRequest{CorrelationID: c.correlation}
	for req.Body == nil {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			problem(w, http.StatusBadRequest, "missing_file", "the form has no file part")
			return
		}
		if err != nil {
			a.fail(w, r, err)
			return
		}
		if part.FormName() == "file" {
			if req.FileName = part.FileName(); len(req.FileName) > 255 {
				problem(w, http.StatusBadRequest, "invalid_form", "the file name is longer than 255 bytes")
				return
			}
			req.Body = part
			continue
		}
		if err := readField(part, &req); err != nil {
			problem(w, http.StatusBadRequest, "invalid_form", err.Error())
			return
		}
	}
	res, err := a.Service.Upload(r.Context(), c.principal, req)
	if err != nil {
		a.fail(w, r, err)
		return
	}
	switch {
	case res.DryRun != nil:
		writeJSON(w, http.StatusOK, map[string]any{"dry_run": true, "rows_total": res.DryRun.Rows,
			"records": res.DryRun.Records, "error_count": res.DryRun.Errors, "errors": rowErrors(res.Preview)})
	case res.FileError != nil && res.Import == nil: // dry run of an unreadable file
		problem(w, http.StatusUnprocessableEntity, res.FileError.Code, res.FileError.Detail,
			map[string]any{"missing_headers": res.FileError.Missing, "unexpected_headers": res.FileError.Unexpected})
	default:
		v := view(*res.Import)
		v.DuplicateOf = res.DuplicateOf
		status := http.StatusCreated
		if res.DuplicateOf != "" {
			status = http.StatusOK
		}
		body := map[string]any{"import": v}
		if fe := res.FileError; fe != nil {
			body["file_error"] = map[string]any{"code": fe.Code, "detail": fe.Detail,
				"missing_headers": fe.Missing, "unexpected_headers": fe.Unexpected}
		}
		writeJSON(w, status, body)
	}
}

// readField reads one small text field of the upload form.
func readField(part *multipart.Part, req *importer.UploadRequest) error {
	b, err := io.ReadAll(io.LimitReader(part, 257))
	if err != nil {
		return err
	}
	if len(b) > 256 {
		return errors.New("form field " + strconv.Quote(part.FormName()) + " is longer than 256 bytes")
	}
	v := string(b)
	switch part.FormName() {
	case "account_id":
		req.AccountID = v
	case "profile_id":
		req.ProfileID = v
	case "profile_version":
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			return errors.New("profile_version must be a positive integer")
		}
		req.ProfileVersion = n
	case "dry_run":
		b, err := strconv.ParseBool(v)
		if err != nil {
			return errors.New("dry_run must be true or false")
		}
		req.DryRun = b
	default:
		return errors.New("unknown form field " + strconv.Quote(part.FormName()))
	}
	return nil
}

func (a *API) getImport(w http.ResponseWriter, r *http.Request, c call) {
	imp, err := a.Service.Get(r.Context(), c.principal, r.PathValue("id"))
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"import": view(imp)})
}

func (a *API) getRecord(w http.ResponseWriter, r *http.Request, c call) {
	revision := 0
	if q := r.URL.Query(); q.Has("revision") {
		n, err := strconv.ParseInt(q.Get("revision"), 10, 32)
		if err != nil || n < 1 {
			problem(w, http.StatusBadRequest, "invalid_query", "revision must be a positive integer")
			return
		}
		revision = int(n)
	}
	rec, err := a.Service.Record(r.Context(), c.principal, r.PathValue("id"), revision)
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, rec)
}

func (a *API) listErrors(w http.ResponseWriter, r *http.Request, c call) {
	after, limit := 0, 100
	if v := r.URL.Query().Get("after_row"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 {
			problem(w, http.StatusBadRequest, "invalid_query", "after_row must be a non-negative integer")
			return
		}
		after = n
	}
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 1000 {
			problem(w, http.StatusBadRequest, "invalid_query", "limit must be between 1 and 1000")
			return
		}
		limit = n
	}
	errs, err := a.Service.Errors(r.Context(), c.principal, r.PathValue("id"), after, limit)
	if err != nil {
		a.fail(w, r, err)
		return
	}
	body := map[string]any{"errors": errs}
	if len(errs) == limit {
		body["next_after_row"] = errs[len(errs)-1].Row
	}
	writeJSON(w, http.StatusOK, body)
}

type transitionFn func(ctx context.Context, p importer.Principal, importID, correlationID string) (importer.Result, error)

func (a *API) transition(fn transitionFn) handler {
	return func(w http.ResponseWriter, r *http.Request, c call) {
		res, err := fn(r.Context(), c.principal, r.PathValue("id"), c.correlation)
		if err != nil {
			a.fail(w, r, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"import": view(*res.Import)})
	}
}

type profileView struct {
	ID             string          `json:"id"`
	Version        int             `json:"version"`
	Name           string          `json:"name"`
	Provider       string          `json:"provider"`
	SourceKind     string          `json:"source_kind"`
	BuiltIn        bool            `json:"built_in"`
	Definition     json.RawMessage `json:"definition"`
	DefinitionHash string          `json:"definition_hash"`
}

func profileOut(p store.ProfileVersion) profileView {
	return profileView{ID: p.ProfileID, Version: p.Version, Name: p.Name, Provider: p.Provider,
		SourceKind: p.SourceKind, BuiltIn: !p.TenantOwned, Definition: p.Definition,
		DefinitionHash: hex.EncodeToString(p.Hash)}
}

func (a *API) listProfiles(w http.ResponseWriter, r *http.Request, c call) {
	ps, err := a.Service.ListProfiles(r.Context(), c.principal)
	if err != nil {
		a.fail(w, r, err)
		return
	}
	out := make([]profileView, len(ps))
	for i, p := range ps {
		out[i] = profileOut(p)
	}
	writeJSON(w, http.StatusOK, map[string]any{"profiles": out})
}

type profileRequest struct {
	Name       string          `json:"name"`
	Provider   string          `json:"provider"`
	Definition json.RawMessage `json:"definition"`
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		problem(w, http.StatusBadRequest, "invalid_json", err.Error())
		return false
	}
	return true
}

func (a *API) createProfile(w http.ResponseWriter, r *http.Request, c call) {
	var req profileRequest
	if !decode(w, r, &req) {
		return
	}
	p, err := a.Service.CreateProfile(r.Context(), c.principal, req.Name, req.Provider, req.Definition)
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"profile": profileOut(p)})
}

func (a *API) addProfileVersion(w http.ResponseWriter, r *http.Request, c call) {
	var req struct {
		Definition json.RawMessage `json:"definition"`
	}
	if !decode(w, r, &req) {
		return
	}
	p, err := a.Service.AddProfileVersion(r.Context(), c.principal, r.PathValue("id"), req.Definition)
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"profile": profileOut(p)})
}

// uploadIdle is how long an upload may send nothing before it is cut off, and after uploadGrace an
// upload must average at least uploadMinRate. There is no overall deadline, because large files
// legitimately take long; a client trickling bytes must not hold a connection and a temporary
// file for hours.
const (
	uploadIdle    = 30 * time.Second
	uploadGrace   = time.Minute
	uploadMinRate = 32 << 10 // bytes per second
)

var errIdle = errors.New("httpapi: upload idle")

// idleReader extends the connection's read deadline before every read and enforces the rate
// floor. Once the body is done it clears the deadline and stops touching it, so a long import that
// follows the upload is never cut off by a stale deadline.
type idleReader struct {
	r     io.ReadCloser
	rc    *http.ResponseController
	idle  time.Duration
	start time.Time
	read  int64
	done  bool
}

func (i *idleReader) Read(p []byte) (int, error) {
	if i.done {
		return i.r.Read(p)
	}
	now := time.Now()
	if i.start.IsZero() {
		i.start = now
	}
	if el := now.Sub(i.start); el > uploadGrace && float64(i.read)/el.Seconds() < uploadMinRate {
		return 0, errIdle
	}
	if err := i.rc.SetReadDeadline(now.Add(i.idle)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return 0, err
	}
	n, err := i.r.Read(p)
	i.read += int64(n)
	if err != nil {
		i.done = true
		_ = i.rc.SetReadDeadline(time.Time{})
		if errors.Is(err, os.ErrDeadlineExceeded) {
			return n, errIdle
		}
	}
	return n, err
}

func (i *idleReader) Close() error { return i.r.Close() }
