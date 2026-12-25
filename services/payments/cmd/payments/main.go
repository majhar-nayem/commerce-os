// Command payments runs the payments service: the internal HTTP API and provider webhooks, the worker
// that drives payments, captures and refunds to an end, the outbox relay (payments.v1) and the command
// consumer (payments.commands.v1).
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
	"github.com/majhar-nayem/commerce-os/services/payments/internal/checkout"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/commands"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/config"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/payments"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/provider"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/store"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", "payments")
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
	// One connection per outbox shard, plus the worker's lookups.
	maint, err := newPool(ctx, cfg.MaintDatabaseURL, "svc_maintenance", int32(outbox.Shards+2))
	if err != nil {
		return err
	}
	defer maint.Close()
	webhooks, err := objectstore.NewFS(cfg.WebhookDir)
	if err != nil {
		return err
	}

	// Neither client follows redirects: one would carry a credential, or a payment, somewhere else.
	client := func(timeout time.Duration) *http.Client {
		return &http.Client{Timeout: timeout, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	}
	accounts := map[string]payments.Account{}
	stripe := client(cfg.ProviderTimeout + time.Second) // the service's own deadline ends a call first
	for _, a := range cfg.Accounts {
		accounts[a.AccountID] = payments.Account{Account: a, Provider: &provider.Stripe{BaseURL: cfg.StripeURL, Key: a.SecretKey,
			WebhookSecret: a.WebhookSecret, Live: a.Live(), HTTP: stripe}}
		log.Info("provider account configured", "account_id", a.AccountID, "provider", a.Provider, "live", a.Live(),
			"capture_method", a.CaptureMethod)
	}
	st := store.New(pool, maint)
	svc := payments.New(payments.Service{Store: st, Accounts: accounts, Webhooks: webhooks, Timeout: cfg.ProviderTimeout, Log: log,
		Checkout: &checkout.Client{URL: cfg.CheckoutURL, Token: cfg.CheckoutToken, HTTP: client(5 * time.Second)}})
	if cfg.ServiceToken == "" {
		log.Warn("INSECURE: no service token; anyone who reaches this port can move money (local development only)")
	}
	api := &httpapi.API{Service: svc, ServiceToken: cfg.ServiceToken, Ready: st.Ping, Log: log}
	server := func(addr string, h http.Handler, read time.Duration) *http.Server {
		return &http.Server{Addr: addr, Handler: h, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: read,
			WriteTimeout: 2 * time.Minute, MaxHeaderBytes: 64 << 10, IdleTimeout: 2 * time.Minute}
	}
	servers := []*http.Server{server(cfg.HTTPAddr, api.Handler(), 30*time.Second), server(cfg.WebhookAddr, api.WebhookHandler(), 10*time.Second)}

	var wg sync.WaitGroup
	wg.Go(func() { svc.Run(ctx, cfg.WorkInterval) })
	if len(cfg.KafkaBrokers) > 0 {
		producer, err := kgo.NewClient(kgo.SeedBrokers(cfg.KafkaBrokers...),
			kgo.RequiredAcks(kgo.AllISRAcks()), kgo.RecordPartitioner(kgo.StickyKeyPartitioner(nil)))
		if err != nil {
			return err
		}
		defer producer.Close()
		relay := &outbox.Relay{Pool: maint, Producer: producer, Log: log}
		wg.Go(func() { relay.Run(ctx) })

		cons, err := kgo.NewClient(kgo.SeedBrokers(cfg.KafkaBrokers...), kgo.ConsumerGroup(commands.Group),
			kgo.ConsumeTopics(commands.Topic), kgo.DisableAutoCommit(), kgo.BlockRebalanceOnPoll(),
			// A new group reads from the start: a refund asked for before the first deployment still counts.
			kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()))
		if err != nil {
			return err
		}
		defer cons.CloseAllowingRebalance() // Close would wait forever for the last poll's rebalance block
		c := &commands.Consumer{Client: allowRebalance{cons}, Service: svc, Log: log}
		wg.Go(func() { c.Run(ctx) })
		log.Info("outbox relay and command consumer started")
	} else {
		log.Warn("no Kafka brokers: events stay in the outbox and no commands are consumed")
	}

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
	shutdown, cancel := context.WithTimeout(context.Background(), 30*time.Second)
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
