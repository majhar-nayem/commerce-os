package webhooks

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/core"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/seal"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/store"
)

const (
	maxEndpoints   = 20            // per merchant, and tenant-wide: each event is copied to all of them
	maxOverlap     = 7 * 24        // hours both secrets sign after a rotation
	defaultOverlap = 24            //
	maxOldSecrets  = 4             // older secrets that may sign besides the current one
	byPerson       = "by_a_person" // disabled_reason
	pingType       = "commerceos.dispatcher.ping.v1"
)

// Service runs the webhook use cases.
type Service struct {
	Keys  seal.Keys
	Guard Guard
	Types []string // event types an endpoint may subscribe to
}

// Endpoint is a merchant's server and what it subscribed to.
type Endpoint struct {
	ID                      string     `json:"id"`
	MerchantID              *string    `json:"merchant_id"` // null: every merchant of the tenant
	URL                     string     `json:"url"`
	Description             string     `json:"description"`
	EventTypes              []string   `json:"event_types"`
	Status                  string     `json:"status"`
	DisabledReason          *string    `json:"disabled_reason"`
	FailureStreak           int        `json:"failure_streak"`
	FailingSince            *time.Time `json:"failing_since"`
	PreviousSecretExpiresAt *time.Time `json:"previous_secret_expires_at"`
	CreatedAt               time.Time  `json:"created_at"`
	UpdatedAt               time.Time  `json:"updated_at"`
	Version                 int64      `json:"version"`
	// Secret is in the answer to a creation or rotation and nowhere else, ever.
	Secret string `json:"secret,omitempty"`
}

const endpointCols = `id::text, merchant_id::text, url, coalesce(description, ''), event_types, status, disabled_reason,
	failure_streak, failing_since, CASE WHEN previous_secret_expires_at > now() THEN previous_secret_expires_at END,
	created_at, updated_at, version`

func scanEndpoint(row pgx.CollectableRow) (Endpoint, error) {
	var e Endpoint
	err := row.Scan(&e.ID, &e.MerchantID, &e.URL, &e.Description, &e.EventTypes, &e.Status, &e.DisabledReason,
		&e.FailureStreak, &e.FailingSince, &e.PreviousSecretExpiresAt, &e.CreatedAt, &e.UpdatedAt, &e.Version)
	return e, err
}

