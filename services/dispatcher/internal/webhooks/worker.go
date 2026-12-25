package webhooks

import (
	"context"
	"errors"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/core"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/seal"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/store"
)

// How the work is shared out. An endpoint never has more than perEndpoint requests open from one instance,
// and endpoints that failed last time or answer slowly use slots of their own: however many of them hang
// until the timeout, the healthy lane keeps its slots.
const (
	healthySlots  = 48
	troubledSlots = 16
	perEndpoint   = 4 // in the healthy lane; a troubled endpoint gets one at a time
	tenantShare   = 3 // one tenant gets at most a third of a lane, and those with the fewest open come first
	slowAnswer    = 2 * time.Second
	minStreak     = 10 // failures before the time rule may disable an endpoint
	leaseSlack    = 30 * time.Second
)

// The wait after each failed attempt; with the default limit of 12 the last is made about 28 hours after
// the first.
var waits = []time.Duration{10 * time.Second, 30 * time.Second, 2 * time.Minute, 5 * time.Minute, 15 * time.Minute, 30 * time.Minute,
	time.Hour, 2 * time.Hour, 4 * time.Hour, 8 * time.Hour, 12 * time.Hour}

// wait is how long after a failed attempt the next one comes. A receiver may ask for longer, not shorter.
func wait(attempt int, retryAfter time.Duration) time.Duration {
	i := min(max(attempt-1, 0), len(waits)-1)
	return max(core.Jitter(waits[i]), min(retryAfter, waits[len(waits)-1]))
}

// Worker delivers what is due.
type Worker struct {
	Store        *store.Store
	Keys         seal.Keys
	Sender       *Sender
	Timeout      time.Duration // the sender's
	DisableAfter time.Duration
	Log          *slog.Logger

	once     sync.Once
	wake     chan struct{}
	mu       sync.Mutex
	open     map[string]int  // requests open per endpoint
	tenants  map[string]int  // requests open per lane and tenant
	claimed  map[string]bool // deliveries this instance is working on
	slow     map[string]bool // endpoints whose last answer was slow
	inFlight sync.WaitGroup
	healthy  chan struct{}
	troubled chan struct{}
}

func (w *Worker) init() {
	w.once.Do(func() {
		w.wake = make(chan struct{}, 1)
		w.open, w.tenants = map[string]int{}, map[string]int{}
		w.claimed, w.slow = map[string]bool{}, map[string]bool{}
		w.healthy, w.troubled = make(chan struct{}, healthySlots), make(chan struct{}, troubledSlots)
	})
}

