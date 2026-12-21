// Package consumer reads ingestion's ImportCommitted facts (WF-09 S1) from Kafka. Delivery is at
// least once: the runner de-duplicates on the envelope id (inbox) and offsets are committed only
// after the record's transaction committed.
package consumer

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/twmb/franz-go/pkg/kgo"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	ingestionv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/ingestion/v1"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/events"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/runner"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/store"
)

// Recorder is the use case a committed import feeds.
type Recorder interface {
	RecordImport(ctx context.Context, messageID, tenantID string, in store.Input) error
}

// Client is the part of the Kafka client the consumer uses.
type Client interface {
	PollFetches(ctx context.Context) kgo.Fetches
	CommitRecords(ctx context.Context, rs ...*kgo.Record) error
}

// Consumer drives the loop.
type Consumer struct {
	Client   Client
	Recorder Recorder
	Log      *slog.Logger
}

// errMalformed marks an event no retry can make valid.
var errMalformed = errors.New("malformed event")

var sourceKinds = map[ingestionv1.SourceKind]string{
	ingestionv1.SourceKind_SOURCE_KIND_ORDERS:                "orders",
	ingestionv1.SourceKind_SOURCE_KIND_PROVIDER_TRANSACTIONS: "provider_transactions",
	ingestionv1.SourceKind_SOURCE_KIND_PAYOUTS:               "payouts",
	ingestionv1.SourceKind_SOURCE_KIND_BANK_STATEMENT:        "bank_statement",
}

// Decode turns a Kafka record into the input it carries; ok is false for event types recon ignores.
func Decode(value []byte) (messageID, tenantID string, in store.Input, ok bool, err error) {
	var env eventsv1.Envelope
	if err := proto.Unmarshal(value, &env); err != nil {
		return "", "", in, false, fmt.Errorf("%w: envelope: %v", errMalformed, err)
	}
	if env.GetType() != events.TypeImportCommitted {
		return env.GetId(), "", in, false, nil
	}
	if env.GetSource() != "ingestion" {
		return "", "", in, false, fmt.Errorf("%w: %s from source %q", errMalformed, env.GetType(), env.GetSource())
	}
	var ev ingestionv1.ImportCommitted
	if err := proto.Unmarshal(env.GetData(), &ev); err != nil {
		return "", "", in, false, fmt.Errorf("%w: payload: %v", errMalformed, err)
	}
	hash, herr := hex.DecodeString(ev.GetSnapshotHash())
	kind, kok := sourceKinds[ev.GetSourceKind()]
	tenant, terr := uuid.Parse(env.GetTenantId())
	merchant, merr := uuid.Parse(ev.GetMerchantId())
	envMerchant, emerr := uuid.Parse(env.GetMerchantId())
	account, aerr := uuid.Parse(ev.GetProviderAccountId())
	importID, ierr := uuid.Parse(ev.GetImportId())
	_, eerr := uuid.Parse(env.GetId())
	if herr != nil || len(hash) != 32 || !kok || terr != nil || merr != nil || emerr != nil || aerr != nil || ierr != nil ||
		eerr != nil || ev.GetCommitSeq() < 1 || ev.GetCommittedAt() == nil || merchant != envMerchant {
		return "", "", in, false, fmt.Errorf("%w: ImportCommitted %s has invalid fields", errMalformed, env.GetId())
	}
	// Canonical forms: the database and the snapshots spell UUIDs in lowercase with hyphens, and
	// the runner compares them as strings.
	in = store.Input{ImportID: importID.String(), MerchantID: merchant.String(), AccountID: account.String(),
		SourceKind: kind, CommitSeq: ev.GetCommitSeq(), SnapshotHash: hash, SnapshotURI: ev.GetSnapshotUri(),
		CommittedAt: ev.GetCommittedAt().AsTime()}
	return env.GetId(), tenant.String(), in, true, nil
}

// Run consumes until ctx ends. A record is retried until it succeeds (the database may be down); a
// malformed or rejected record is logged and skipped [OPEN: dead-letter topic].
func (c *Consumer) Run(ctx context.Context) {
	for ctx.Err() == nil {
		fetches := c.Client.PollFetches(ctx)
		if ctx.Err() != nil {
			return
		}
		fetches.EachError(func(topic string, p int32, err error) {
			c.Log.Warn("fetch error", "topic", topic, "partition", p, "error", err)
		})
		fetches.EachRecord(func(r *kgo.Record) {
			if ctx.Err() != nil {
				return
			}
			c.handle(ctx, r)
			if ctx.Err() != nil {
				return // not processed: not committed, redelivered after restart
			}
			if err := c.Client.CommitRecords(ctx, r); err != nil {
				c.Log.Warn("offset commit failed; the record may be redelivered", "error", err)
			}
		})
	}
}

func (c *Consumer) handle(ctx context.Context, r *kgo.Record) {
	id, tenant, in, ok, err := Decode(r.Value)
	if err != nil {
		c.Log.Error("skipping malformed event", "partition", r.Partition, "offset", r.Offset, "error", err)
		return
	}
	if !ok {
		return
	}
	for backoff := 200 * time.Millisecond; ; backoff = min(backoff*2, 30*time.Second) {
		err := c.Recorder.RecordImport(ctx, id, tenant, in)
		if err == nil || ctx.Err() != nil {
			return
		}
		if errors.Is(err, runner.ErrRejected) {
			// Permanent: retrying would stall every merchant on this partition behind one event.
			c.Log.Error("skipping rejected import event", "event_id", id, "tenant_id", tenant,
				"partition", r.Partition, "offset", r.Offset, "error", err)
			return
		}
		c.Log.Warn("recording import failed; retrying", "event_id", id, "error", err, "backoff", backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
	}
}
