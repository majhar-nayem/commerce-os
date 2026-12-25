//go:build integration

// Package integration runs the dispatcher against a real PostgreSQL with its migrations applied, as the
// runtime roles under forced row-level security. Receivers of webhooks, the orders service and the mail
// provider are fakes in this process: no test reaches a real address. Run it with scripts/integration.sh,
// which starts the database and sets:
//
//	DISPATCHER_TEST_APP_URL    a login in app_rw
//	DISPATCHER_TEST_MAINT_URL  a login in svc_maintenance (the workers' lookups)
//	DISPATCHER_TEST_ADMIN_URL  the superuser, used only to seed, to move time and to inspect
package integration

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func pool(t *testing.T, env, role string) *pgxpool.Pool {
	t.Helper()
	url := os.Getenv(env)
	if url == "" {
		t.Skip(env + " is not set; run scripts/integration.sh")
	}
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	cfg.MaxConns = 16
	if role != "" {
		cfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
			_, err := c.Exec(ctx, "SET ROLE "+role)
			return err
		}
	}
	p, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	return p
}
