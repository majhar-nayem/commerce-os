// Package httpapi is the recon service's HTTP adapter (Part 06 Reconciliation API). Identity is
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
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/libs/go/recon"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/runner"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/store"
)

// API serves the recon endpoints.
type API struct {
	Service      *runner.Service
	GatewayToken string
	Ready        func(ctx context.Context) error
	Log          *slog.Logger
}

const maxBody = 256 << 10 // rule sets and directives are small

// Handler returns the routes.
func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("GET /readyz", a.readyz)
	mux.Handle("POST /v1/scopes", a.auth(a.createScope))
	mux.Handle("GET /v1/scopes", a.auth(a.listScopes))
	mux.Handle("GET /v1/scopes/{id}", a.auth(a.getScope))
	mux.Handle("POST /v1/scopes/{id}/rule-sets", a.auth(a.draftRuleSet))
	mux.Handle("POST /v1/rule-set-versions/{id}/activate", a.auth(a.activate))
	mux.Handle("POST /v1/scopes/{id}/runs", a.auth(a.requestRun))
	mux.Handle("GET /v1/scopes/{id}/runs", a.auth(a.listRuns))
	mux.Handle("POST /v1/scopes/{id}/directives", a.auth(a.directive))
	mux.Handle("GET /v1/runs/{id}", a.auth(a.getRun))
	mux.Handle("POST /v1/runs/{id}/cancel", a.auth(a.cancel))
	mux.Handle("GET /v1/runs/{id}/items", a.auth(a.items))
	mux.Handle("GET /v1/runs/{id}/items/{record_id}", a.auth(a.item))
	mux.Handle("GET /v1/runs/{id}/payout-decompositions", a.auth(a.decompositions))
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

type handler func(w http.ResponseWriter, r *http.Request, p runner.Principal)

// auth reads the gateway-asserted identity. Every value must be well formed; nothing defaults.
func (a *API) auth(h handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a.GatewayToken != "" &&
			subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Gateway-Token")), []byte(a.GatewayToken)) != 1 {
			problem(w, http.StatusUnauthorized, "unauthenticated", "the request did not come through the gateway")
			return
		}
		tenant, terr := uuid.Parse(r.Header.Get("X-Tenant-Id"))
		principal, perr := uuid.Parse(r.Header.Get("X-Principal-Id"))
		typ := r.Header.Get("X-Principal-Type")
		if terr != nil || perr != nil || (typ != "user" && typ != "api_key") {
			problem(w, http.StatusUnauthorized, "unauthenticated", "missing or malformed identity headers")
			return
		}
		corr := r.Header.Get("X-Correlation-Id")
		if u, err := uuid.Parse(corr); err != nil || len(corr) != 36 {
			corr = uuid.NewString()
		} else {
			corr = u.String()
		}
		w.Header().Set("X-Correlation-Id", corr)
		r.Body = http.MaxBytesReader(w, r.Body, maxBody)
		p := runner.Principal{TenantID: tenant.String(), Type: typ, ID: principal.String(), CorrelationID: corr}
		if a.GatewayToken != "" { // only the gateway can say where a request came from
			p.ClientIP = outbox.AuditIP(r.Header.Get("X-Client-Ip"))
		}
		h(w, r, p)
	})
}

// problem writes an RFC 9457 problem document.
func problem(w http.ResponseWriter, status int, code, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"type": "https://commerceos.dev/problems/" + code,
		"title": http.StatusText(status), "status": status, "code": code, "detail": detail})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// decode reads a JSON body strictly: unknown fields and trailing data are errors.
func decode(r *http.Request, v any) error {
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if dec.Decode(&struct{}{}) != io.EOF {
		return errors.New("trailing data after the JSON body")
	}
	return nil
}

func (a *API) badBody(w http.ResponseWriter, err error) {
	var maxBytes *http.MaxBytesError
	if errors.As(err, &maxBytes) {
		problem(w, http.StatusRequestEntityTooLarge, "body_too_large", "the request body is too large")
		return
	}
	problem(w, http.StatusBadRequest, "invalid_json", "the body must be one JSON object with the documented fields")
}

