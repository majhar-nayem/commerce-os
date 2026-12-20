// Package events names the recon service's topics and builds its outbox events (Part 05 §5.6.6).
package events

import (
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	reconv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/recon/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/libs/go/recon"
)

// Topics and event types.
const (
	Source = "recon"

	TopicImports = "ingestion.imports.v1" // consumed
	TopicRuns    = "recon.runs.v1"        // published

	TypeImportCommitted = "commerceos.ingestion.import.committed.v1"
	TypeRunCompleted    = "commerceos.recon.run.completed.v1"
	TypeRunFailed       = "commerceos.recon.run.failed.v1"
)

// Meta is the envelope metadata of an event.
type Meta = outbox.Meta

// Event wraps a payload in the envelope.
func Event(m Meta, eventType string, payload proto.Message) (outbox.Row, error) {
	return outbox.Event(Source, m, TopicRuns, eventType, payload)
}

// Counts converts engine counts.
func Counts(c recon.Counts, findings int) *reconv1.RunCounts {
	return &reconv1.RunCounts{
		ItemsTotal: int32(c.Items), Matched: int32(c.Matched), MatchedWithVariance: int32(c.Variance),
		Proposed: int32(c.Proposed), Unmatched: int32(c.Unmatched), Duplicate: int32(c.Duplicate),
		Excluded: int32(c.Excluded), Findings: int32(findings),
	}
}

// Timestamp converts a time.
func Timestamp(t time.Time) *timestamppb.Timestamp { return timestamppb.New(t) }
