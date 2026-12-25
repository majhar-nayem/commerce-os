// Command recon runs the reconciliation service: the API, the ImportCommitted consumer, the run
// workers, the lease reaper and the outbox relay.
package main

import (
	"context"
	"errors"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/twmb/franz-go/pkg/kgo"

	"github.com/majhar-nayem/commerce-os/libs/go/objectstore"
	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/config"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/consumer"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/events"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/runner"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/store"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", "recon")
	if err := run(log); err != nil {
		log.Error("exit", "error", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	cfg, err := config.FromEnv()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// Each worker holds up to two connections (the run and its heartbeat); the API and the
	// consumer need more.
	pool, err := newPool(ctx, cfg.DatabaseURL, "app_rw", int32(2*cfg.Workers+10))
	if err != nil {
		return err
	}
	defer pool.Close()
	// The queue claim and reaper, plus one connection per outbox shard.
	maint, err := newPool(ctx, cfg.MaintDatabaseURL, "svc_maintenance", int32(outbox.Shards+cfg.Workers+2))
	if err != nil {
		return err
	}
	defer maint.Close()
	objects, err := objectstore.NewFS(cfg.ObjectDir)
	if err != nil {
		return err
	}
	st := store.New(pool, maint)
	svc := &runner.Service{Store: st, Objects: objects, Log: log, Owner: cfg.PodName, Lease: cfg.Lease,
		Debounce: cfg.Debounce, MaxWait: cfg.MaxWait, MaxSnapshotBytes: 256 << 20, MaxRunRecords: 2_000_000}
	if cfg.GatewayToken == "" {
		log.Warn("INSECURE: no gateway token; identity headers are trusted from any caller (local development only)")
	}
	api := &httpapi.API{Service: svc, GatewayToken: cfg.GatewayToken, Ready: st.Ping, Log: log}
	srv := &http.Server{Addr: cfg.HTTPAddr, Handler: api.Handler(), ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout: 30 * time.Second, WriteTimeout: time.Minute, MaxHeaderBytes: 64 << 10, IdleTimeout: 2 * time.Minute}

	var wg sync.WaitGroup
	for i := range cfg.Workers {
		owner := cfg.PodName + "/" + strconv.Itoa(i)
		w := *svc
		w.Owner = owner
		wg.Go(func() { work(ctx, &w, log) })
	}
	wg.Go(func() { reap(ctx, svc, cfg.Lease/2, log) })
	if len(cfg.KafkaBrokers) > 0 {
		producer, err := kgo.NewClient(kgo.SeedBrokers(cfg.KafkaBrokers...),
			kgo.RequiredAcks(kgo.AllISRAcks()), kgo.RecordPartitioner(kgo.StickyKeyPartitioner(nil)))
		if err != nil {
			return err
		}
		defer producer.Close()
		relay := &outbox.Relay{Pool: maint, Producer: producer, Log: log}
		wg.Go(func() { relay.Run(ctx) })
		cons, err := kgo.NewClient(kgo.SeedBrokers(cfg.KafkaBrokers...), kgo.ConsumerGroup("recon.imports"),
			kgo.ConsumeTopics(events.TopicImports), kgo.DisableAutoCommit(), kgo.BlockRebalanceOnPoll())
		if err != nil {
			return err
		}
		defer cons.CloseAllowingRebalance() // Close would wait forever for the last poll's rebalance block
		c := &consumer.Consumer{Client: allowRebalance{cons}, Recorder: svc, Log: log}
		wg.Go(func() { c.Run(ctx) })
		log.Info("consumer and outbox relay started", "topic", events.TopicImports)
	} else {
		log.Warn("no Kafka brokers: imports are not consumed and events are not published")
	}

	errc := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", cfg.HTTPAddr)
		if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			errc <- err
		}
		close(errc)
	}()
	select {
	case err := <-errc:
		stop()
		wg.Wait()
		return err
	case <-ctx.Done():
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	err = srv.Shutdown(shutdown)
	wg.Wait()
	log.Info("stopped")
	return err
}

// allowRebalance lets a rebalance proceed between polls (BlockRebalanceOnPoll keeps a partition
// from moving while its records are being processed and committed).
type allowRebalance struct{ *kgo.Client }

func (c allowRebalance) PollFetches(ctx context.Context) kgo.Fetches {
	c.Client.AllowRebalance()
	return c.Client.PollFetches(ctx)
}

// work executes runs until ctx ends, idling with jitter when the queue is empty.
func work(ctx context.Context, svc *runner.Service, log *slog.Logger) {
	for ctx.Err() == nil {
		did, err := svc.WorkOnce(ctx)
		if err != nil && ctx.Err() == nil {
			log.Warn("claiming a run failed", "error", err)
		}
		if did && err == nil {
			continue
		}
		sleep(ctx, 500*time.Millisecond+rand.N(time.Second))
	}
}

// reap returns runs with expired leases to the queue.
func reap(ctx context.Context, svc *runner.Service, every time.Duration, log *slog.Logger) {
	for ctx.Err() == nil {
		if n, err := svc.ExpireLeases(ctx); err != nil && ctx.Err() == nil {
			log.Warn("lease reaper failed", "error", err)
		} else if n > 0 {
			log.Info("expired runs whose worker stopped (requeued or failed)", "count", n)
		}
		sleep(ctx, every)
	}
}

func sleep(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}

// newPool connects as a login role and switches every connection to the group role it runs as.
// BYPASSRLS is a role attribute that membership does not pass on, so the queue and the relay must
// SET ROLE svc_maintenance to see every tenant's rows.
func newPool(ctx context.Context, url, role string, maxConns int32) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	if maxConns > cfg.MaxConns {
		cfg.MaxConns = maxConns
	}
	cfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
		_, err := conn.Exec(ctx, "SET ROLE "+pgx.Identifier{role}.Sanitize())
		return err
	}
	return pgxpool.NewWithConfig(ctx, cfg)
}
