// Package events builds the ingestion service's events (Part 05 §5.9) on the shared outbox toolkit.
package events

import (
	"google.golang.org/protobuf/proto"

	ingestionv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/ingestion/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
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
type Meta = outbox.Meta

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

// Audit wraps an audit entry (WF-15).
func Audit(m Meta, a outbox.Audit) (store.OutboxEvent, error) {
	r, err := outbox.AuditEvent(source, m, a)
	return store.OutboxEvent(r), err
}

// Event wraps an ingestion payload in the envelope.
func Event(m Meta, topic, eventType string, payload proto.Message) (store.OutboxEvent, error) {
	r, err := outbox.Event(source, m, topic, eventType, payload)
	return store.OutboxEvent(r), err
}
