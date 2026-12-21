// Package outbox is the transactional-outbox toolkit every Go service shares (Part 05 §5.9): it
// wraps payloads in the event envelope and relays committed outbox rows to the broker. Events are
// written in the same transaction as the state they announce; the relay publishes them afterwards,
// at least once, in id order per shard.
package outbox

import (
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
)

// Meta is what every event of one state change shares.
type Meta struct {
	TenantID      string
	MerchantID    string
	CorrelationID string
	CausationID   string
	OccurredAt    time.Time
}

// Row is one outbox_events row to insert.
type Row struct {
	Topic        string
	PartitionKey string
	EventType    string
	Payload      []byte
}

// Event wraps a payload in the envelope. Topics are keyed by merchant_id, so all of a merchant's
// events keep their order (§5.9).
func Event(source string, m Meta, topic, eventType string, payload proto.Message) (Row, error) {
	id, err := uuid.NewV7()
	if err != nil {
		return Row{}, err
	}
	data, err := proto.Marshal(payload)
	if err != nil {
		return Row{}, err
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
		return Row{}, err
	}
	return Row{Topic: topic, PartitionKey: m.MerchantID, EventType: eventType, Payload: env}, nil
}