// Wake makes the worker look now instead of at its next turn.
func (w *Worker) Wake() {
	w.init()
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

// Run delivers until ctx ends, then waits for the requests that are open.
func (w *Worker) Run(ctx context.Context, every time.Duration) {
	w.init()
	defer w.inFlight.Wait()
	for ctx.Err() == nil {
		w.pass(ctx)
		t := time.NewTimer(core.Jitter(every))
		select {
		case <-ctx.Done():
		case <-w.wake:
		case <-t.C:
		}
		t.Stop()
	}
}

// Drain delivers everything due and waits for it. For tests.
func (w *Worker) Drain(ctx context.Context) {
	w.init()
	for w.pass(ctx) > 0 {
		w.inFlight.Wait()
	}
}

// pass starts what fits into free slots and returns how many it started. It never waits for a request, so
// a slow endpoint delays nobody's turn.
func (w *Worker) pass(ctx context.Context) int {
	return w.lane(ctx, w.healthy, false) + w.lane(ctx, w.troubled, true)
}

func (w *Worker) lane(ctx context.Context, slots chan struct{}, troubled bool) int {
	free := cap(slots) - len(slots)
	if free == 0 {
		return 0
	}
	most, lane := perEndpoint, "healthy "
	if troubled {
		most, lane = 1, "troubled "
	}
	share := cap(slots) / tenantShare
	w.mu.Lock()
	slow := slices.AppendSeq([]string{}, maps.Keys(w.slow))
	busy := []string{}
	for id, n := range w.open {
		if n >= most {
			busy = append(busy, id)
		}
	}
	tenants, open := []string{}, []int{}
	for key, n := range w.tenants {
		if id, ok := strings.CutPrefix(key, lane); ok {
			tenants, open = append(tenants, id), append(open, n)
		}
	}
	w.mu.Unlock()
	due, err := w.Store.DueDeliveries(ctx, store.Lane{Troubled: troubled, Slow: slow, BusyEndpoints: busy, Tenants: tenants, Open: open,
		PerEndpoint: most, PerTenant: share, Limit: free * 2})
	if err != nil {
		if ctx.Err() == nil {
			w.Log.Warn("looking for due deliveries failed", "error", store.LogError(err))
		}
		return 0
	}
	started := 0
	for _, d := range due {
		w.mu.Lock()
		if w.claimed[d.ID] || w.open[d.EndpointID] >= most || w.tenants[lane+d.TenantID] >= share {
			w.mu.Unlock()
			continue
		}
		select {
		case slots <- struct{}{}:
		default:
			w.mu.Unlock()
			return started
		}
		w.claimed[d.ID] = true
		w.open[d.EndpointID]++
		w.tenants[lane+d.TenantID]++
		w.mu.Unlock()
		started++
		w.inFlight.Go(func() {
			took, err := w.deliver(ctx, d)
			w.mu.Lock()
			delete(w.claimed, d.ID)
			if w.open[d.EndpointID]--; w.open[d.EndpointID] <= 0 {
				delete(w.open, d.EndpointID)
			}
			if w.tenants[lane+d.TenantID]--; w.tenants[lane+d.TenantID] <= 0 {
				delete(w.tenants, lane+d.TenantID)
			}
			if took > slowAnswer {
				w.slow[d.EndpointID] = true
			} else if took > 0 {
				delete(w.slow, d.EndpointID)
			}
			w.mu.Unlock()
			<-slots
			if err == nil && took > 0 {
				w.Wake() // the slot is free: something may be waiting for it
			} else if err != nil && ctx.Err() == nil {
				w.Log.Warn("a delivery was not finished", "delivery_id", d.ID, "error", store.LogError(err))
			}
		})
	}
	return started
}

// claim is a delivery this worker holds, with what it needs to send it.
type claim struct {
	eventID    string
	occurredAt time.Time
	attempt    int
	limit      int
	version    int64 // the endpoint's, as it was when the request was made
	req        Request
}

// deliver makes one attempt and returns how long the receiver took; 0 when nothing was sent.
func (w *Worker) deliver(ctx context.Context, d store.Work) (time.Duration, error) {
	c, err := w.claim(ctx, d)
	if err != nil || c == nil {
		return 0, err
	}
	started := time.Now()
	res := Result{ErrorCode: "secret_unusable"}
	if c.req.Secrets != nil {
		// A shutdown lets the attempt finish, within the sender's timeout: cut off, it would count against the
		// endpoint and reach the receiver twice.
		res = w.Sender.Send(context.WithoutCancel(ctx), c.req)
	}
	rctx, cancel := core.AfterCall(ctx)
	defer cancel()
	return max(res.Duration, 1), w.record(rctx, d, *c, started, res)
}

// claim takes the delivery for as long as an attempt can last. nil: somebody else has it, or it is not to
// be sent now.
func (w *Worker) claim(ctx context.Context, d store.Work) (*claim, error) {
	var c *claim
	err := w.Store.InTenant(ctx, d.TenantID, func(tx store.Tx) error {
		var status string
		var got claim
		// SKIP LOCKED: whoever holds the row is claiming it.
		err := tx.QueryRow(ctx, `
			SELECT status, event_id::text, event_occurred_at, attempt_count, attempt_limit, payload FROM webhook_deliveries
			 WHERE tenant_id = $1 AND id = $2 AND status IN ('pending', 'failed', 'delivering') AND next_attempt_at <= now()
			   FOR NO KEY UPDATE SKIP LOCKED`, tx.TenantID, d.ID).Scan(&status, &got.eventID, &got.occurredAt, &got.attempt, &got.limit, &got.req.Body)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if status == "delivering" { // its worker died: say so in the log it could not write to
			if _, err := tx.Exec(ctx, `
				INSERT INTO webhook_attempts (tenant_id, delivery_id, attempt_no, started_at, duration_ms, error_code)
				VALUES ($1, $2, $3, now(), 0, 'interrupted')`, tx.TenantID, d.ID, got.attempt); err != nil {
				return err
			}
		}
		if got.attempt >= got.limit {
			if status != "delivering" {
				return nil // cannot be: a delivery out of attempts is dead
			}
			_, err := tx.Exec(ctx, `UPDATE webhook_deliveries SET status = 'dead', last_error = 'interrupted'
				 WHERE tenant_id = $1 AND id = $2 AND event_occurred_at = $3`, tx.TenantID, d.ID, got.occurredAt)
			return err
		}
		var sealed sealedSecrets
		err = tx.QueryRow(ctx, `SELECT url, version, `+sealedCols+` FROM webhook_endpoints
			 WHERE tenant_id = $1 AND id = $2 AND status = 'active'`, tx.TenantID, d.EndpointID).
			Scan(&got.req.URL, &got.version, &sealed.current, &sealed.ref, &sealed.previous, &sealed.previousRef)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil // paused or disabled meanwhile: it waits
		}
		if err != nil {
			return err
		}
		if current, previous := sealed.open(w.Keys, tx.TenantID, d.EndpointID, time.Now()); current != "" {
			got.req.Secrets = []string{current}
			for _, p := range previous {
				got.req.Secrets = append(got.req.Secrets, p.secret)
			}
		} else {
			w.Log.Error("a webhook secret cannot be opened", "endpoint_id", d.EndpointID, "key_ref", sealed.ref)
		}
		got.req.EventID = got.eventID
		err = tx.QueryRow(ctx, `
			UPDATE webhook_deliveries SET status = 'delivering', next_attempt_at = now() + $4::interval
			 WHERE tenant_id = $1 AND id = $2 AND event_occurred_at = $3 RETURNING attempt_count`,
			tx.TenantID, d.ID, got.occurredAt, (w.Timeout + leaseSlack).String()).Scan(&got.attempt)
		c = &got
		return err
	})
	if err != nil {
		return nil, err
	}
	return c, nil
}

