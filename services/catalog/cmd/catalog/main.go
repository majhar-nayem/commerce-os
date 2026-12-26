// Command catalog runs the catalog service. CATALOG_MODE picks the parts: "api" (HTTP API, scheduled
// publishing, outbox relay), "indexer" (catalog, pricing and inventory events → OpenSearch), or "all".
package main

import (
	"context"
	"errors"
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
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/catalog"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/config"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/indexer"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/search"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/store"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", "catalog")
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

	var wg sync.WaitGroup
	var searcher httpapi.Searcher
	var osClient *search.Client
	if cfg.OpenSearchURL != "" {
		osClient = search.New(cfg.OpenSearchURL)
		searcher = osClient
	}

	pool, err := newPool(ctx, cfg.DatabaseURL, "app_rw", 20)
	if err != nil {
		return err
	}
	defer pool.Close()
	// One connection per outbox shard, plus the lookups of what is due.
	maint, err := newPool(ctx, cfg.MaintDatabaseURL, "svc_maintenance", int32(outbox.Shards+3))
	if err != nil {
		return err
	}
	defer maint.Close()
	st := store.New(pool, maint)

	if cfg.RunsIndexer() {
		if len(cfg.KafkaBrokers) > 0 {
			cons, err := kgo.NewClient(kgo.SeedBrokers(cfg.KafkaBrokers...), kgo.ConsumerGroup("catalog.indexer"),
				kgo.ConsumeTopics(catalog.Topic, indexer.PricingTopic, indexer.InventoryTopic), kgo.DisableAutoCommit(), kgo.BlockRebalanceOnPoll())
			if err != nil {
				return err
			}
			defer func() {
				// A failed start returns with the indexer still running: stop it before its client closes.
				stop()
				wg.Wait()
				cons.CloseAllowingRebalance() // Close would wait forever for the last poll's rebalance block
			}()
			x := &indexer.Indexer{Client: allowRebalance{cons}, Index: osClient, Facts: st, Log: log}
			// The indexer owns the index's setup and waits for the cluster instead of failing the pod;
			// in "all" mode the API starts meanwhile (product pages do not need search).
			wg.Go(func() {
				for attempt := 0; ctx.Err() == nil; attempt++ {
					err := osClient.EnsureSetup(ctx)
					if err == nil {
						log.Info("indexer started")
						wg.Go(func() { priceWindows(ctx, x, cfg.ScheduleInterval, log) })
						x.Run(ctx)
						return
					}
					log.Warn("setting up the product index failed; retrying", "error", err)
					sleep(ctx, min(time.Duration(attempt+1)*time.Second, 30*time.Second))
				}
			})
		} else {
			log.Warn("no Kafka brokers: the index is not updated")
		}
	}

	if !cfg.RunsAPI() {
		<-ctx.Done()
		wg.Wait()
		log.Info("stopped")
		return nil
	}

	svc := &catalog.Service{Store: st, Log: log}
	if cfg.GatewayToken == "" {
		log.Warn("INSECURE: no gateway token; identity headers are trusted from any caller (local development only)")
	}
	api := &httpapi.API{Service: svc, Store: st, Search: searcher, GatewayToken: cfg.GatewayToken, Ready: st.Ping, Log: log}
	srv := &http.Server{Addr: cfg.HTTPAddr, Handler: api.Handler(), ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout: 30 * time.Second, WriteTimeout: time.Minute, MaxHeaderBytes: 64 << 10, IdleTimeout: 2 * time.Minute}

	wg.Go(func() { schedule(ctx, svc, cfg.ScheduleInterval, log) })
	if len(cfg.KafkaBrokers) > 0 {
		producer, err := kgo.NewClient(kgo.SeedBrokers(cfg.KafkaBrokers...),
			kgo.RequiredAcks(kgo.AllISRAcks()), kgo.RecordPartitioner(kgo.StickyKeyPartitioner(nil)))
		if err != nil {
			return err
		}
		defer producer.Close()
		relay := &outbox.Relay{Pool: maint, Producer: producer, Log: log}
		wg.Go(func() { relay.Run(ctx) })
		log.Info("outbox relay started")
	} else {
		log.Warn("no Kafka brokers: events stay in the outbox")
	}

	errc := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", cfg.HTTPAddr, "mode", cfg.Mode)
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
	return c.Client.PollRecords(ctx, 50) // a price list can take long to index, and the group waits only so long
}

// schedule publishes due products every interval, with jitter so instances spread out.
func schedule(ctx context.Context, svc *catalog.Service, every time.Duration, log *slog.Logger) {
	for ctx.Err() == nil {
		if n, err := svc.PublishDue(ctx); err != nil && ctx.Err() == nil {
			log.Warn("publishing scheduled products failed", "error", err)
		} else if n > 0 {
			log.Info("published scheduled products", "count", n)
		}
		sleep(ctx, every+rand.N(every/4+1))
	}
}

// priceWindows shows prices that came into force or ran out, every interval.
func priceWindows(ctx context.Context, x *indexer.Indexer, every time.Duration, log *slog.Logger) {
	for ctx.Err() == nil {
		if n, err := x.Tick(ctx); err != nil && ctx.Err() == nil {
			log.Warn("indexing price windows failed; retrying", "error", err)
		} else if n > 0 {
			log.Info("indexed price windows", "count", n)
		}
		sleep(ctx, every+rand.N(every/4+1))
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
// BYPASSRLS is a role attribute that membership does not pass on, so the relay and the schedule must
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
