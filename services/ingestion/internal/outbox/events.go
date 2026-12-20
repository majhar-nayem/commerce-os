// Package outbox builds the service's events (Part 05 §5.9) and relays the transactional outbox to
// the broker. Events are written in the same transaction as the state they announce; the relay
// publishes them afterwards, at least once, in id order per shard.
package outbox

import (
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	ingestionv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/ingestion/v1"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/store"
)

// Topics and event types published by ingestion.
const (
	TopicImports = "ingestion.imports.v1"
	TopicRecords = "ingestion.records.v1"

	TypeImportCommitted = "commerceos.ingestion.import.committed.v1"
	TypeImportFailed    = "commerceos.ingestion.import.failed.v1"
	TypeRecordRevised   = "commerceos.ingestion.record.revised.v1"

	source = "ingestion"
)

// Meta is what every event of one state change shares.
type Meta struct {
	TenantID      string
	MerchantID    string
	CorrelationID string
	CausationID   string
	OccurredAt    time.Time
}

// SourceKind maps the profile source kind onto the contract enum.
func SourceKind(s string) ingestionv1.SourceKind {
	switch s {
	case "orders":
		return ingestionv1.SourceKind_SOURCE_KIND_ORDERS
	case "provider_transactions":
		return ingestionv1.SourceKind_SOURCE_KIND_PROVIDER_TRANSACTIONS
	case "payouts":
		return ingestionv1.SourceKind_SOURCE_KIND_PAYOUTS
	case "bank_statement":
		return ingestionv1.SourceKind_SOURCE_KIND_BANK_STATEMENT
	}
	return ingestionv1.SourceKind_SOURCE_KIND_UNSPECIFIED
}

// Event wraps a payload in the envelope. Ingestion's topics are keyed by merchant_id, so all of a
// merchant's imports and revisions keep their order (§5.9).
func Event(m Meta, topic, eventType string, payload proto.Message) (store.OutboxEvent, error) {
	id, err := uuid.NewV7()
	if err != nil {
		return store.OutboxEvent{}, err
	}
	data, err := proto.Marshal(payload)
	if err != nil {
		return store.OutboxEvent{}, err
	}
	env, err := proto.Marshal(&eventsv1.Envelope{
		Id:            id.String(),
		Type:          eventType,
		Source:        source,
		TenantId:      m.TenantID,
		MerchantId:    m.MerchantID,
		PartitionKey:  m.MerchantID,
		OccurredAt:    timestamppb.New(m.OccurredAt),
		CorrelationId: m.CorrelationID,
		CausationId:   m.CausationID,
		SchemaVersion: 1,
		Data:          data,
	})
	if err != nil {
		return store.OutboxEvent{}, err
	}
	return store.OutboxEvent{Topic: topic, PartitionKey: m.MerchantID, EventType: eventType, Payload: env}, nil
}
