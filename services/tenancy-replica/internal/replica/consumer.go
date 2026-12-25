package replica

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
	"github.com/twmb/franz-go/pkg/kmsg"
)

// Topic is where platform publishes tenancy facts, keyed by tenant.
const Topic = "platform.tenancy.v1"

// Group is a service's consumer group. Each service reads the whole topic into its own database.
func Group(service string) string { return service + ".tenancy-replica" }

const pollBatch = 500

// ErrMoved means the database is not at the position this process reached: it was restored from a backup,
// the topic was created again, another instance took the partition over, or a commit succeeded but its answer was lost. The process
// must start again from the database.
var ErrMoved = errors.New("the database's position is not the one this process reached")

// Consumer copies the topic into one service's database. The position it reads from is the one stored
// there, written together with each event's row; the group's offsets in Kafka only show the lag.
type Consumer struct {
	CheckEvery time.Duration // how often the database's position is compared with ours
	StaleAfter time.Duration // without progress or a passed check for this long, not healthy

	client *kgo.Client
	db     *pgxpool.Pool // connections must act as svc_maintenance
	log    *slog.Logger

	mu     sync.Mutex
	topic  uuid.UUID       // the topic this process reads; its client cannot follow to another one
	next   map[int32]int64 // per assigned partition: the next offset, 0 when nothing is stored yet
	member atomic.Bool     // of the consumer group, with or without partitions
	lastOK atomic.Int64
}

// New connects a service's consumer.
func New(brokers []string, service string, db *pgxpool.Pool, log *slog.Logger) (*Consumer, error) {
	c := &Consumer{CheckEvery: 5 * time.Second, StaleAfter: 30 * time.Second, db: db, log: log, next: map[int32]int64{}}
	release := func(_ context.Context, _ *kgo.Client, ps map[string][]int32) {
		c.mu.Lock()
		defer c.mu.Unlock()
		for _, p := range ps[Topic] {
			delete(c.next, p)
		}
	}
	joined := func(context.Context, *kgo.Client, map[string][]int32) { c.member.Store(true) }
	lost := func(ctx context.Context, client *kgo.Client, ps map[string][]int32) {
		c.member.Store(false)
		release(ctx, client, ps)
	}
	client, err := kgo.NewClient(kgo.SeedBrokers(brokers...), kgo.ConsumerGroup(Group(service)), kgo.ConsumeTopics(Topic),
		kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()), kgo.DisableAutoCommit(), kgo.BlockRebalanceOnPoll(),
		kgo.AdjustFetchOffsetsFn(c.assign), kgo.OnPartitionsAssigned(joined),
		kgo.OnPartitionsRevoked(release), kgo.OnPartitionsLost(lost))
	c.client = client
	return c, err
}

// Healthy reports whether the consumer recently made progress, or had nothing to do and could tell: a
// member of its group, with broker and database answering. It is not healthy before the first of either.
func (c *Consumer) Healthy() bool { return time.Since(time.Unix(0, c.lastOK.Load())) < c.StaleAfter }

func (c *Consumer) ok() { c.lastOK.Store(time.Now().UnixNano()) }

// assign starts newly assigned partitions at the database's position, whatever Kafka remembers.
func (c *Consumer) assign(ctx context.Context, offsets map[string]map[int32]kgo.Offset) (map[string]map[int32]kgo.Offset, error) {
	stored, err := c.positions(ctx)
	if err != nil {
		c.log.Warn("reading the topic or the stored positions failed; retrying", "error", err)
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for p := range offsets[Topic] {
		c.next[p] = stored[p]
		offsets[Topic][p] = kgo.NewOffset().AtStart()
		if stored[p] > 0 {
			offsets[Topic][p] = kgo.NewOffset().At(stored[p])
		}
		c.log.Info("reading a partition", "partition", p, "from", stored[p])
	}
	return offsets, nil
}

// positions reads what the database stored for the topic, or ErrMoved once the topic was created again.
func (c *Consumer) positions(ctx context.Context) (map[int32]int64, error) {
	name := kmsg.NewMetadataRequestTopic()
	name.Topic = kmsg.StringPtr(Topic)
	req := kmsg.NewPtrMetadataRequest()
	req.Topics = append(req.Topics, name)
	res, err := req.RequestWith(ctx, c.client)
	if err != nil {
		return nil, err
	}
	if len(res.Topics) != 1 {
		return nil, errors.New("the broker did not describe the topic")
	}
	if err := kerr.ErrorForCode(res.Topics[0].ErrorCode); err != nil {
		return nil, err
	}
	topic := uuid.UUID(res.Topics[0].TopicID)
	c.mu.Lock()
	if c.topic == uuid.Nil {
		c.topic = topic
	}
	same := c.topic == topic
	c.mu.Unlock()
	if !same {
		return nil, fmt.Errorf("%w: the topic was created again", ErrMoved)
	}
	rows, err := c.db.Query(ctx, `SELECT partition, next_offset FROM replica_positions WHERE topic_id = $1`, topic)
	if err != nil {
		return nil, err
	}
	m := map[int32]int64{}
	var p int32
	var next int64
	_, err = pgx.ForEachRow(rows, []any{&p, &next}, func() error { m[p] = next; return nil })
	return m, err
}

// Run consumes until ctx ends (nil) or the database moved (ErrMoved), then closes the client.
func (c *Consumer) Run(ctx context.Context) error {
	defer c.client.CloseAllowingRebalance() // Close would wait forever for the last poll's rebalance block
	checked := time.Now()
	for ctx.Err() == nil {
		c.client.AllowRebalance()
		poll, cancel := context.WithTimeout(ctx, c.CheckEvery)
		fetches := c.client.PollRecords(poll, pollBatch)
		cancel()
		failed := false
		fetches.EachError(func(topic string, p int32, err error) {
			if !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
				failed = true
				c.log.Warn("fetch error", "topic", topic, "partition", p, "error", err)
			}
		})
		if err := c.apply(ctx, fetches); err != nil {
			return err
		}
		if time.Since(checked) < c.CheckEvery || ctx.Err() != nil {
			continue
		}
		checked = time.Now()
		switch err := c.check(ctx); {
		case errors.Is(err, ErrMoved):
			return err
		case err != nil && ctx.Err() == nil:
			c.log.Warn("the check of database and broker failed", "error", err)
		case !failed && c.member.Load():
			c.ok()
		}
	}
	return nil
}

