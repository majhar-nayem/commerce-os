package webhooks

import (
	"context"
	"encoding/json"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/core"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/store"
)

const (
	maxAttempts     = 20 // for good, manual ones included (0001)
	redeliverBudget = 3  // attempts a manual redelivery adds
)

// Delivery is one event on its way to one endpoint.
type Delivery struct {
	ID              string     `json:"id"`
	EndpointID      string     `json:"endpoint_id"`
	EventID         string     `json:"event_id"`
	EventType       string     `json:"event_type"`
	EventOccurredAt time.Time  `json:"event_occurred_at"`
	Status          string     `json:"status"`
	AttemptCount    int        `json:"attempt_count"`
	AttemptLimit    int        `json:"attempt_limit"`
	NextAttemptAt   *time.Time `json:"next_attempt_at"`
	LastStatusCode  *int       `json:"last_status_code"`
	LastError       *string    `json:"last_error"`
	CreatedAt       time.Time  `json:"created_at"`
	DeliveredAt     *time.Time `json:"delivered_at"`

	Payload  json.RawMessage `json:"payload,omitempty"`
	Attempts []Attempt       `json:"attempts,omitempty"`
}

// Attempt is one try of a delivery.
type Attempt struct {
	AttemptNo       int       `json:"attempt_no"`
	StartedAt       time.Time `json:"started_at"`
	DurationMS      int       `json:"duration_ms"`
	StatusCode      *int      `json:"status_code"`
	ErrorCode       *string   `json:"error_code"`
	ResponseSnippet *string   `json:"response_snippet"`
}

const deliveryCols = `id::text, endpoint_id::text, event_id::text, event_type, event_occurred_at, status, attempt_count,
	attempt_limit, CASE WHEN status IN ('pending', 'failed') THEN next_attempt_at END, last_status_code, last_error, created_at, delivered_at`

func scanDelivery(row pgx.CollectableRow) (Delivery, error) {
	var d Delivery
	err := row.Scan(&d.ID, &d.EndpointID, &d.EventID, &d.EventType, &d.EventOccurredAt, &d.Status, &d.AttemptCount,
		&d.AttemptLimit, &d.NextAttemptAt, &d.LastStatusCode, &d.LastError, &d.CreatedAt, &d.DeliveredAt)
	return d, err
}

// Event is what an endpoint receives, before it is addressed to one.
type Event struct {
	ID, Type, MerchantID string // MerchantID is empty when the fact belongs to no merchant
	OccurredAt           time.Time
	Payload              []byte
}

// Queue writes one delivery per endpoint that subscribed to the event, in the consumer's transaction. A
// paused endpoint's deliveries wait; a disabled one gets none.
func Queue(ctx context.Context, tx store.Tx, e Event) (int64, error) {
	tag, err := tx.Exec(ctx, `
		INSERT INTO webhook_deliveries (tenant_id, event_occurred_at, endpoint_id, event_id, event_type, payload, merchant_id)
		SELECT tenant_id, $2, id, $3, $4, $5, nullif($6, '')::uuid FROM webhook_endpoints
		 WHERE tenant_id = $1 AND status IN ('active', 'paused') AND $4 = ANY(event_types)
		   AND (merchant_id IS NULL OR merchant_id = nullif($6, '')::uuid)
		 ORDER BY id
		ON CONFLICT DO NOTHING`, tx.TenantID, e.OccurredAt, e.ID, e.Type, e.Payload, e.MerchantID)
	return tag.RowsAffected(), err
}

// Deliveries pages an endpoint's deliveries, newest first.
func (s *Service) Deliveries(ctx context.Context, tx store.Tx, p core.Principal, endpointID, status string, before *string, limit int) ([]Delivery, error) {
	e, err := s.load(ctx, tx, p, endpointID, false)
	if err != nil {
		return nil, err
	}
	if status != "" && !slices.Contains([]string{"pending", "delivering", "succeeded", "failed", "dead"}, status) {
		return nil, core.Invalid("status must be pending, delivering, succeeded, failed or dead")
	}
	rows, err := tx.Query(ctx, `SELECT `+deliveryCols+` FROM webhook_deliveries
		 WHERE tenant_id = $1 AND endpoint_id = $2 AND ($3 = '' OR status = $3) AND ($4::uuid IS NULL OR id < $4)
		 ORDER BY id DESC LIMIT $5`, tx.TenantID, e.ID, status, before, core.Page(limit))
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanDelivery)
}

// Delivery returns one delivery with its payload and attempts.
func (s *Service) Delivery(ctx context.Context, tx store.Tx, p core.Principal, id string) (Delivery, error) {
	d, err := s.delivery(ctx, tx, p, id, false)
	if err != nil {
		return d, err
	}
	if err := tx.QueryRow(ctx, `SELECT payload FROM webhook_deliveries WHERE tenant_id = $1 AND id = $2 AND event_occurred_at = $3`,
		tx.TenantID, d.ID, d.EventOccurredAt).Scan((*[]byte)(&d.Payload)); err != nil {
		return d, err
	}
	rows, err := tx.Query(ctx, `SELECT attempt_no, started_at, duration_ms, status_code, error_code, response_snippet FROM webhook_attempts
		 WHERE tenant_id = $1 AND delivery_id = $2 ORDER BY attempt_no, started_at`, tx.TenantID, d.ID)
	if err != nil {
		return d, err
	}
	d.Attempts, err = pgx.CollectRows(rows, pgx.RowToStructByPos[Attempt])
	return d, err
}

