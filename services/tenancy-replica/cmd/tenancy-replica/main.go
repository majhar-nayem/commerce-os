// Command tenancy-replica copies platform's tenancy facts into one service's database. Every service
// except platform runs one next to it, pointed at its own database.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/majhar-nayem/commerce-os/services/tenancy-replica/internal/replica"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", "tenancy-replica", "for", os.Getenv("TENANCY_REPLICA_SERVICE"))
	if err := run(log); err != nil {
		log.Error("exit", "error", err)
		os.Exit(1)
	}
}

var serviceName = regexp.MustCompile(`^[a-z][a-z0-9-]{0,40}$`)

func run(log *slog.Logger) error {
	service, addr := os.Getenv("TENANCY_REPLICA_SERVICE"), os.Getenv("TENANCY_REPLICA_HTTP_ADDR")
	if addr == "" {
		addr = ":8080"
	}
	var brokers []string
	for _, b := range strings.Split(os.Getenv("TENANCY_REPLICA_KAFKA_BROKERS"), ",") {
		if b = strings.TrimSpace(b); b != "" {
			brokers = append(brokers, b)
		}
	}
	url := os.Getenv("TENANCY_REPLICA_DATABASE_URL")
	switch {
	case !serviceName.MatchString(service) || service == "platform":
		return errors.New("TENANCY_REPLICA_SERVICE names the service whose database this feeds, such as orders (platform keeps the originals)")
	case url == "":
		return errors.New("TENANCY_REPLICA_DATABASE_URL is required")
	case len(brokers) == 0:
		return errors.New("TENANCY_REPLICA_KAFKA_BROKERS is required")
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return errors.New("TENANCY_REPLICA_DATABASE_URL is not a valid URL") // pgx's error may repeat parts of it
	}
	cfg.MaxConns = 3 // one writer and the probes
	cfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
		// Membership does not pass BYPASSRLS on, so the role itself is needed to write every tenant's rows.
		_, err := conn.Exec(ctx, "SET ROLE svc_maintenance; SET statement_timeout = '15s'; SET lock_timeout = '5s'")
		return err
	}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return err
	}
	defer pool.Close()
	consumer, err := replica.New(brokers, service, pool, log)
	if err != nil {
		return err
	}
	consumed := make(chan error, 1)
	go func() { consumed <- consumer.Run(ctx) }()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		probe, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if err := pool.Ping(probe); err != nil || ctx.Err() != nil || !consumer.Healthy() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second,
		WriteTimeout: 10 * time.Second, IdleTimeout: time.Minute}
	failed := make(chan error, 1)
	go func() {
		if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			failed <- err
		}
	}()
	log.Info("started", "group", replica.Group(service), "addr", addr)
	select {
	case err = <-failed:
		stop()
		<-consumed
	case err = <-consumed: // stopping, or the database was restored: the restart reads its position again
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdown)
	log.Info("stopped")
	return err
}
