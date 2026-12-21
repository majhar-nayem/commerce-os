package outbox

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/twmb/franz-go/pkg/kgo"
)

// Shards matches the generated outbox_events.shard column: hashtext(partition_key) & 15.
const Shards = 16

// lockBase namespaces the relay's advisory locks; shard s takes lockBase+s. A relay instance
// publishes a shard only while it holds the shard's lock, so each shard has one publisher and its
// events leave in id order. Rows with the same partition key share a shard, which keeps per-key
// order across relay restarts and failovers.
const lockBase int64 = 0x636f732d6f620000 // "cos-ob" << 16

// Producer is the part of the Kafka client the relay needs.
type Producer interface {
	ProduceSync(ctx context.Context, rs ...*kgo.Record) kgo.ProduceResults
}

// Relay publishes the outbox. It connects as a member of svc_maintenance, which may read every
// tenant's outbox rows (BYPASSRLS on the tables it is granted).
type Relay struct {
	Pool     *pgxpool.Pool
	Producer Producer
	Batch    int
	Idle     time.Duration
	Log      *slog.Logger
}

// Run claims shards and publishes until ctx ends. Each shard runs on its own connection because the
// advisory lock is held by the session.
func (r *Relay) Run(ctx context.Context) {
	if r.Batch <= 0 {
		r.Batch = 100
	}
	if r.Idle <= 0 {
		r.Idle = 200 * time.Millisecond
	}
	done := make(chan struct{}, Shards)
	for s := 0; s < Shards; s++ {
		go func(shard int) {
			defer func() { done <- struct{}{} }()
			r.runShard(ctx, shard)
		}(s)
	}
	for s := 0; s < Shards; s++ {
		<-done
	}
}

func (r *Relay) runShard(ctx context.Context, shard int) {
	for ctx.Err() == nil {
		if err := r.ownShard(ctx, shard); err != nil && ctx.Err() == nil {
			r.Log.Warn("outbox shard", "shard", shard, "error", err)
			sleep(ctx, 2*time.Second)
		}
	}
}

// ownShard holds the shard while it can and publishes; it returns to retry when the lock is taken by
// another instance or the connection fails.
func (r *Relay) ownShard(ctx context.Context, shard int) error {
	conn, err := r.Pool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()
	var got bool
	if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock($1)`, lockBase+int64(shard)).Scan(&got); err != nil {
		return err
	}
	if !got {
		sleep(ctx, 5*time.Second) // another relay owns it; check again later in case it dies
		return nil
	}
	defer func() {
		// Unlock on a fresh context: ctx may already be cancelled at shutdown.
		uctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if _, err := conn.Exec(uctx, `SELECT pg_advisory_unlock($1)`, lockBase+int64(shard)); err != nil {
			// Never return a connection that may still hold the shard to the pool: close the
			// session, which releases its advisory locks.
			_ = conn.Hijack().Close(uctx)
		}
	}()
	for ctx.Err() == nil {
		n, err := r.publishBatch(ctx, conn.Conn(), shard)
		if err != nil {
			return err
		}
		if n == 0 {
			sleep(ctx, r.Idle)
		}
	}
	return nil
}

type pending struct {
	id           string
	attempts     int
	topic        string
	partitionKey string
	eventType    string
	payload      []byte
}

// publishBatch sends the shard's oldest unpublished rows and marks them published. A crash between
// the two steps re-sends them: delivery is at least once, and consumers de-duplicate on the envelope
// id (inbox).
func (r *Relay) publishBatch(ctx context.Context, conn *pgx.Conn, shard int) (int, error) {
	rows, err := conn.Query(ctx, `
		SELECT id::text, topic, partition_key, event_type, payload, publish_attempts FROM outbox_events
		 WHERE shard = $1 AND published_at IS NULL ORDER BY id LIMIT $2`, shard, r.Batch)
	if err != nil {
		return 0, err
	}
	batch, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (pending, error) {
		var p pending
		err := row.Scan(&p.id, &p.topic, &p.partitionKey, &p.eventType, &p.payload, &p.attempts)
		return p, err
	})
	if err != nil || len(batch) == 0 {
		return 0, err
	}
	records := make([]*kgo.Record, len(batch))
	for i, p := range batch {
		records[i] = &kgo.Record{
			Topic: p.topic,
			Key:   []byte(p.partitionKey),
			Value: p.payload,
			Headers: []kgo.RecordHeader{
				{Key: "ce_type", Value: []byte(p.eventType)},
				{Key: "content-type", Value: []byte("application/protobuf")},
			},
		}
	}
	ids := make([]string, len(batch))
	for i, p := range batch {
		ids[i] = p.id
	}
	if err := r.Producer.ProduceSync(ctx, records...).FirstErr(); err != nil {
		if _, uerr := conn.Exec(ctx, `UPDATE outbox_events SET publish_attempts = publish_attempts + 1 WHERE id = ANY($1::uuid[])`, ids); uerr != nil {
			err = errors.Join(err, uerr)
		}
		// A shard publishes in order, so an event the broker keeps refusing blocks the events behind
		// it. That must page someone [OPEN: dead-letter parking with an alert]; until then it is an
		// error log with the event id from the fifth attempt on.
		if batch[0].attempts+1 >= 5 {
			r.Log.Error("outbox event keeps failing; its shard is blocked", "shard", shard,
				"event_id", batch[0].id, "event_type", batch[0].eventType, "attempts", batch[0].attempts+1, "error", err)
		}
		return 0, fmt.Errorf("produce: %w", err)
	}
	if _, err := conn.Exec(ctx, `UPDATE outbox_events SET published_at = now() WHERE id = ANY($1::uuid[])`, ids); err != nil {
		return 0, err
	}
	return len(batch), nil
}

func sleep(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}