func (s *Service) delivery(ctx context.Context, tx store.Tx, p core.Principal, id string, write bool) (Delivery, error) {
	id, err := core.ID(id, "delivery")
	if err != nil {
		return Delivery{}, err
	}
	rows, err := tx.Query(ctx, `SELECT `+deliveryCols+` FROM webhook_deliveries WHERE tenant_id = $1 AND id = $2`, tx.TenantID, id)
	d, err := one(rows, err, scanDelivery, "delivery")
	if err != nil {
		return d, err
	}
	if _, err := s.load(ctx, tx, p, d.EndpointID, write); err != nil {
		if e, ok := err.(*core.Error); ok && e.Status == 404 {
			err = core.NotFound("delivery")
		}
		return d, err
	}
	return d, nil
}

// Redeliver sends a finished delivery again: the same payload under the same webhook-id, so a receiver
// that did process it can tell. The person sees what the endpoint answers within a few attempts.
func (s *Service) Redeliver(ctx context.Context, tx store.Tx, p core.Principal, id string) (Delivery, error) {
	d, err := s.delivery(ctx, tx, p, id, true) // holds the endpoint's row: two redeliveries take turns
	if err != nil {
		return d, err
	}
	rows, err := tx.Query(ctx, `SELECT `+deliveryCols+` FROM webhook_deliveries
		 WHERE tenant_id = $1 AND id = $2 AND event_occurred_at = $3 FOR NO KEY UPDATE`, tx.TenantID, d.ID, d.EventOccurredAt)
	if d, err = one(rows, err, scanDelivery, "delivery"); err != nil {
		return d, err
	}
	switch {
	case d.Status != "succeeded" && d.Status != "dead":
		return d, core.Conflict("delivery_in_progress", "the delivery is %s and will be tried by itself", d.Status)
	case d.AttemptCount >= maxAttempts:
		return d, core.Conflict("attempts_exhausted", "the delivery has had all of its %d attempts", maxAttempts)
	}
	var status, merchant string
	if err := tx.QueryRow(ctx, `SELECT status, coalesce(merchant_id::text, '') FROM webhook_endpoints WHERE tenant_id = $1 AND id = $2`,
		tx.TenantID, d.EndpointID).Scan(&status, &merchant); err != nil {
		return d, err
	}
	if status != "active" {
		return d, core.Conflict("endpoint_not_active", "the endpoint is %s; make it active first", status)
	}
	rows, err = tx.Query(ctx, `
		UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = now(), attempt_limit = least($4, attempt_count + $5)
		 WHERE tenant_id = $1 AND id = $2 AND event_occurred_at = $3 RETURNING `+deliveryCols,
		tx.TenantID, d.ID, d.EventOccurredAt, maxAttempts, redeliverBudget)
	now, err := one(rows, err, scanDelivery, "delivery")
	if err != nil {
		return now, err
	}
	return now, core.Audit(ctx, tx, p, merchant, "webhook_delivery.redelivery_requested", "webhook_delivery", d.ID, map[string]any{
		"endpoint_id": d.EndpointID, "event_id": d.EventID, "event_type": d.EventType, "previous_status": d.Status, "attempt_count": d.AttemptCount})
}

// Ping queues a synthetic event for one endpoint, so a person can see it work before relying on it.
func (s *Service) Ping(ctx context.Context, tx store.Tx, p core.Principal, endpointID string) (Delivery, error) {
	e, err := s.load(ctx, tx, p, endpointID, true)
	if err != nil {
		return Delivery{}, err
	}
	if e.Status != "active" {
		return Delivery{}, core.Conflict("endpoint_not_active", "the endpoint is %s; make it active first", e.Status)
	}
	id, err := uuid.NewV7()
	if err != nil {
		return Delivery{}, err
	}
	now := time.Now().UTC()
	body, err := Payload(id.String(), pingType, deref(e.MerchantID), now, []byte(`{"synthetic":true}`))
	if err != nil {
		return Delivery{}, err
	}
	rows, err := tx.Query(ctx, `
		INSERT INTO webhook_deliveries (tenant_id, event_occurred_at, endpoint_id, event_id, event_type, payload, merchant_id, attempt_limit)
		VALUES ($1, $2, $3, $4, $5, $6, $7, 1) RETURNING `+deliveryCols, tx.TenantID, now, e.ID, id.String(), pingType, body, e.MerchantID)
	d, err := one(rows, err, scanDelivery, "delivery")
	if err != nil {
		return d, err
	}
	return d, audit(ctx, tx, p, e, "webhook_endpoint.test_requested", map[string]any{"delivery_id": d.ID})
}

// Payload is the body a receiver gets. data is JSON.
func Payload(id, typ, merchantID string, occurredAt time.Time, data []byte) ([]byte, error) {
	return json.Marshal(struct {
		ID         string          `json:"id"`
		Type       string          `json:"type"`
		OccurredAt time.Time       `json:"occurred_at"`
		MerchantID *string         `json:"merchant_id"`
		Data       json.RawMessage `json:"data"`
	}{id, typ, occurredAt.UTC(), core.Nullable(merchantID), data})
}
