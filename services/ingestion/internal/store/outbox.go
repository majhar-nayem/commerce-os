package store

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// OutboxEvent is one row of the transactional outbox (db/shared: outbox_events). It is written in the
// same transaction as the state change it announces; the relay publishes it afterwards.
type OutboxEvent struct {
	Topic        string
	PartitionKey string
	EventType    string
	Payload      []byte // a serialised commerceos.events.v1.Envelope
}

// AppendOutbox queues events for the relay, in order, in one round trip.
func (tx Tx) AppendOutbox(ctx context.Context, events ...OutboxEvent) error {
	if len(events) == 0 {
		return nil
	}
	b := &pgx.Batch{}
	for _, e := range events {
		b.Queue(`
			INSERT INTO outbox_events (tenant_id, topic, partition_key, event_type, payload, headers)
			VALUES (app_current_tenant(), $1, $2, $3, $4, '{"content-type": "application/protobuf"}')`,
			e.Topic, e.PartitionKey, e.EventType, e.Payload)
	}
	return tx.SendBatch(ctx, b).Close()
}
