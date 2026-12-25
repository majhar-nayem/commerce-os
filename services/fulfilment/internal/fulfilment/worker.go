package fulfilment

import (
	"context"
	"math/rand/v2"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/store"
)

const (
	workBatch = 50
	workers   = 4 // per kind
	// claimFor is how long one attempt has before another worker may start. Two at once are harmless, since
	// every call repeats under its own key and every answer is checked against the locked row.
	claimFor = 2 * time.Minute
	// finishFor bounds what a request does itself before it leaves the rest to the worker.
	finishFor = 30 * time.Second
)

// Where each kind of work keeps its schedule.
var schedule = map[string]struct{ table, key string }{
	store.WorkOrder:    {"orders_seen", "order_id = $2::uuid AND $3 = ''"},
	store.WorkShipment: {"shipments", "id = $2::uuid AND $3 = ''"},
	store.WorkPickup:   {"pickups", "id = $2::uuid AND $3 = ''"},
	store.WorkWebhook:  {"carrier_webhook_inbox", "carrier_event_id = $2 AND carrier_account_id = $3::uuid"},
}

// Run does due work until ctx ends. Several instances may run: a claim gives each row to one of them, and
// a row whose worker died is claimed again when its time comes round. Each kind has its own loop, so a
// carrier that hangs does not hold up the plans, the deadlines or the webhooks.
func (s *Service) Run(ctx context.Context, every time.Duration) {
	var wg sync.WaitGroup
	for _, kind := range kinds {
		wg.Go(func() { s.run(ctx, kind, every) })
	}
	for ctx.Err() == nil {
		s.Sweep(ctx)
		select {
		case <-ctx.Done():
		case <-time.After(time.Hour):
		}
	}
	wg.Wait()
}

var kinds = []string{store.WorkOrder, store.WorkShipment, store.WorkPickup, store.WorkWebhook}

func (s *Service) run(ctx context.Context, kind string, every time.Duration) {
	var wake <-chan struct{}
	if kind == store.WorkOrder {
		wake = s.wake // a new order version
	}
	for ctx.Err() == nil {
		if s.pass(ctx, kind) >= workBatch {
			continue
		}
		t := time.NewTimer(every + rand.N(every/4+1))
		select {
		case <-ctx.Done():
		case <-wake:
		case <-t.C:
		}
		t.Stop()
	}
}

// Sweep deletes what is kept for a while only.
func (s *Service) Sweep(ctx context.Context) {
	if err := s.Store.ForgetUnverified(ctx, unverifiedFor); err != nil && ctx.Err() == nil {
		s.Log.Warn("deleting old unverified webhooks failed", "sqlstate", store.SQLState(err))
	}
}

// Pass does everything due now, one kind after the other.
func (s *Service) Pass(ctx context.Context) {
	for _, kind := range kinds {
		s.pass(ctx, kind)
	}
}

// pass does the due work of one kind, a few rows at a time, and returns how many rows it took on.
func (s *Service) pass(ctx context.Context, kind string) int {
	due, err := s.Store.Due(ctx, kind, workBatch)
	if err != nil {
		if ctx.Err() == nil {
			s.Log.Warn("looking for due work failed", "kind", kind, "sqlstate", store.SQLState(err))
		}
		return 0
	}
	slots := make(chan struct{}, workers)
	var wg sync.WaitGroup
	var taken atomic.Int64 // not what was found: if claims fail, the next look must wait
	for _, w := range due {
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			wg.Wait()
			return 0
		}
		wg.Go(func() {
			defer func() { <-slots }()
			if claimed, err := s.claim(ctx, w); err != nil || !claimed {
				if err != nil && ctx.Err() == nil {
					s.Log.Warn("claiming due work failed", "kind", w.Kind, "id", w.ID, "sqlstate", store.SQLState(err))
				}
				return
			}
			taken.Add(1)
			s.finish(ctx, w, uuid.NewString())
		})
	}
	wg.Wait()
	return int(taken.Load())
}

func (s *Service) claim(ctx context.Context, w store.Work) (claimed bool, err error) {
	t := schedule[w.Kind]
	err = s.Store.InTenant(ctx, w.TenantID, func(tx store.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE `+t.table+` SET next_attempt_at = now() + $4::interval
			 WHERE tenant_id = $1 AND `+t.key+` AND next_attempt_at <= now()`, w.TenantID, w.ID, w.AccountID, claimFor.String())
		claimed = err == nil && tag.RowsAffected() == 1
		return err
	})
	return claimed, err
}

// finishNow carries a request's decision out at once, even if the caller has hung up. What it cannot
// finish, the worker does: the decision is already written down.
func (s *Service) finishNow(ctx context.Context, kind, tenantID, id, correlationID string) {
	s.finish(ctx, store.Work{Kind: kind, TenantID: tenantID, ID: id}, correlationID)
}

// finish does the work, and if that fails says when to try again and why it is not done.
func (s *Service) finish(ctx context.Context, w store.Work, correlationID string) {
	wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), finishFor)
	defer cancel()
	var err error
	switch w.Kind {
	case store.WorkOrder:
		err = s.driveOrder(wctx, w.TenantID, w.ID, correlationID)
	case store.WorkShipment:
		err = s.driveShipment(wctx, w.TenantID, w.ID, correlationID)
	case store.WorkPickup:
		err = s.drivePickup(wctx, w.TenantID, w.ID, correlationID)
	case store.WorkWebhook:
		err = s.driveWebhook(wctx, w, correlationID)
	}
	if err == nil {
		return
	}
	code := problemCode(err)
	attrs := []any{"kind", w.Kind, "id", w.ID, "code", code}
	if state := store.SQLState(err); state != "" { // a database error can quote row values
		attrs = append(attrs, "sqlstate", state, "constraint", store.Constraint(err))
	} else {
		attrs = append(attrs, "error", err)
	}
	s.Log.Warn("work not finished; it will be tried again", attrs...)
	if perr := s.putOff(ctx, w, code); perr != nil {
		s.Log.Warn("putting work off failed; its claim runs out instead", "kind", w.Kind, "id", w.ID, "sqlstate", store.SQLState(perr))
	}
}

// putOff schedules the next try: two seconds, doubling up to ten minutes, a little spread out. A row that
// something newer made due meanwhile (a cancellation, say) stays due: a claim lies in the future.
func (s *Service) putOff(ctx context.Context, w store.Work, code string) error {
	t := schedule[w.Kind]
	note, args := ``, []any{w.TenantID, w.ID, w.AccountID}
	if w.Kind != store.WorkWebhook { // a webhook waits for its parcel, which is no news to anyone
		note, args = `, last_error_code = $4`, append(args, code)
	}
	pctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	return s.Store.InTenant(pctx, w.TenantID, func(tx store.Tx) error {
		_, err := tx.Exec(pctx, `UPDATE `+t.table+` SET attempts = attempts + 1`+note+`,
			       next_attempt_at = now() + make_interval(secs => least(600, 2 * power(2, least(attempts, 12))) * (1 + random() / 4))
			 WHERE tenant_id = $1 AND `+t.key+` AND next_attempt_at > now()`, args...)
		return err
	})
}
