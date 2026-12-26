package messages

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"errors"
	"log/slog"
	"maps"
	"net/mail"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/libs/go/money"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/core"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/orders"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/platform"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/provider"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/store"
)

const (
	slots     = 16
	prepLease = time.Minute     // reading the order and rendering
	sendLease = 2 * time.Minute // the send; longer than any provider's timeout
	giveUp    = 72 * time.Hour  // news older than this is not worth sending
)

var waits = []time.Duration{time.Minute, 5 * time.Minute, 15 * time.Minute, time.Hour, 3 * time.Hour, 6 * time.Hour, 12 * time.Hour}

// Orders is where the recipient is read from.
type Orders interface {
	Order(ctx context.Context, tenantID, merchantID, id string) (orders.Order, error)
	Contact(ctx context.Context, tenantID, merchantID, id string) (orders.Contact, error)
}

// Accounts is where a letter about an account gets its address and its link from.
type Accounts interface {
	Letter(ctx context.Context, tenantID, merchantID, linkID string) (platform.Letter, error)
}

// Worker sends what is due.
type Worker struct {
	Store      *store.Store
	Orders     Orders
	Accounts   Accounts
	Providers  map[string]provider.MessageProvider // by channel
	AddressKey []byte
	Log        *slog.Logger

	once     sync.Once
	wake     chan struct{}
	slots    chan struct{}
	mu       sync.Mutex
	claimed  map[string]bool // messages this instance is working on
	left     atomic.Bool     // the last look may have left work behind for want of a slot
	inFlight sync.WaitGroup
}

