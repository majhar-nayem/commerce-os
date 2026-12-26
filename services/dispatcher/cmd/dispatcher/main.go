// Command dispatcher runs the dispatcher service: the console API for webhook endpoints, templates and
// messages, the consumer that turns events into deliveries and messages, the workers that send them, and
// the outbox relay (audit entries).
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

	"github.com/twmb/franz-go/pkg/kgo"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/config"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/events"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/messages"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/orders"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/platform"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/provider"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/store"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/webhooks"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", "dispatcher")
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

	// Attempts hold a connection only before and after their request, so far fewer than there are slots.
	pool, err := newPool(ctx, cfg.DatabaseURL, "app_rw", 20)
	if err != nil {
		return err
	}
	defer pool.Close()
	// One connection per outbox shard, plus the workers' lookups.
	maint, err := newPool(ctx, cfg.MaintDatabaseURL, "svc_maintenance", int32(outbox.Shards+4))
	if err != nil {
		return err
	}
	defer maint.Close()
	st := store.New(pool, maint)
	if _, err := st.EnsurePartitions(ctx); err != nil {
		return errors.New("partitions: " + store.LogError(err))
	}

	var email provider.MessageProvider = &provider.Sandbox{}
	if s := cfg.SMTP; s != nil {
		email = &provider.SMTP{Addr: s.Addr, Username: s.Username, Password: s.Password, From: s.From, Plain: s.Plain, Timeout: 30 * time.Second}
	}
	providers := map[string]provider.MessageProvider{email.Channel(): email}
	log.Info("messages go through", "channel", email.Channel(), "provider", email.Name(), "locale", cfg.Locale)

	guard := webhooks.Guard{AllowPrivate: cfg.AllowPrivate}
	if cfg.AllowPrivate {
		log.Warn("INSECURE: webhooks may reach private addresses (local development only)")
	}
	if cfg.GatewayToken == "" {
		log.Warn("INSECURE: no gateway token; anyone who reaches this port can act as anybody (local development only)")
	}
	hooks := &webhooks.Worker{Store: st, Keys: cfg.SecretKeys, Sender: webhooks.NewSender(guard, cfg.WebhookTimeout, nil),
		Timeout: cfg.WebhookTimeout, DisableAfter: cfg.DisableAfter, Log: log}
	neighbours := &http.Client{Timeout: 5 * time.Second,
		// A redirect would carry the token somewhere else.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	mails := &messages.Worker{Store: st, Providers: providers, AddressKey: cfg.AddressKey, Log: log,
		Orders:   &orders.Client{URL: cfg.OrdersURL, Token: cfg.OrdersToken, HTTP: neighbours},
		Accounts: &platform.Client{URL: cfg.PlatformURL, Token: cfg.PlatformToken, HTTP: neighbours}}
	wake := func() { hooks.Wake(); mails.Wake() }
	msgs := &messages.Service{Channels: []string{email.Channel()}, Locale: cfg.Locale}
	api := &httpapi.API{Store: st, Webhooks: &webhooks.Service{Keys: cfg.SecretKeys, Guard: guard, Types: events.Types()},
		Messages: msgs, GatewayToken: cfg.GatewayToken, Wake: wake, Ready: st.Ping, Log: log}

	var wg sync.WaitGroup
	wg.Go(func() { hooks.Run(ctx, cfg.WorkInterval) })
	wg.Go(func() { mails.Run(ctx, cfg.WorkInterval) })
	wg.Go(func() { keepPartitions(ctx, st, log) })
	if len(cfg.KafkaBrokers) > 0 {
		producer, err := kgo.NewClient(kgo.SeedBrokers(cfg.KafkaBrokers...),
			kgo.RequiredAcks(kgo.AllISRAcks()), kgo.RecordPartitioner(kgo.StickyKeyPartitioner(nil)))
		if err != nil {
			stop()
			wg.Wait()
			return err
		}
		defer producer.Close()
		cons, err := kgo.NewClient(kgo.SeedBrokers(cfg.KafkaBrokers...), kgo.ConsumerGroup(events.Group),
			kgo.ConsumeTopics(events.Topics()...), kgo.DisableAutoCommit(), kgo.BlockRebalanceOnPoll(),
			// A new group reads from the start; what is older than DISPATCHER_MAX_EVENT_AGE is announced to nobody.
			kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()))
		if err != nil {
			stop()
			wg.Wait()
			return err
		}
		defer cons.CloseAllowingRebalance() // Close would wait forever for the last poll's rebalance block
		c := &events.Consumer{Client: allowRebalance{cons}, Store: st, Messages: msgs, MaxAge: cfg.MaxEventAge, Wake: wake, Log: log}
		wg.Go(func() { c.Run(ctx) })
		relay := &outbox.Relay{Pool: maint, Producer: producer, Log: log}
		wg.Go(func() { relay.Run(ctx) })
		log.Info("event consumer and outbox relay started")
	} else {
		log.Warn("no Kafka brokers: no events are consumed, and audit entries stay in the outbox")
	}

	srv := &http.Server{Addr: cfg.HTTPAddr, Handler: api.Handler(), ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second,
		WriteTimeout: time.Minute, IdleTimeout: 2 * time.Minute, MaxHeaderBytes: 64 << 10}
	errc := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", srv.Addr)
		errc <- srv.ListenAndServe()
	}()
	select {
	case err = <-errc:
		stop()
	case <-ctx.Done():
		err = nil
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	err = errors.Join(err, srv.Shutdown(shutdown))
	wg.Wait()
	log.Info("stopped")
	return err
}

// keepPartitions looks after the coming months' partitions.
func keepPartitions(ctx context.Context, st *store.Store, log *slog.Logger) {
	t := time.NewTicker(time.Hour)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if _, err := st.EnsurePartitions(ctx); err != nil && ctx.Err() == nil {
				log.Error("partitions could not be created; trying again in an hour", "error", store.LogError(err))
			}
		}
	}
}

// allowRebalance lets a rebalance proceed between polls (BlockRebalanceOnPoll keeps a partition from
// moving while its records are being processed and committed).
type allowRebalance struct{ *kgo.Client }

func (c allowRebalance) PollFetches(ctx context.Context) kgo.Fetches {
	c.Client.AllowRebalance()
	return c.Client.PollFetches(ctx)
}