func one[T any](rows pgx.Rows, err error, scan pgx.RowToFunc[T], what string) (T, error) {
	var zero T
	if err != nil {
		return zero, err
	}
	v, err := pgx.CollectExactlyOneRow(rows, scan)
	if errors.Is(err, pgx.ErrNoRows) {
		return zero, core.NotFound(what)
	}
	return v, err
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// EndpointInput is what a person sets on an endpoint; nil leaves a field as it is.
type EndpointInput struct {
	URL         *string  `json:"url"`
	Description *string  `json:"description"`
	EventTypes  []string `json:"event_types"`
	// Status: active, paused (events are kept and delivered later) or disabled (events are not kept).
	Status  *string `json:"status"`
	Version int64   `json:"version"` // on a change: the version it was made against
}

func (s *Service) check(in *EndpointInput) error {
	if in.URL != nil {
		u, err := s.Guard.CheckURL(*in.URL)
		if err != nil {
			return core.Invalid("%s", err)
		}
		in.URL = &u
	}
	if in.Description != nil {
		if err := core.Text(*in.Description, "description", 500); err != nil {
			return err
		}
	}
	if in.EventTypes != nil {
		slices.Sort(in.EventTypes)
		in.EventTypes = slices.Compact(in.EventTypes)
		if len(in.EventTypes) == 0 {
			return core.Invalid("event_types must name at least one event type")
		}
		for _, t := range in.EventTypes {
			if !slices.Contains(s.Types, t) {
				return core.Invalid("event_types holds a type that is not offered; see GET /v1/webhook-event-types")
			}
		}
	}
	return nil
}

// Create registers an endpoint and returns its secret, this once.
func (s *Service) Create(ctx context.Context, tx store.Tx, p core.Principal, merchantID string, in EndpointInput) (Endpoint, error) {
	if err := core.Check(ctx, tx, p, merchantID, core.Access{What: "merchant", Roles: core.WebhookRoles, Write: true}); err != nil {
		return Endpoint{}, err
	}
	if in.URL == nil || in.EventTypes == nil || in.Status != nil || in.Version != 0 {
		return Endpoint{}, core.Invalid("send url and event_types, and a description if you like")
	}
	if err := s.check(&in); err != nil {
		return Endpoint{}, err
	}
	if err := room(ctx, tx, merchantID); err != nil {
		return Endpoint{}, err
	}
	id, err := uuid.NewV7()
	if err != nil {
		return Endpoint{}, err
	}
	secret, sealed, ref, err := s.newSecret(tx.TenantID, id.String())
	if err != nil {
		return Endpoint{}, err
	}
	rows, err := tx.Query(ctx, `
		INSERT INTO webhook_endpoints (tenant_id, id, merchant_id, url, description, event_types, secret_ciphertext, secret_key_id, created_by)
		VALUES ($1, $2, nullif($3, '')::uuid, $4, $5, $6, $7, $8, $9) RETURNING `+endpointCols,
		tx.TenantID, id.String(), merchantID, *in.URL, in.Description, in.EventTypes, sealed, ref, p.ID)
	e, err := one(rows, err, scanEndpoint, "endpoint")
	if err != nil {
		return e, err
	}
	e.Secret = secret
	return e, audit(ctx, tx, p, e, "webhook_endpoint.created", map[string]any{"event_types": e.EventTypes})
}

// audit records a change of an endpoint.
func audit(ctx context.Context, tx store.Tx, p core.Principal, e Endpoint, action string, details map[string]any) error {
	return core.Audit(ctx, tx, p, deref(e.MerchantID), action, "webhook_endpoint", e.ID, details)
}

// room makes sure one more endpoint may be in use. Counting takes turns, so two at once cannot both be the
// last one allowed.
func room(ctx context.Context, tx store.Tx, merchantID string) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 1))`, tx.TenantID+"\nendpoints\n"+merchantID); err != nil {
		return err
	}
	var n int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM webhook_endpoints
		 WHERE tenant_id = $1 AND merchant_id IS NOT DISTINCT FROM nullif($2, '')::uuid AND status <> 'disabled'`, tx.TenantID, merchantID).Scan(&n); err != nil {
		return err
	}
	if n >= maxEndpoints {
		return core.Conflict("too_many_endpoints", "at most %d endpoints may be in use; disable one first", maxEndpoints)
	}
	return nil
}

func (s *Service) newSecret(tenantID, endpointID string) (secret string, sealed []byte, ref string, err error) {
	if secret, err = NewSecret(); err != nil {
		return
	}
	sealed, ref, err = s.Keys.Seal(tenantID, endpointID, []byte(secret))
	return
}

// List pages a merchant's endpoints, or the tenant-wide ones when merchantID is empty.
func (s *Service) List(ctx context.Context, tx store.Tx, p core.Principal, merchantID string, after *string, limit int) ([]Endpoint, error) {
	if err := core.Check(ctx, tx, p, merchantID, core.Access{What: "merchant", Roles: core.WebhookRoles}); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, `SELECT `+endpointCols+` FROM webhook_endpoints
		 WHERE tenant_id = $1 AND merchant_id IS NOT DISTINCT FROM nullif($2, '')::uuid AND ($3::uuid IS NULL OR id > $3)
		 ORDER BY id LIMIT $4`, tx.TenantID, merchantID, after, core.Page(limit))
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanEndpoint)
}

// Get returns one endpoint.
func (s *Service) Get(ctx context.Context, tx store.Tx, p core.Principal, id string) (Endpoint, error) {
	return s.load(ctx, tx, p, id, false)
}

// load reads an endpoint, locking it for a change, and checks what p may do with it.
func (s *Service) load(ctx context.Context, tx store.Tx, p core.Principal, id string, write bool) (Endpoint, error) {
	id, err := core.ID(id, "endpoint")
	if err != nil {
		return Endpoint{}, err
	}
	lock := ""
	if write {
		lock = " FOR NO KEY UPDATE"
	}
	rows, err := tx.Query(ctx, `SELECT `+endpointCols+` FROM webhook_endpoints WHERE tenant_id = $1 AND id = $2`+lock, tx.TenantID, id)
	e, err := one(rows, err, scanEndpoint, "endpoint")
	if err != nil {
		return e, err
	}
	return e, core.Check(ctx, tx, p, deref(e.MerchantID), core.Access{What: "endpoint", Roles: core.WebhookRoles, Write: write})
}

