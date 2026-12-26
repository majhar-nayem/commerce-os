// Command ingestion runs the ingestion service: the import API, the outbox relay and the built-in commerceos
// connector.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/twmb/franz-go/pkg/kgo"

	"github.com/majhar-nayem/commerce-os/libs/go/objectstore"
	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/commerceos"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/config"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/importer"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/store"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", "ingestion")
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

	// Each running import holds one connection for its whole commit; reads and readiness need more.
	pool, err := newPool(ctx, cfg.DatabaseURL, "app_rw", int32(cfg.MaxConcurrent+8))
	if err != nil {
		return err
	}
	defer pool.Close()
	objects, err := objectstore.NewFS(cfg.ObjectDir)
	if err != nil {
		return err
	}
	if n, err := objects.SweepTemp(time.Hour); err != nil {
		log.Warn("temp sweep failed", "error", err)
	} else if n > 0 {
		log.Info("removed stale upload temp files", "count", n)
	}
	st := store.New(pool)
	svc := importer.New(st, objects, cfg.HashKey, cfg.MaxUploadBytes, cfg.MaxConcurrent, log)
	if cfg.GatewayToken == "" {
		log.Warn("INSECURE: no gateway token; identity headers are trusted from any caller (local development only)")
	}
	api := &httpapi.API{Service: svc, GatewayToken: cfg.GatewayToken, Ready: st.Ping, Log: log}
	srv := &http.Server{
		Addr:              cfg.HTTPAddr,
		Handler:           api.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		MaxHeaderBytes:    64 << 10,
		IdleTimeout:       2 * time.Minute,
		// No overall read/write timeout: uploads stream large files. The body is size-capped instead.
	}

	var wg sync.WaitGroup
	if cfg.RelayDatabaseURL != "" {
		// One connection per shard (each holds its shard's session lock), the connector's lookup and headroom.
		relayPool, err := newPool(ctx, cfg.RelayDatabaseURL, "svc_maintenance", outbox.Shards+2)
		if err != nil {
			return err
		}
		defer relayPool.Close()
		client, err := kgo.NewClient(kgo.SeedBrokers(cfg.KafkaBrokers...),
			kgo.RequiredAcks(kgo.AllISRAcks()), kgo.RecordPartitioner(kgo.StickyKeyPartitioner(nil)))
		if err != nil {
			return err
		}
		defer client.Close()
		relay := &outbox.Relay{Pool: relayPool, Producer: client, Log: log}
		wg.Go(func() { relay.Run(ctx) })
		log.Info("outbox relay started", "shards", outbox.Shards)

		cons, err := kgo.NewClient(kgo.SeedBrokers(cfg.KafkaBrokers...), kgo.ConsumerGroup(commerceos.Group),
			kgo.ConsumeTopics(commerceos.Topics...), kgo.DisableAutoCommit(), kgo.BlockRebalanceOnPoll(),
			// A new deployment reads what the topics still hold: orders placed before it are orders too.
			kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()))
		if err != nil {
			return err
		}
		defer cons.CloseAllowingRebalance() // Close would wait forever for the last poll's rebalance block
		consumer := &commerceos.Consumer{Client: allowRebalance{cons}, Store: svc, Log: log}
		wg.Go(func() { consumer.Run(ctx) })
		wg.Go(func() { svc.RunStores(ctx, relayPool, cfg.StoreInterval) })
		log.Info("commerceos connector started", "interval", cfg.StoreInterval.String())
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
	return c.Client.PollRecords(ctx, 500) // a backlog must not outlast the group's rebalance timeout
}

// newPool connects as a login role and switches every connection to the group role it runs as.
// Login roles are members of app_rw or svc_maintenance; BYPASSRLS is a role attribute that
// membership does not pass on, so the relay must SET ROLE to read every tenant's outbox.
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