// fail maps use-case errors onto problems; anything unexpected is logged and hidden.
func (a *API) fail(w http.ResponseWriter, r *http.Request, err error) {
	var inv *runner.InvalidError
	var conflict *runner.ConflictError
	switch {
	case errors.As(err, &inv):
		problem(w, http.StatusUnprocessableEntity, inv.Code, inv.Detail)
	case errors.As(err, &conflict):
		problem(w, http.StatusConflict, "conflict", conflict.Detail)
	case errors.Is(err, runner.ErrNotFound):
		problem(w, http.StatusNotFound, "not_found", "no such resource")
	case errors.Is(err, runner.ErrForbidden):
		problem(w, http.StatusForbidden, "forbidden", "the caller lacks the role for this action")
	case errors.Is(err, context.Canceled):
		// The client went away; the transaction rolled back. Answer anyway, for proxies and logs.
		problem(w, http.StatusServiceUnavailable, "cancelled", "the request was cancelled; it is safe to retry")
	default:
		// Database errors can quote row values; log only their codes.
		var pg *pgconn.PgError
		if errors.As(err, &pg) {
			a.Log.Error("request failed", "method", r.Method, "path", r.URL.Path, "sqlstate", pg.Code,
				"constraint", pg.ConstraintName, "table", pg.TableName)
		} else {
			a.Log.Error("request failed", "method", r.Method, "path", r.URL.Path, "error", err)
		}
		problem(w, http.StatusInternalServerError, "internal", "the request failed; it is safe to retry")
	}
}

func (a *API) createScope(w http.ResponseWriter, r *http.Request, p runner.Principal) {
	var body struct {
		MerchantID string   `json:"merchant_id"`
		Name       string   `json:"name"`
		AccountIDs []string `json:"account_ids"`
	}
	if err := decode(r, &body); err != nil {
		a.badBody(w, err)
		return
	}
	sc, err := a.Service.CreateScope(r.Context(), p, body.MerchantID, body.Name, body.AccountIDs)
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, sc)
}

func (a *API) getScope(w http.ResponseWriter, r *http.Request, p runner.Principal) {
	sc, err := a.Service.GetScope(r.Context(), p, r.PathValue("id"))
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, sc)
}

func (a *API) draftRuleSet(w http.ResponseWriter, r *http.Request, p runner.Principal) {
	var body struct {
		Name       string          `json:"name"`
		Definition json.RawMessage `json:"definition"`
	}
	if err := decode(r, &body); err != nil {
		a.badBody(w, err)
		return
	}
	v, err := a.Service.DraftRuleSet(r.Context(), p, r.PathValue("id"), body.Name, body.Definition)
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, ruleSetView(v))
}

func (a *API) activate(w http.ResponseWriter, r *http.Request, p runner.Principal) {
	v, err := a.Service.ActivateRuleSet(r.Context(), p, r.PathValue("id"))
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, ruleSetView(v))
}

type ruleSetVersionView struct {
	store.RuleSetVersion
	Hash string `json:"version_hash"`
}

func ruleSetView(v store.RuleSetVersion) ruleSetVersionView {
	return ruleSetVersionView{RuleSetVersion: v, Hash: hex.EncodeToString(v.Hash)}
}

func (a *API) listScopes(w http.ResponseWriter, r *http.Request, p runner.Principal) {
	scopes, err := a.Service.ListScopes(r.Context(), p, r.URL.Query().Get("merchant_id"))
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"scopes": scopes})
}

func (a *API) requestRun(w http.ResponseWriter, r *http.Request, p runner.Principal) {
	id, outcome, err := a.Service.RequestRun(r.Context(), p, r.PathValue("id"))
	if err != nil {
		a.fail(w, r, err)
		return
	}
	// "deferred": a run is executing; it is followed by another as soon as it completes.
	writeJSON(w, http.StatusAccepted, map[string]string{"run_id": id, "outcome": outcome})
}

func (a *API) listRuns(w http.ResponseWriter, r *http.Request, p runner.Principal) {
	limit := 20
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 100 {
			problem(w, http.StatusUnprocessableEntity, "invalid_limit", "limit must be 1 to 100")
			return
		}
		limit = n
	}
	runs, err := a.Service.ListRuns(r.Context(), p, r.PathValue("id"), limit)
	if err != nil {
		a.fail(w, r, err)
		return
	}
	out := make([]runView, len(runs))
	for i, run := range runs {
		out[i] = view(run)
	}
	writeJSON(w, http.StatusOK, map[string]any{"runs": out})
}