// Update changes an endpoint. Making one active again forgets its failures and sends what is waiting; so
// does a new URL, which has none of the old one's failures.
func (s *Service) Update(ctx context.Context, tx store.Tx, p core.Principal, id string, in EndpointInput) (Endpoint, error) {
	e, err := s.load(ctx, tx, p, id, true)
	if err != nil {
		return e, err
	}
	if in.Version != e.Version {
		return e, core.Conflict("version_conflict", "the endpoint is at version %d; read it again and send that version", e.Version)
	}
	if err := s.check(&in); err != nil {
		return e, err
	}
	var reason *string
	if in.Status != nil {
		switch *in.Status {
		case "active", "paused":
		case "disabled":
			r := byPerson
			reason = &r
		default:
			return e, core.Invalid("status must be active, paused or disabled")
		}
		if e.Status == "disabled" && *in.Status != "disabled" {
			if err := room(ctx, tx, deref(e.MerchantID)); err != nil {
				return e, err
			}
		}
	}
	rows, err := tx.Query(ctx, `
		UPDATE webhook_endpoints
		   SET url = coalesce($3, url), description = coalesce($4, description), event_types = coalesce($5, event_types),
		       status = coalesce($6, status),
		       disabled_reason = CASE WHEN $6::text IS NULL THEN disabled_reason ELSE $7 END,
		       failure_streak = CASE WHEN $6::text = 'active' OR $3 <> url THEN 0 ELSE failure_streak END,
		       failing_since = CASE WHEN $6::text = 'active' OR $3 <> url THEN NULL ELSE failing_since END,
		       updated_at = now(), version = version + 1
		 WHERE tenant_id = $1 AND id = $2 RETURNING `+endpointCols,
		tx.TenantID, e.ID, in.URL, in.Description, in.EventTypes, in.Status, reason)
	now, err := one(rows, err, scanEndpoint, "endpoint")
	if err != nil {
		return now, err
	}
	return now, auditUpdate(ctx, tx, p, e, now)
}

// auditUpdate names the fields that changed; an update that changed none leaves no entry.
func auditUpdate(ctx context.Context, tx store.Tx, p core.Principal, was, now Endpoint) error {
	var changed []string
	details := map[string]any{}
	if now.URL != was.URL {
		changed = append(changed, "url")
	}
	if now.Description != was.Description {
		changed = append(changed, "description")
	}
	if !slices.Equal(now.EventTypes, was.EventTypes) {
		changed = append(changed, "event_types")
		details["event_types"], details["previous_event_types"] = now.EventTypes, was.EventTypes
	}
	if now.Status != was.Status {
		changed = append(changed, "status")
		details["status"], details["previous_status"] = now.Status, was.Status
	}
	if deref(now.DisabledReason) != deref(was.DisabledReason) && now.Status == was.Status { // disabled by the service, now by a person
		changed = append(changed, "disabled_reason")
	}
	if now.FailureStreak != was.FailureStreak { // forgotten
		changed = append(changed, "failure_streak")
	}
	if len(changed) == 0 {
		return nil
	}
	details["changed"] = changed
	return audit(ctx, tx, p, now, "webhook_endpoint.updated", details)
}

