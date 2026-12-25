// Command inventory runs the inventory service: the HTTP API (console, storefront, internal), the
// checkout-hold expiry sweeper, the movement-partition upkeep, the outbox relay (inventory.stock.v1)
// and the catalog replica's consumer (catalog.products.v1).
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/twmb/franz-go/pkg/kgo"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/config"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/inventory"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/replica"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/store"
)

const sweepBatch = 100

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", "inventory")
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

	pool, err := newPool(ctx, cfg.DatabaseURL, "app_rw", 20)
	if err != nil {
		return err
	}
	defer pool.Close()
	// One connection per outbox shard, plus the sweeper's lookups.
	maint, err := newPool(ctx, cfg.MaintDatabaseURL, "svc_maintenance", int32(outbox.Shards+2))
	if err != nil {
		return err
	}
	defer maint.Close()
	st := store.New(pool, maint)
	svc := &inventory.Service{Store: st, Log: log, Hold: cfg.Hold}
	if cfg.GatewayToken == "" {
		log.Warn("INSECURE: no gateway or service token; identity and caller headers are trusted from anyone (local development only)")
	}
	api := &httpapi.API{Service: svc, Store: st, GatewayToken: cfg.GatewayToken, ServiceToken: cfg.ServiceToken,
		Ready: st.Ping, Log: log}
	srv := &http.Server{Addr: cfg.HTTPAddr, Handler: api.Handler(), ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout: 30 * time.Second, WriteTimeout: time.Minute, MaxHeaderBytes: 64 << 10, IdleTimeout: 2 * time.Minute}

	// A movement into a month without a partition would fail: make sure of them before serving. Creating
	// one waits at most 500 ms for its locks (another instance doing the same, a busy ledger), so retry.
	for attempt := 1; ; attempt++ {
		_, err := st.EnsurePartitions(ctx)
		if err == nil {
			break
		}
		if attempt == 5 || ctx.Err() != nil {
			return fmt.Errorf("movement partitions: %w", err)
		}
		log.Warn("making sure of movement partitions failed; retrying", "attempt", attempt, "error", err)
		sleep(ctx, time.Duration(attempt)*time.Second)
	}
	var wg sync.WaitGroup
	wg.Go(func() { partitions(ctx, st, log) })
	wg.Go(func() { sweep(ctx, svc, cfg.SweepInterval, log) })
	if len(cfg.KafkaBrokers) > 0 {
		producer, err := kgo.NewClient(kgo.SeedBrokers(cfg.KafkaBrokers...),
			kgo.RequiredAcks(kgo.AllISRAcks()), kgo.RecordPartitioner(kgo.StickyKeyPartitioner(nil)))
		if err != nil {
			return err
		}
		defer producer.Close()
		relay := &outbox.Relay{Pool: maint, Producer: producer, Log: log}
		wg.Go(func() { relay.Run(ctx) })

		cons, err := kgo.NewClient(kgo.SeedBrokers(cfg.KafkaBrokers...), kgo.ConsumerGroup(replica.Group),
			kgo.ConsumeTopics(replica.Topic), kgo.DisableAutoCommit(), kgo.BlockRebalanceOnPoll())
		if err != nil {
			return err
		}
		defer cons.CloseAllowingRebalance() // Close would wait forever for the last poll's rebalance block
		c := &replica.Consumer{Client: allowRebalance{cons}, Store: st, Log: log}
		wg.Go(func() { c.Run(ctx) })
		log.Info("outbox relay and catalog replica started")
	} else {
		log.Warn("no Kafka brokers: events stay in the outbox and the catalog replica is not updated")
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

// allowRebalance lets a rebalance proceed between polls (BlockRebalanceOnPoll keeps a partition from
// moving while its records are being processed and committed).
type allowRebalance struct{ *kgo.Client }

func (c allowRebalance) PollFetches(ctx context.Context) kgo.Fetches {
	c.Client.AllowRebalance()
	return c.Client.PollFetches(ctx)
}

// sweep expires overdue checkout holds every interval, with jitter so instances spread out; a full
// batch goes again at once.
func sweep(ctx context.Context, svc *inventory.Service, every time.Duration, log *slog.Logger) {
	for ctx.Err() == nil {
		n, due, err := svc.ExpireDue(ctx, sweepBatch)
		switch {
		case err != nil && ctx.Err() == nil:
			log.Warn("expiring checkout holds failed", "error", err)
		case n > 0:
			log.Info("expired checkout holds", "count", n)
		}
		if err == nil && due >= sweepBatch && n > 0 { // more are due; a batch that expired nothing waits
			continue
		}
		sleep(ctx, every+rand.N(every/4+1))
	}
}

// partitions keeps next months' movement partitions in place.
func partitions(ctx context.Context, st *store.Store, log *slog.Logger) {
	for {
		sleep(ctx, 12*time.Hour)
		if ctx.Err() != nil {
			return
		}
		if _, err := st.EnsurePartitions(ctx); err != nil && ctx.Err() == nil {
			log.Error("creating movement partitions failed", "error", err)
		}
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
// BYPASSRLS is a role attribute that membership does not pass on, so the relay and the sweeper must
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
		// A stuck lock or a runaway query fails the request instead of holding a pool connection.
		_, err := conn.Exec(ctx, "SET ROLE "+pgx.Identifier{role}.Sanitize()+
			"; SET statement_timeout = '15s'; SET lock_timeout = '5s'")
		return err
	}
	return pgxpool.NewWithConfig(ctx, cfg)
}