// runView is a run as the API returns it: hashes in hex, counts only once completed.
type runView struct {
	ID               string        `json:"id"`
	ScopeID          string        `json:"scope_id"`
	ScopeVersion     int           `json:"scope_version"`
	Mode             string        `json:"mode"`
	Status           string        `json:"status"`
	BaseRunID        *string       `json:"base_run_id"`
	RuleSetVersionID string        `json:"rule_set_version_id"`
	EngineVersion    string        `json:"engine_version"`
	AsOf             time.Time     `json:"as_of"`
	Watermark        int64         `json:"input_commit_watermark"`
	Inputs           int           `json:"input_snapshots"`
	Fingerprint      string        `json:"fingerprint"`
	ResultHash       string        `json:"result_hash,omitempty"`
	OpenItemsHash    string        `json:"open_items_hash,omitempty"`
	FindingsHash     string        `json:"findings_hash,omitempty"`
	Counts           *recon.Counts `json:"counts,omitempty"`
	Attempt          int           `json:"attempt"`
	RequestedBy      string        `json:"requested_by"`
	RequestedAt      time.Time     `json:"requested_at"`
	CompletedAt      *time.Time    `json:"completed_at"`
	FailureCode      *string       `json:"failure_code"`
}

func view(r store.Run) runView {
	v := runView{ID: r.ID, ScopeID: r.ScopeID, ScopeVersion: r.ScopeVersion, Mode: r.Mode, Status: r.Status,
		BaseRunID: r.BaseRunID, RuleSetVersionID: r.RuleSetVersionID, EngineVersion: r.EngineVersion, AsOf: r.AsOf,
		Watermark: r.Watermark, Inputs: len(r.InputSnapshotHashes), Fingerprint: hex.EncodeToString(r.Fingerprint),
		ResultHash: hex.EncodeToString(r.ResultHash), OpenItemsHash: hex.EncodeToString(r.OpenItemsHash),
		FindingsHash: hex.EncodeToString(r.FindingsHash), Attempt: r.Attempt, RequestedBy: r.RequestedBy,
		RequestedAt: r.RequestedAt, CompletedAt: r.CompletedAt, FailureCode: r.FailureCode}
	if r.Status == "completed" {
		c := r.Counts
		v.Counts = &c
	}
	return v
}

func (a *API) getRun(w http.ResponseWriter, r *http.Request, p runner.Principal) {
	run, err := a.Service.GetRun(r.Context(), p, r.PathValue("id"))
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, view(run))
}

func (a *API) cancel(w http.ResponseWriter, r *http.Request, p runner.Principal) {
	if err := a.Service.CancelRun(r.Context(), p, r.PathValue("id")); err != nil {
		a.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *API) items(w http.ResponseWriter, r *http.Request, p runner.Principal) {
	q := r.URL.Query()
	f := store.ItemFilter{Outcome: q.Get("outcome"), After: q.Get("after"), Limit: 100}
	if v := q.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 1000 {
			problem(w, http.StatusUnprocessableEntity, "invalid_limit", "limit must be 1 to 1000")
			return
		}
		f.Limit = n
	}
	items, err := a.Service.ListItems(r.Context(), p, r.PathValue("id"), f)
	if err != nil {
		a.fail(w, r, err)
		return
	}
	next := ""
	if len(items) == f.Limit {
		next = items[len(items)-1].RecordID
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "next_after": next})
}

func (a *API) item(w http.ResponseWriter, r *http.Request, p runner.Principal) {
	e, err := a.Service.ExplainItem(r.Context(), p, r.PathValue("id"), r.PathValue("record_id"))
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, e)
}

func (a *API) decompositions(w http.ResponseWriter, r *http.Request, p runner.Principal) {
	ds, err := a.Service.ListDecompositions(r.Context(), p, r.PathValue("id"))
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"payout_decompositions": ds})
}

func (a *API) directive(w http.ResponseWriter, r *http.Request, p runner.Principal) {
	var body struct {
		Kind          string         `json:"kind"`
		Subjects      []string       `json:"subjects"`
		Revisions     map[string]int `json:"subject_revisions"`
		Justification string         `json:"justification"`
		ResolutionID  string         `json:"resolution_id"`
		Revokes       string         `json:"revokes_directive_id"`
	}
	if err := decode(r, &body); err != nil {
		a.badBody(w, err)
		return
	}
	d, created, err := a.Service.RecordDirective(r.Context(), p, r.PathValue("id"), runner.DirectiveRequest{
		Kind: body.Kind, Subjects: body.Subjects, SubjectRevisions: body.Revisions, Justification: body.Justification, ResolutionID: body.ResolutionID,
		Revokes: body.Revokes})
	if err != nil {
		a.fail(w, r, err)
		return
	}
	status := http.StatusCreated
	if !created {
		status = http.StatusOK // an idempotent replay of the same resolution
	}
	writeJSON(w, status, d)
}
