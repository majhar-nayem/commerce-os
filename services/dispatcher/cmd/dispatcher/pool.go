package main

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// newPool connects as a login role and switches every connection to the group role it runs as. BYPASSRLS
// is a role attribute that membership does not pass on, so the workers' lookups must SET ROLE
// svc_maintenance to see every tenant's due work.
func newPool(ctx context.Context, url, role string, maxConns int32) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	cfg.MaxConns = max(cfg.MaxConns, maxConns)
	cfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
		// A stuck lock or a runaway query fails the request instead of holding a pool connection.
		_, err := conn.Exec(ctx, "SET ROLE "+pgx.Identifier{role}.Sanitize()+
			"; SET statement_timeout = '15s'; SET lock_timeout = '5s'")
		return err
	}
	return pgxpool.NewWithConfig(ctx, cfg)
}