// record writes down what the attempt came to, for the delivery and for the endpoint. The endpoint's row
// is locked first, as everywhere.
func (w *Worker) record(ctx context.Context, d store.Work, c claim, started time.Time, res Result) error {
	var code *int
	if res.StatusCode != 0 {
		code = &res.StatusCode
	}
	if res.Reason != "" {
		w.Log.Warn("a webhook's address cannot be used", "endpoint_id", d.EndpointID, "reason", res.Reason)
	}
	return w.Store.InTenant(ctx, d.TenantID, func(tx store.Tx) error {
		if err := w.recordEndpoint(ctx, tx, d.EndpointID, c.version, res); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO webhook_attempts (tenant_id, delivery_id, attempt_no, started_at, duration_ms, status_code, error_code, response_snippet)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, tx.TenantID, d.ID, c.attempt, started, res.Duration.Milliseconds(), code,
			core.Nullable(res.ErrorCode), core.Nullable(res.Snippet)); err != nil {
			return err
		}
		status := "failed"
		switch {
		case res.Delivered():
			status = "succeeded"
		case c.attempt >= c.limit:
			status = "dead"
		}
		// Only the attempt that holds the claim may settle it: a worker that came back after its lease ended
		// finds another attempt number.
		_, err := tx.Exec(ctx, `
			UPDATE webhook_deliveries SET status = $5, last_status_code = $6, last_error = $7, next_attempt_at = now() + $8::interval
			 WHERE tenant_id = $1 AND id = $2 AND event_occurred_at = $3 AND attempt_count = $4 AND status = 'delivering'`,
			tx.TenantID, d.ID, c.occurredAt, c.attempt, status, code, core.Nullable(res.ErrorCode), wait(c.attempt, res.RetryAfter).String())
		return err
	})
}

// recordEndpoint counts the result for the endpoint, unless somebody changed the endpoint meanwhile: an old
// URL's answer says nothing about the new one.
func (w *Worker) recordEndpoint(ctx context.Context, tx store.Tx, id string, version int64, res Result) error {
	if res.ErrorCode == "secret_unusable" {
		return nil // ours to fix: it says nothing about the endpoint
	}
	if res.Delivered() {
		_, err := tx.Exec(ctx, `UPDATE webhook_endpoints SET failure_streak = 0, failing_since = NULL
			 WHERE tenant_id = $1 AND id = $2 AND version = $3 AND failure_streak > 0`, tx.TenantID, id, version)
		return err
	}
	// 410 Gone is the receiver saying it wants no more. Otherwise an endpoint is given up on only after it
	// failed every time, for days.
	var reason *string
	err := tx.QueryRow(ctx, `
		UPDATE webhook_endpoints
		   SET failure_streak = failure_streak + 1, failing_since = coalesce(failing_since, now()),
		       status = CASE WHEN status = 'active' AND ($3 OR failure_streak + 1 >= $4 AND failing_since < now() - $5::interval)
		                     THEN 'disabled' ELSE status END,
		       disabled_reason = CASE WHEN status <> 'active' THEN disabled_reason
		                              WHEN $3 THEN 'gone'
		                              WHEN failure_streak + 1 >= $4 AND failing_since < now() - $5::interval THEN 'failing' END,
		       version = version + CASE WHEN status = 'active' AND ($3 OR failure_streak + 1 >= $4 AND failing_since < now() - $5::interval)
		                                THEN 1 ELSE 0 END
		 WHERE tenant_id = $1 AND id = $2 AND version = $6 RETURNING CASE WHEN status = 'disabled' THEN disabled_reason END`,
		tx.TenantID, id, res.StatusCode == 410, minStreak, w.DisableAfter.String(), version).Scan(&reason)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err == nil && reason != nil {
		w.Log.Warn("a webhook endpoint is disabled", "endpoint_id", id, "reason", *reason)
	}
	return err
}