// Rotate replaces the secret and returns the new one, this once. For overlapHours the old one signs too, so
// the receiver can switch at its own time; 0 drops every old one at once, for a secret that leaked. A
// second rotation during the overlap keeps all of them: nobody here knows which one the receiver has.
func (s *Service) Rotate(ctx context.Context, tx store.Tx, p core.Principal, id string, overlapHours *int) (Endpoint, error) {
	e, err := s.load(ctx, tx, p, id, true)
	if err != nil {
		return e, err
	}
	hours := defaultOverlap
	if overlapHours != nil {
		hours = *overlapHours
	}
	if hours < 0 || hours > maxOverlap {
		return e, core.Invalid("overlap_hours must be from 0 to %d", maxOverlap)
	}
	secret, sealed, ref, err := s.newSecret(tx.TenantID, e.ID)
	if err != nil {
		return e, err
	}
	var old []byte
	var oldRef *string
	if hours > 0 {
		keep, err := s.keep(ctx, tx, e.ID, time.Now().Add(time.Duration(hours)*time.Hour))
		if err != nil {
			return e, err
		}
		if len(keep) > maxOldSecrets {
			return e, core.Conflict("too_many_rotations", "%d older secrets still sign; send overlap_hours 0 to drop them all", maxOldSecrets)
		}
		if len(keep) > 0 {
			var r string
			if old, r, err = s.Keys.Seal(tx.TenantID, e.ID, []byte(strings.Join(keep, " "))); err != nil {
				return e, err
			}
			oldRef = &r
		}
	}
	rows, err := tx.Query(ctx, `
		UPDATE webhook_endpoints
		   SET previous_secret_ciphertext = $6, previous_secret_key_id = $7,
		       previous_secret_expires_at = CASE WHEN $7::text IS NOT NULL
		                                         THEN greatest(now() + make_interval(hours => $5), previous_secret_expires_at) END,
		       secret_ciphertext = $3, secret_key_id = $4, updated_at = now(), version = version + 1
		 WHERE tenant_id = $1 AND id = $2 RETURNING `+endpointCols, tx.TenantID, e.ID, sealed, ref, hours, old, oldRef)
	if e, err = one(rows, err, scanEndpoint, "endpoint"); err != nil {
		return e, err
	}
	e.Secret = secret
	return e, audit(ctx, tx, p, e, "webhook_endpoint.secret_rotated", map[string]any{"overlap_hours": hours})
}

// keep returns the secrets that go on signing after a rotation, as they are sealed: the current one until
// the given time, and the older ones whose own time has not come. One that cannot be opened signs nothing
// and is left out.
func (s *Service) keep(ctx context.Context, tx store.Tx, id string, until time.Time) ([]string, error) {
	var r sealedSecrets
	err := tx.QueryRow(ctx, `SELECT `+sealedCols+` FROM webhook_endpoints WHERE tenant_id = $1 AND id = $2`, tx.TenantID, id).
		Scan(&r.current, &r.ref, &r.previous, &r.previousRef)
	if err != nil {
		return nil, err
	}
	current, previous := r.open(s.Keys, tx.TenantID, id, time.Now())
	var out []string
	if current != "" {
		out = append(out, current+"@"+strconv.FormatInt(until.Unix(), 10))
	}
	for _, p := range previous {
		out = append(out, p.secret+"@"+strconv.FormatInt(p.until, 10))
	}
	return out, nil
}

// sealedSecrets are an endpoint's secrets as stored: the current one, and the older ones that still sign.
// Those are sealed together as "secret@unix-time" separated by spaces, each with its own end; the column
// beside them holds the last of these.
type sealedSecrets struct {
	current, previous []byte
	ref               string
	previousRef       *string
}

type oldSecret struct {
	secret string
	until  int64
}

const sealedCols = `secret_ciphertext, secret_key_id,
	CASE WHEN previous_secret_expires_at > now() THEN previous_secret_ciphertext END,
	CASE WHEN previous_secret_expires_at > now() THEN previous_secret_key_id END`

// open returns the current secret, "" when it cannot be opened, and the older ones that sign at now.
func (r sealedSecrets) open(keys seal.Keys, tenantID, endpointID string, now time.Time) (current string, previous []oldSecret) {
	if b, err := keys.Open(tenantID, endpointID, r.ref, r.current); err == nil {
		current = string(b)
	}
	if r.previousRef == nil {
		return current, nil
	}
	b, err := keys.Open(tenantID, endpointID, *r.previousRef, r.previous)
	if err != nil {
		return current, nil
	}
	for _, f := range strings.Fields(string(b)) {
		secret, at, _ := strings.Cut(f, "@")
		if until, err := strconv.ParseInt(at, 10, 64); err == nil && until > now.Unix() {
			previous = append(previous, oldSecret{secret, until})
		}
	}
	return current, previous
}