// apply writes a poll's records, each partition's together, and stops early, without an error, when ctx ends.
func (c *Consumer) apply(ctx context.Context, fetches kgo.Fetches) error {
	var err error
	var done []*kgo.Record
	fetches.EachPartition(func(p kgo.FetchTopicPartition) {
		if err != nil || len(p.Records) == 0 {
			return
		}
		if err = c.handle(ctx, p.Partition, p.Records); err == nil {
			done = append(done, p.Records[len(p.Records)-1])
		}
	})
	if len(done) > 0 { // for lag monitoring only: the position that counts is already stored
		commit, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if err := c.client.CommitRecords(commit, done...); err != nil {
			c.log.Warn("offset commit failed; the reported lag is behind", "error", err)
		}
	}
	if err != nil && !errors.Is(err, ErrMoved) {
		return nil // ctx ended
	}
	return err
}

// check finds a restored database or a new topic even when no event arrives, and that both sides answer.
func (c *Consumer) check(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, c.CheckEvery)
	defer cancel()
	c.mu.Lock()
	before := maps.Clone(c.next)
	c.mu.Unlock()
	stored, err := c.positions(ctx)
	if err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for p, next := range before {
		if now, still := c.next[p]; still && now == next && stored[p] != next { // not one handed over meanwhile
			return fmt.Errorf("%w: partition %d is at %d, not %d", ErrMoved, p, stored[p], next)
		}
	}
	return nil
}

// handle applies one partition's records and stores the position behind them. It returns ErrMoved, or
// ctx's error when the process is stopping; every other failure is retried here.
func (c *Consumer) handle(ctx context.Context, partition int32, rs []*kgo.Record) error {
	c.mu.Lock()
	topic := c.topic
	next, assigned := c.next[partition]
	c.mu.Unlock()
	if !assigned {
		return fmt.Errorf("%w: partition %d is not ours", ErrMoved, partition)
	}
	changes := make([]*Change, len(rs)) // nil: nothing to apply
	expected := next
	for i, r := range rs {
		log := c.log.With("partition", partition, "offset", r.Offset)
		if r.Offset > expected {
			log.Error("events are missing before this one: the topic must keep everything", "expected_offset", expected)
		}
		expected = r.Offset + 1
		change, wanted, err := Decode(r.Value)
		if err != nil {
			log.Error("skipping malformed tenancy event", "error", err)
		} else if wanted {
			changes[i] = &change
		}
	}
	// step writes some of the records in one transaction.
	step := func(rs []*kgo.Record, changes []*Change) error {
		after := rs[len(rs)-1].Offset + 1
		err := c.write(ctx, topic, partition, next, after, changes)
		if err == nil {
			next = after
			c.mu.Lock()
			c.next[partition] = after
			c.mu.Unlock()
			c.ok()
		}
		return err
	}
	// All at once, or a long history would take a commit per event. If that fails, one by one, so that
	// everything before the event that cannot be written yet is written.
	err := step(rs, changes)
	if err == nil || errors.Is(err, ErrMoved) {
		return err
	}
	for i := range rs {
		for backoff := 200 * time.Millisecond; ; backoff = min(backoff*2, 10*time.Second) {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			err := step(rs[i:i+1], changes[i:i+1])
			if err == nil {
				break
			}
			if errors.Is(err, ErrMoved) {
				return err
			}
			// A well-formed event of platform's that this database refuses (class 22 or 23) means its schema
			// is behind. Skipping would leave, say, a suspended merchant active, so it waits for the migration.
			log := c.log.With("partition", partition, "offset", rs[i].Offset)
			if ch := changes[i]; ch != nil {
				log = log.With("event_id", ch.EventID, "type", ch.Type, "row_id", ch.RowID)
			}
			log.Error("applying a tenancy event failed; retrying", "error", err, "backoff", backoff)
			select {
			case <-ctx.Done():
			case <-time.After(backoff):
			}
		}
	}
	return nil
}

// write moves the stored position from next to after and applies the changes, in one transaction.
func (c *Consumer) write(ctx context.Context, topic uuid.UUID, partition int32, next, after int64, changes []*Change) error {
	return pgx.BeginFunc(ctx, c.db, func(tx pgx.Tx) error {
		sql, args := `UPDATE replica_positions SET next_offset = $3, updated_at = now()
			WHERE topic_id = $1 AND partition = $2 AND next_offset = $4`, []any{topic, partition, after, next}
		if next == 0 {
			sql, args = `INSERT INTO replica_positions (topic_id, partition, next_offset) VALUES ($1, $2, $3)
				ON CONFLICT DO NOTHING`, args[:3]
		}
		tag, err := tx.Exec(ctx, sql, args...)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return fmt.Errorf("%w: partition %d is not at %d", ErrMoved, partition, next)
		}
		b := &pgx.Batch{}
		for _, change := range changes {
			if change != nil {
				b.Queue(change.sql, change.args...)
			}
		}
		return tx.SendBatch(ctx, b).Close()
	})
}
