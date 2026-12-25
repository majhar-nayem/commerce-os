// Command fulfilment runs the fulfilment service: the console and internal HTTP API, the carriers'
// webhooks, the worker that carries every parcel and pickup to an end, the outbox relay (fulfilment.v1)
// and the consumer of orders.v1.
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
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/carrier"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/clients"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/config"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/fulfilment"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/orderevents"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/store"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", "fulfilment")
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
	// One connection per outbox shard, plus the worker's lookups and the webhooks'.
	maint, err := newPool(ctx, cfg.MaintDatabaseURL, "svc_maintenance", int32(outbox.Shards+4))
	if err != nil {
		return err
	}
	defer maint.Close()
	objects, err := objectstore.NewFS(cfg.ObjectDir)
	if err != nil {
		return err
	}

	// Redirects are not followed: one would carry a token somewhere else.
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	neighbour := func(service, url, token string) clients.HTTP {
		return clients.HTTP{Service: service, URL: url, Token: token, Timeout: cfg.CallTimeout, Client: client}
	}
	st := store.New(pool, maint)
	svc := fulfilment.New(fulfilment.Service{Store: st, Log: log,
		Inventory: &clients.Inventory{HTTP: neighbour("inventory", cfg.InventoryURL, cfg.InventoryToken)},
		Orders:    &clients.Orders{HTTP: neighbour("orders", cfg.OrdersURL, cfg.OrdersToken)},
		Carriers:  map[string]carrier.Adapter{"sandbox": carrier.Sandbox{}},
		Secrets:   cfg.Secrets, Objects: objects, Sealer: cfg.Sealer, Codes: cfg.Codes,
		CarrierTimeout: cfg.CarrierTimeout, CollectFor: cfg.CollectFor})
	if cfg.ServiceToken == "" {
		log.Warn("INSECURE: no gateway or service token; identity and caller headers are trusted from anyone (local development only)")
	}
	api := &httpapi.API{Service: svc, GatewayToken: cfg.GatewayToken, ServiceToken: cfg.ServiceToken, Ready: st.Ping, Log: log}
	server := func(addr string, h http.Handler, read time.Duration) *http.Server {
		return &http.Server{Addr: addr, Handler: h, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: read,
			WriteTimeout: 2 * time.Minute, MaxHeaderBytes: 64 << 10, IdleTimeout: 2 * time.Minute}
	}
	servers := []*http.Server{server(cfg.HTTPAddr, api.Handler(), 30*time.Second), server(cfg.WebhookAddr, api.WebhookHandler(), 10*time.Second)}

	// The Kafka clients close (deferred) only after everything that uses them has stopped.
	var wg sync.WaitGroup
	if len(cfg.KafkaBrokers) > 0 {
		producer, err := kgo.NewClient(kgo.SeedBrokers(cfg.KafkaBrokers...),
			kgo.RequiredAcks(kgo.AllISRAcks()), kgo.RecordPartitioner(kgo.StickyKeyPartitioner(nil)))
		if err != nil {
			return err
		}
		defer producer.Close()
		cons, err := kgo.NewClient(kgo.SeedBrokers(cfg.KafkaBrokers...), kgo.ConsumerGroup(orderevents.Group),
			kgo.ConsumeTopics(orderevents.Topic), kgo.DisableAutoCommit(), kgo.BlockRebalanceOnPoll(),
			// A new group reads from the start: an order placed before the first deployment still has to be sent.
			kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()))
		if err != nil {
			return err
		}
		defer cons.CloseAllowingRebalance() // Close would wait forever for the last poll's rebalance block
		relay := &outbox.Relay{Pool: maint, Producer: producer, Log: log}
		wg.Go(func() { relay.Run(ctx) })
		c := &orderevents.Consumer{Client: allowRebalance{cons}, Orders: svc, Log: log}
		wg.Go(func() { c.Run(ctx) })
		log.Info("outbox relay and order consumer started")
	} else {
		log.Warn("no Kafka brokers: events stay in the outbox and no orders arrive")
	}
	wg.Go(func() { svc.Run(ctx, cfg.WorkInterval) })

	errc := make(chan error, len(servers))
	for _, srv := range servers {
		go func() {
			log.Info("listening", "addr", srv.Addr)
			errc <- srv.ListenAndServe()
		}()
	}
	select {
	case err = <-errc: // one port failed: stop the other too
		stop()
	case <-ctx.Done():
		err = nil
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 40*time.Second) // a request may work for 30s
	defer cancel()
	for _, srv := range servers {
		err = errors.Join(err, srv.Shutdown(shutdown))
	}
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

// newPool connects as a login role and switches every connection to the group role it runs as.
// BYPASSRLS is a role attribute that membership does not pass on, so the relay and the worker's lookups
// must SET ROLE svc_maintenance to see every tenant's rows.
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