func (w *Worker) init() {
	w.once.Do(func() {
		w.wake, w.slots, w.claimed = make(chan struct{}, 1), make(chan struct{}, slots), map[string]bool{}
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

// Run sends until ctx ends, then waits for the sends that are open.
func (w *Worker) Run(ctx context.Context, every time.Duration) {
	w.init()
	defer w.inFlight.Wait()
	for ctx.Err() == nil {
		w.start(ctx)
		t := time.NewTimer(core.Jitter(every))
		select {
		case <-ctx.Done():
		case <-w.wake:
		case <-t.C:
		}
		t.Stop()
	}
}

// Pass handles what is due, one batch at most, waits for it and returns how many there were. For tests.
func (w *Worker) Pass(ctx context.Context) int {
	w.init()
	defer w.inFlight.Wait()
	return w.start(ctx)
}

// start fills the free slots and returns how many sends it started. It waits for none of them, so one
// slow answer holds up only its own slot.
func (w *Worker) start(ctx context.Context) int {
	w.left.Store(true) // until this look is over
	if len(w.slots) == cap(w.slots) {
		return 0
	}
	due, err := w.Store.DueMessages(ctx, cap(w.slots))
	if err != nil {
		if ctx.Err() == nil {
			w.Log.Warn("looking for due messages failed", "error", store.LogError(err))
		}
		w.left.Store(false) // the next turn looks again
		return 0
	}
	started := 0
	for _, d := range due {
		w.mu.Lock()
		if w.claimed[d.ID] {
			w.mu.Unlock()
			continue
		}
		select {
		case w.slots <- struct{}{}:
		default:
			w.mu.Unlock()
			return started
		}
		w.claimed[d.ID] = true
		w.mu.Unlock()
		started++
		w.inFlight.Go(func() {
			err := w.send(ctx, d)
			w.mu.Lock()
			delete(w.claimed, d.ID)
			w.mu.Unlock()
			<-w.slots
			if err == nil && w.left.Load() {
				w.Wake() // the slot is free, and something may be waiting for it
			} else if err != nil && ctx.Err() == nil {
				w.Log.Warn("a message was not finished", "message_id", d.ID, "error", store.LogError(err))
			}
		})
	}
	w.left.Store(len(due) == cap(w.slots))
	return started
}

// job is a message this worker holds.
type job struct {
	tenantID, id, merchantID, orderID, linkID, customerID string
	channel, category, key                                string
	occurredAt                                            time.Time
	attempts                                              int
	content                                               Content
	facts                                                 map[string]string
	lease                                                 time.Time
}

// recipient is whom a message goes to and what only the send may know. Personal data: never logged or stored.
type recipient struct {
	address string
	values  map[string]string
	erased  bool
}

// notNow and never are why a recipient could not be read: to be asked again, or not.
type (
	notNow struct{ code string }
	never  struct{ code string }
)

func (e notNow) Error() string { return e.code }
func (e never) Error() string  { return e.code }

// whom reads the recipient from the service that knows them.
func (w *Worker) whom(ctx context.Context, j *job) (recipient, error) {
	if j.linkID != "" {
		l, err := w.Accounts.Letter(ctx, j.tenantID, j.merchantID, j.linkID)
		switch {
		case errors.Is(err, platform.ErrOver):
			return recipient{}, never{"link_over"}
		case err != nil:
			w.Log.Warn("platform could not be read for a message", "message_id", j.id, "error", err)
			return recipient{}, notNow{"platform_unavailable"}
		}
		return recipient{address: l.Email, values: map[string]string{"shop_name": l.ShopName, "link": l.URL,
			"valid_until": l.ExpiresAt.UTC().Format("15:04 UTC on 2 January 2006")}}, nil
	}
	order, err := w.Orders.Order(ctx, j.tenantID, j.merchantID, j.orderID)
	var contact orders.Contact
	if err == nil {
		contact, err = w.Orders.Contact(ctx, j.tenantID, j.merchantID, j.orderID)
	}
	if err != nil {
		// Not there is no more an answer than no answer: only `erased` says that nobody may be written to.
		// Both are asked again until the message is too late.
		if errors.Is(err, orders.ErrNotFound) {
			return recipient{}, notNow{"order_not_found"}
		}
		w.Log.Warn("orders could not be read for a message", "message_id", j.id, "error", err)
		return recipient{}, notNow{"orders_unavailable"}
	}
	if j.customerID == "" {
		j.customerID = order.CustomerID
	}
	if contact.Erased {
		return recipient{erased: true}, nil
	}
	total, err := money.New(order.TotalMinor, money.Code(order.Currency))
	if err != nil {
		w.Log.Error("an order's currency is not known", "message_id", j.id, "key", j.key)
		return recipient{}, never{"render_failed"}
	}
	return recipient{address: contact.Email, values: map[string]string{"customer_name": greeting(contact.Name),
		"order_number": order.Number, "order_total": Amount(total)}}, nil
}

// send takes one message as far as it goes. Everything that can fail without consequences comes first;
// then the send is claimed in the database, and only then made. So a message leaves at most once unless
// its provider can tell a repeat.
func (w *Worker) send(ctx context.Context, d store.Work) error {
	j, err := w.take(ctx, d)
	if err != nil || j == nil {
		return err
	}
	p := w.Providers[j.channel]
	if p == nil {
		return w.finish(ctx, j, "dead", "channel_unavailable", "")
	}
	to, err := w.whom(ctx, j)
	if err != nil {
		if ctx.Err() != nil {
			return err
		}
		var over never
		if errors.As(err, &over) {
			return w.finish(ctx, j, "dead", over.code, "")
		}
		return w.later(ctx, j, err.Error())
	}
	if to.erased {
		return w.finish(ctx, j, "suppressed", "", "erased")
	}
	address := strings.TrimSpace(to.address)
	if a, err := mail.ParseAddress(address); j.channel != "email" || err != nil || a.Address != address {
		return w.finish(ctx, j, "suppressed", "", "no_address")
	}
	text, err := w.render(j, to.values)
	if err != nil {
		w.Log.Error("a message cannot be rendered", "message_id", j.id, "key", j.key, "error", err)
		return w.finish(ctx, j, "dead", "render_failed", "")
	}
	hash := w.hmac(j.tenantID, j.channel, address)
	attempt, err := w.claim(ctx, j, p.Name(), hash, sha256.Sum256([]byte(text.Subject+"\x00"+text.Body)))
	if err != nil || attempt == 0 {
		return err
	}
	// From here the message may have left. The process may be stopping: the send still ends within the
	// provider's own timeout, and its outcome is written down.
	sctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), sendLease/2)
	defer cancel()
	carrierID, err := p.Send(sctx, provider.Message{ID: j.id, To: address, Subject: text.Subject, Body: text.Body})
	rctx, cancel2 := core.AfterCall(ctx)
	defer cancel2()
	return w.record(rctx, j, p, attempt, hash, carrierID, err)
}

// take reserves the message while its content is prepared. nil: somebody else has it, or it is settled.
func (w *Worker) take(ctx context.Context, d store.Work) (*job, error) {
	var out *job
	err := w.Store.InTenant(ctx, d.TenantID, func(tx store.Tx) error {
		j := job{tenantID: tx.TenantID, id: d.ID}
		var status string
		var subject *string
		var since time.Time
		err := tx.QueryRow(ctx, `
			SELECT m.status, m.merchant_id::text, coalesce(m.order_id::text, ''), coalesce(m.link_id::text, ''), coalesce(m.customer_id::text, ''), m.channel, m.category,
			       m.template_key, m.event_occurred_at, m.attempt_count, coalesce(m.retried_at, m.event_occurred_at), v.subject_template, v.body_template, m.facts
			  FROM customer_messages m
			  JOIN message_template_versions v ON v.tenant_id = m.tenant_id AND v.template_id = m.template_id AND v.version = m.template_version
			 WHERE m.tenant_id = $1 AND m.id = $2 AND m.status IN ('pending', 'failed', 'sending') AND m.next_attempt_at <= now()
			   FOR NO KEY UPDATE OF m SKIP LOCKED`, tx.TenantID, d.ID).Scan(&status, &j.merchantID, &j.orderID, &j.linkID, &j.customerID,
			&j.channel, &j.category, &j.key, &j.occurredAt, &j.attempts, &since, &subject, &j.content.Body, &j.facts)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		j.content.Subject = deref(subject)
		if status == "sending" {
			// The worker that claimed it never came back, and nobody knows how far it got.
			to := "outcome_unknown"
			if p := w.Providers[j.channel]; p != nil && p.Idempotent() && j.attempts < maxAttempts {
				to = "failed" // sending the same ID again is safe
			}
			w.Log.Error("a send was interrupted", "message_id", j.id, "status", to)
			return setStatus(ctx, tx, &j, to, "interrupted", "", 0)
		}
		if time.Since(since) > giveUp {
			return setStatus(ctx, tx, &j, "dead", "too_late", "", 0)
		}
		if err := tx.QueryRow(ctx, `UPDATE customer_messages SET next_attempt_at = now() + $4::interval
			 WHERE tenant_id = $1 AND id = $2 AND event_occurred_at = $3 RETURNING next_attempt_at`,
			tx.TenantID, j.id, j.occurredAt, prepLease.String()).Scan(&j.lease); err != nil {
			return err
		}
		out = &j
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (w *Worker) render(j *job, known map[string]string) (Content, error) {
	k, ok := Find(j.key)
	if !ok {
		return Content{}, errors.New("the key is no longer known")
	}
	values := maps.Clone(j.facts)
	if values == nil {
		values = map[string]string{}
	}
	maps.Copy(values, known)
	t, err := compile(j.channel, j.content, k.Variables)
	if err != nil {
		return Content{}, err
	}
	return t.render(values)
}

// Amount shows money the same way in every language: "120.00 USD".
func Amount(a money.Amount) string { return a.String() + " " + string(a.Currency) }

func (w *Worker) hmac(tenantID, channel, address string) []byte {
	m := hmac.New(sha256.New, w.AddressKey)
	m.Write([]byte("dispatcher/v1\n" + tenantID + "\n" + channel + "\n" + strings.ToLower(address)))
	return m.Sum(nil)
}

// held locks the message and reports whether it is still this worker's to decide on.
func held(ctx context.Context, tx store.Tx, j *job) (bool, error) {
	var ok bool
	err := tx.QueryRow(ctx, `SELECT status IN ('pending', 'failed') AND next_attempt_at = $4 FROM customer_messages
		 WHERE tenant_id = $1 AND id = $2 AND event_occurred_at = $3 FOR NO KEY UPDATE`, tx.TenantID, j.id, j.occurredAt, j.lease).Scan(&ok)
	return ok, err
}

// claim makes the send this worker's alone and records whom it is for and what it says, both as hashes.
// 0: it is not to be made.
func (w *Worker) claim(ctx context.Context, j *job, providerName string, hash []byte, rendered [32]byte) (int, error) {
	var attempt int
	err := w.Store.InTenant(ctx, j.tenantID, func(tx store.Tx) error {
		if ok, err := held(ctx, tx, j); err != nil || !ok {
			return err
		}
		var why *string
		if err := tx.QueryRow(ctx, `SELECT message_block_reason($1, nullif($2, '')::uuid, $3, $4, $5)`,
			tx.TenantID, j.customerID, j.channel, j.category, hash).Scan(&why); err != nil {
			return err
		}
		if why != nil {
			return setStatus(ctx, tx, j, "suppressed", "", *why, 0)
		}
		return tx.QueryRow(ctx, `
			UPDATE customer_messages SET status = 'sending', next_attempt_at = now() + $4::interval, recipient_hmac = $5,
			       customer_id = coalesce(customer_id, nullif($6, '')::uuid), provider = $7, rendered_sha256 = $8, last_error = NULL
			 WHERE tenant_id = $1 AND id = $2 AND event_occurred_at = $3 RETURNING attempt_count`,
			tx.TenantID, j.id, j.occurredAt, sendLease.String(), hash, j.customerID, providerName, rendered[:]).Scan(&attempt)
	})
	if err != nil {
		return 0, err
	}
	return attempt, nil
}

// record writes down what the provider said.
func (w *Worker) record(ctx context.Context, j *job, p provider.MessageProvider, attempt int, hash []byte, carrierID string, sendErr error) error {
	to, code := "sent", ""
	var refused *provider.Refused
	badAddress := false
	switch {
	case sendErr == nil:
	case errors.As(sendErr, &refused):
		to, code, badAddress = "failed", refused.Code, refused.BadAddress
		if refused.Permanent || attempt >= maxAttempts {
			to = "dead"
		}
		w.Log.Warn("a message was refused", "message_id", j.id, "provider", p.Name(), "code", code)
	case p.Idempotent() && attempt < maxAttempts:
		to, code = "failed", "no_answer"
	default:
		to, code = "outcome_unknown", "no_answer"
		w.Log.Error("nobody knows whether a message was sent", "message_id", j.id, "provider", p.Name())
	}
	return w.Store.InTenant(ctx, j.tenantID, func(tx store.Tx) error {
		var status string
		// The attempt number is the fence: a worker that comes back after its lease settles only its own send.
		err := tx.QueryRow(ctx, `SELECT status FROM customer_messages
			 WHERE tenant_id = $1 AND id = $2 AND event_occurred_at = $3 AND attempt_count = $4 AND status IN ('sending', 'outcome_unknown')
			   FOR NO KEY UPDATE`, tx.TenantID, j.id, j.occurredAt, attempt).Scan(&status)
		if errors.Is(err, pgx.ErrNoRows) {
			w.Log.Error("a send ended after somebody else settled the message", "message_id", j.id, "outcome", to)
			return nil
		}
		if err != nil {
			return err
		}
		if badAddress {
			if _, err := tx.Exec(ctx, `INSERT INTO suppressions (tenant_id, channel, address_hmac, reason, message_id)
				VALUES ($1, $2, $3, 'hard_bounce', $4) ON CONFLICT DO NOTHING`, tx.TenantID, j.channel, hash, j.id); err != nil {
				return err
			}
		}
		if to == "sent" {
			_, err := tx.Exec(ctx, `UPDATE customer_messages SET status = 'sent', provider_message_id = $4, last_error = NULL
				 WHERE tenant_id = $1 AND id = $2 AND event_occurred_at = $3`, tx.TenantID, j.id, j.occurredAt, carrierID)
			return err
		}
		if to == status {
			return nil // it was given up on as unknown, and still is
		}
		if to == "dead" { // sending → failed → dead: the schema knows no shortcut
			if err := setStatus(ctx, tx, j, "failed", code, "", 0); err != nil {
				return err
			}
		}
		return setStatus(ctx, tx, j, to, code, "", core.Jitter(waits[min(attempt, len(waits))-1]))
	})
}

// finish settles a message that is not going to be sent.
func (w *Worker) finish(ctx context.Context, j *job, status, code, suppression string) error {
	return w.Store.InTenant(ctx, j.tenantID, func(tx store.Tx) error {
		if ok, err := held(ctx, tx, j); err != nil || !ok {
			return err
		}
		return setStatus(ctx, tx, j, status, code, suppression, 0)
	})
}

// later puts a message back untouched: nothing was tried, so no attempt is counted.
func (w *Worker) later(ctx context.Context, j *job, code string) error {
	return w.Store.InTenant(ctx, j.tenantID, func(tx store.Tx) error {
		if ok, err := held(ctx, tx, j); err != nil || !ok {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE customer_messages SET next_attempt_at = now() + $4::interval,
			       last_error = $5
			 WHERE tenant_id = $1 AND id = $2 AND event_occurred_at = $3`,
			tx.TenantID, j.id, j.occurredAt, core.Jitter(2*time.Minute).String(), code)
		return err
	})
}

func setStatus(ctx context.Context, tx store.Tx, j *job, status, code, suppression string, wait time.Duration) error {
	_, err := tx.Exec(ctx, `
		UPDATE customer_messages SET status = $4, last_error = $5, suppression_reason = $6, next_attempt_at = now() + $7::interval
		 WHERE tenant_id = $1 AND id = $2 AND event_occurred_at = $3`,
		tx.TenantID, j.id, j.occurredAt, status, core.Nullable(code), core.Nullable(suppression), wait.String())
	return err
}
