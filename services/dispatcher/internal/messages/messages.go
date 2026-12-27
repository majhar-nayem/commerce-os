package messages

import (
	"context"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/core"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/store"
)

const (
	maxAttempts   = 8  // the service's own; a person may add up to the database's 10
	databaseLimit = 10 //
)

// Planned is a message an event calls for.
type Planned struct {
	EventID, EventType string
	OccurredAt         time.Time
	MerchantID         string
	Key                string
	OrderID            string // or LinkID: what the message is about, and where its recipient is read
	LinkID             string
	CustomerID         string            // when the event names one
	Facts              map[string]string // what the event said, ready to show; never personal data
}

// Queue writes the message once per channel, in the consumer's transaction (INV-N-4). The merchant's own
// active template wins over the shared one; with neither, nothing is sent.
func (s *Service) Queue(ctx context.Context, tx store.Tx, m Planned) (int64, error) {
	facts := m.Facts
	if facts == nil {
		facts = map[string]string{}
	}
	tag, err := tx.Exec(ctx, `
		INSERT INTO customer_messages (tenant_id, event_occurred_at, event_id, event_type, merchant_id, customer_id, order_id, link_id, template_id, facts)
		SELECT $1, $2, $3, $4, $5, nullif($6, '')::uuid, nullif($7, '')::uuid, nullif($12, '')::uuid, t.id, $8
		  FROM (SELECT DISTINCT ON (channel) id FROM message_templates
		         WHERE tenant_id = $1 AND key = $9 AND locale = $10 AND channel = ANY($11) AND status = 'active'
		           AND (merchant_id IS NULL OR merchant_id = $5)
		         ORDER BY channel, merchant_id NULLS LAST) t
		ON CONFLICT DO NOTHING`, tx.TenantID, m.OccurredAt, m.EventID, m.EventType, m.MerchantID, m.CustomerID, m.OrderID, facts,
		m.Key, s.Locale, s.Channels, m.LinkID)
	return tag.RowsAffected(), err
}

// Message is what is known about one message. Who it went to is not: that is in the order.
type Message struct {
	ID                string     `json:"id"`
	MerchantID        string     `json:"merchant_id"`
	OrderID           *string    `json:"order_id"`
	CustomerID        *string    `json:"customer_id"`
	EventID           string     `json:"event_id"`
	EventType         string     `json:"event_type"`
	Key               string     `json:"key"`
	TemplateID        string     `json:"template_id"`
	TemplateVersion   int        `json:"template_version"`
	Channel           string     `json:"channel"`
	Category          string     `json:"category"`
	Status            string     `json:"status"`
	SuppressionReason *string    `json:"suppression_reason"`
	AttemptCount      int        `json:"attempt_count"`
	NextAttemptAt     *time.Time `json:"next_attempt_at"`
	LastError         *string    `json:"last_error"`
	Provider          *string    `json:"provider"`
	ProviderMessageID *string    `json:"provider_message_id"`
	CreatedAt         time.Time  `json:"created_at"`
	SentAt            *time.Time `json:"sent_at"`
}

const messageCols = `id::text, merchant_id::text, order_id::text, customer_id::text, event_id::text, event_type, template_key,
	template_id::text, template_version, channel, category, status, suppression_reason, attempt_count,
	CASE WHEN status IN ('pending', 'failed') THEN next_attempt_at END, last_error, provider, provider_message_id, created_at, sent_at`

var statuses = []string{"pending", "sending", "sent", "failed", "dead", "delivered", "bounced", "complained", "suppressed", "outcome_unknown"}

// Messages pages a merchant's messages, newest first, optionally of one order or status.
func (s *Service) Messages(ctx context.Context, tx store.Tx, p core.Principal, merchantID, status string, orderID, before *string, limit int) ([]Message, error) {
	if err := core.Check(ctx, tx, p, merchantID, core.Access{What: "merchant", Roles: core.MessageRoles}); err != nil {
		return nil, err
	}
	if status != "" && !slices.Contains(statuses, status) {
		return nil, core.Invalid("status is not one a message can have")
	}
	rows, err := tx.Query(ctx, `SELECT `+messageCols+` FROM customer_messages
		 WHERE tenant_id = $1 AND merchant_id = $2 AND ($3 = '' OR status = $3) AND ($4::uuid IS NULL OR order_id = $4)
		   AND ($5::uuid IS NULL OR id < $5)
		 ORDER BY id DESC LIMIT $6`, tx.TenantID, merchantID, status, orderID, before, core.Page(limit))
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Message])
}

// Message returns one.
func (s *Service) Message(ctx context.Context, tx store.Tx, p core.Principal, id string) (Message, error) {
	return s.message(ctx, tx, p, id, false)
}

func (s *Service) message(ctx context.Context, tx store.Tx, p core.Principal, id string, write bool) (Message, error) {
	id, err := core.ID(id, "message")
	if err != nil {
		return Message{}, err
	}
	lock := ""
	if write {
		lock = " FOR NO KEY UPDATE"
	}
	rows, err := tx.Query(ctx, `SELECT `+messageCols+` FROM customer_messages WHERE tenant_id = $1 AND id = $2`+lock, tx.TenantID, id)
	m, err := one(rows, err, pgx.RowToStructByPos[Message], "message")
	if err != nil {
		return m, err
	}
	return m, core.Check(ctx, tx, p, m.MerchantID, core.Access{What: "message", Roles: core.MessageRoles, Write: write})
}

// Retry sends a message again that the service gave up on. For one whose outcome is unknown the person
// accepts that the customer may get it twice: the service never decides that by itself.
func (s *Service) Retry(ctx context.Context, tx store.Tx, p core.Principal, id string) (Message, error) {
	m, err := s.message(ctx, tx, p, id, true)
	if err != nil {
		return m, err
	}
	if m.Status != "dead" && m.Status != "outcome_unknown" {
		return m, core.Conflict("not_retriable", "the message is %s", m.Status)
	}
	if m.AttemptCount >= databaseLimit {
		return m, core.Conflict("attempts_exhausted", "the message has had all of its %d attempts", databaseLimit)
	}
	rows, err := tx.Query(ctx, `
		UPDATE customer_messages SET status = 'failed', next_attempt_at = now(), last_error = NULL, retried_at = now()
		 WHERE tenant_id = $1 AND id = $2 RETURNING `+messageCols, tx.TenantID, m.ID)
	now, err := one(rows, err, pgx.RowToStructByPos[Message], "message")
	if err != nil {
		return now, err
	}
	return now, core.Audit(ctx, tx, p, m.MerchantID, "message.retry_requested", "message", m.ID, map[string]any{"order_id": m.OrderID,
		"key": m.Key, "channel": m.Channel, "previous_status": m.Status, "attempt_count": m.AttemptCount})
}
